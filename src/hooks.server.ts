// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Project Nox Contributors & Awerkori

import { error } from '@sveltejs/kit';
import type { Handle } from '@sveltejs/kit';
import { withPostgresReadSession, unwrapBasePostgresEnv } from '$lib/server/postgres';

import { building, dev } from '$app/environment';
import { extractFullAuthCookie, decodeSessionJwt, resolveSessionData } from '$lib/server/session-cache';
import { env } from '$env/dynamic/private';
import { setAuthCookie, clearAllAuthCookies, signSessionJwt, getAuthSecret, type AuthSession } from '$lib/server/postgres-auth';
import { renewSessionExpiry, touchSessionLastSeen } from '$lib/server/account-security';
import { isSiteAdminRole } from '$lib/role-labels';
import { ensureManualUploadWorkerBooted } from '$lib/server/manual-upload-worker';
import { ensureImporterPanelWarmerBooted } from '$lib/server/importer-panel-warmer';

// During a session DB outage only prerendered static documents and the
// intentional local-only logout are safe to release. They have no server-side
// database dependency and no hidden revocation. Every DB-backed page and every
// API endpoint fails closed, even if it could render partially, because its
// essential resources are unavailable.
const PUBLIC_ROUTES: Array<{ pattern: RegExp; methods: string[] }> = [
  { pattern: /^\/sobre\/?$/, methods: ['GET', 'HEAD'] },
  { pattern: /^\/privacidade\/?$/, methods: ['GET', 'HEAD'] },
  { pattern: /^\/termos\/?$/, methods: ['GET', 'HEAD'] },
  { pattern: /^\/dmca\/?$/, methods: ['GET', 'HEAD'] },
  // Local-only logout explicitly states that the server session is not revoked.
  { pattern: /^\/logout-local\/?$/, methods: ['GET', 'HEAD', 'POST'] }
];
function isAllowedDuringOutage(method: string, pathname: string): boolean {
  return PUBLIC_ROUTES.some((route) => route.methods.includes(method) && route.pattern.test(pathname));
}

const SESSION_TOUCH_WINDOW_MS = 5 * 60 * 1000;
const MAX_SESSION_TOUCH_CACHE = 5_000;
const sessionLastTouchedAt = new Map<string, number>();

function shouldTouchSession(sessionId: string, now = Date.now()): boolean {
  const last = sessionLastTouchedAt.get(sessionId);
  if (last !== undefined && now - last < SESSION_TOUCH_WINDOW_MS) {
    return false;
  }
  if (!sessionLastTouchedAt.has(sessionId) && sessionLastTouchedAt.size >= MAX_SESSION_TOUCH_CACHE) {
    const oldestKey = sessionLastTouchedAt.keys().next().value;
    if (oldestKey !== undefined) sessionLastTouchedAt.delete(oldestKey);
  }
  sessionLastTouchedAt.set(sessionId, now);
  return true;
}

const vpsCommentLimiterStore = new Map<string, number[]>();
const vpsCommentLimiter = {
  async limit({ key }: { key: string }): Promise<{ success: boolean }> {
    const now = Date.now();
    const cutoff = now - 30_000;
    const recent = (vpsCommentLimiterStore.get(key) || []).filter((t) => t > cutoff);
    if (recent.length >= 6) return { success: false };
    recent.push(now);
    vpsCommentLimiterStore.set(key, recent);
    if (vpsCommentLimiterStore.size > 2000) {
      const oldest = vpsCommentLimiterStore.keys().next().value;
      if (oldest) vpsCommentLimiterStore.delete(oldest);
    }
    return { success: true };
  }
};

let vpsIpv4Configured = false;
function ensureNodeIpv4Order() {
  if (vpsIpv4Configured || building) return;
  if (typeof process !== 'undefined' && process.versions?.node) {
    vpsIpv4Configured = true;
    ensureManualUploadWorkerBooted();
    ensureImporterPanelWarmerBooted();
    void import('node:dns')
      .then((dns) => dns.default?.setDefaultResultOrder?.('ipv4first') ?? dns.setDefaultResultOrder?.('ipv4first'))
      .catch(() => {});
  }
}

function injectVpsOrDevPlatform(event: any) {
  if (building) return;
  const existingEnv = event.platform?.env ?? {};
  const dbUrl =
    env.DATABASE_URL ||
    existingEnv.DATABASE_URL ||
    (typeof process !== 'undefined' ? process.env?.DATABASE_URL : undefined);
  // NOX_VPS_PLATFORM: injeta ambiente do processo via dynamic env outside Cloudflare Workers
  // Em `vite dev`, o adapter-cloudflare injeta o `localConnectionString` padrão do wrangler.jsonc;
  // priorizamos `DATABASE_URL` do `.env` local para isolar o banco de desenvolvimento.
  if (dbUrl && (!existingEnv.HYPERDRIVE || dev)) {
    event.platform = event.platform ?? {};
    event.platform.env = {
      ...existingEnv,
      HYPERDRIVE: { connectionString: dbUrl },
      AUTH_SECRET: existingEnv.AUTH_SECRET || env.AUTH_SECRET,
      JWT_SECRET: existingEnv.JWT_SECRET || env.JWT_SECRET,
      PUBLIC_SITE_URL: existingEnv.PUBLIC_SITE_URL || env.PUBLIC_SITE_URL,
      NOX_STORAGE_BRIDGE_TOKEN: existingEnv.NOX_STORAGE_BRIDGE_TOKEN || env.NOX_STORAGE_BRIDGE_TOKEN,
      NOX_IMPORTER_GATEWAY_URL: existingEnv.NOX_IMPORTER_GATEWAY_URL || env.NOX_IMPORTER_GATEWAY_URL,
      ...(existingEnv.COMMENT_POST_RATE_LIMITER && !dev ? {} : { COMMENT_POST_RATE_LIMITER: vpsCommentLimiter })
    };
  }
}

async function handleRequest(event: any, resolve: any, reqStart: number) {
  ensureNodeIpv4Order();
  injectVpsOrDevPlatform(event);
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(event.request.method)) {
    // Only cookie-less internal calls (timers, Bearer bridges) skip Origin: a browser session there would be CSRF-able.
    const isInternal =
      event.url.pathname.startsWith('/api/internal/') && !extractFullAuthCookie(event.cookies.getAll());
    const originHeader = event.request.headers.get('origin');
    const isMihonBearerApi =
      event.url.pathname === '/api/mihon/progress' &&
      !originHeader &&
      /^Bearer\s+[A-Za-z0-9_-]+$/i.test(event.request.headers.get('authorization') || '');
    const isEmailWebhook =
      event.request.method === 'POST' &&
      /^\/api\/webhooks\/email\/(brevo|sendpulse|mailjet|resend)$/.test(event.url.pathname) &&
      !originHeader &&
      !extractFullAuthCookie(event.cookies.getAll());
    if (!isInternal && !isMihonBearerApi && !isEmailWebhook && originHeader !== event.url.origin) {
      error(403, 'Origem inválida');
    }
    const isScanProductionUpload = event.url.pathname === '/api/scan/production/upload';
    const max = isScanProductionUpload
      ? 524_288_000 // 500 MB for private pipeline RAWs and artifacts
      : event.url.pathname.startsWith('/api/admin/uploads/')
        ? 34_000_000 // 32 MB chunked manual batch uploads
        : event.url.pathname === '/api/upload' ||
            event.url.pathname === '/api/internal/storage/upload' ||
            event.url.pathname === '/api/avatar' ||
            event.url.pathname === '/api/banner'
          ? 52_428_800
          : 10_000_000;
    if (Number(event.request.headers.get('content-length') || 0) > max)
      error(413, 'Arquivo ou solicitação acima do limite');
  }

  const allCookies = event.cookies.getAll();
  const rawAuthCookie = extractFullAuthCookie(allCookies);
  const hasAuthCookie = Boolean(rawAuthCookie);

  let user: any = null;
  let role: string | null = null;
  let authState: 'ANONYMOUS' | 'AUTH_PENDING' | 'AUTHENTICATED' | 'AUTH_ERROR' = 'ANONYMOUS';
  let sessionData: any;
  const authStart = performance.now();

  const isMedia = event.url.pathname.startsWith('/media/');
  const isStaticAsset =
    event.url.pathname.startsWith('/_app/') ||
    event.url.pathname.startsWith('/brand/') ||
    event.url.pathname === '/favicon.ico' ||
    event.url.pathname === '/robots.txt';

  if (isMedia || isStaticAsset) {
    // Public assets need no session. Private media verifies identity after its access class is known.
  } else if (!hasAuthCookie || !rawAuthCookie) {
    authState = 'ANONYMOUS';
    user = null;
    role = null;
    if (allCookies.some((c: any) => /^sb-.*-auth-token(?:\.\d+)?$/.test(c.name) || c.name === 'sb-izregkwaqdygwioqzwwo-auth-token')) {
      clearAllAuthCookies(event.cookies);
    }
  } else {
    const { jwt, accessToken } = decodeSessionJwt(rawAuthCookie);
    const nowSec = Math.floor(Date.now() / 1000);
    const isNotExpired = Boolean(jwt?.exp && jwt.exp > nowSec);

    if (jwt && isNotExpired) {
      try {
        sessionData = await resolveSessionData(jwt, accessToken, event.platform?.env);
        if (sessionData?.user) {
          user = sessionData.user;
          role = sessionData.role;
          authState = 'AUTHENTICATED';
          event.locals.sessionCache = sessionData;
          event.locals.user = user;
          event.locals.role = role;

          if (jwt.session_id && shouldTouchSession(jwt.session_id)) {
            void touchSessionLastSeen(jwt.sub, jwt.session_id, unwrapBasePostgresEnv(event.platform?.env));
          }

          // Sliding session renewal: if less than 7 days left on 30-day session, renew
          if (jwt.exp && jwt.exp - nowSec < 60 * 60 * 24 * 7) {
            try {
              const secret = getAuthSecret(event.platform?.env);
              const freshExp = nowSec + (60 * 60 * 24 * 30);
              // Persist the new expiry first; a revocation or DB failure must win.
              const renewed = await renewSessionExpiry(jwt.sub, jwt.session_id!, freshExp, event.platform?.env);
              if (renewed) {
                const freshJwt = await signSessionJwt({ ...jwt, iat: nowSec, exp: freshExp }, secret);
                const freshSession: AuthSession = {
                  access_token: freshJwt,
                  refresh_token: crypto.randomUUID(),
                  token_type: 'bearer',
                  expires_in: 60 * 60 * 24 * 30,
                  expires_at: freshExp,
                  session_id: jwt.session_id,
                  user
                };
                const isSecure = event.url.protocol === 'https:' || !['localhost', '127.0.0.1'].includes(event.url.hostname);
                setAuthCookie(event.cookies, freshSession, isSecure);
              }
            } catch {
              // Non-fatal sliding renewal error; keep current valid session.
            }
          }
        } else {
          // Token claims unverified or member row missing in YugabyteDB
          user = null;
          authState = 'ANONYMOUS';
          role = null;
          clearAllAuthCookies(event.cookies);
        }
      } catch (err: any) {
        if (err?.message === 'SESSION_DB_UNAVAILABLE') {
          // Database outage is not an invalid credential: never authorize and
          // never delete the cookie, so a transient failure can recover.
          user = null;
          authState = 'AUTH_ERROR';
          role = null;
        } else {
          // Cryptographic signature invalid, expired, revoked, or malformed.
          user = null;
          authState = 'ANONYMOUS';
          role = null;
          clearAllAuthCookies(event.cookies);
        }
      }
    } else {
      // Token missing, expired, or invalid. Clear cookie cleanly.
      authState = 'ANONYMOUS';
      user = null;
      role = null;
      clearAllAuthCookies(event.cookies);
    }
  }

  const authDuration = Math.round(performance.now() - authStart);

  event.locals.user = user
    ? {
        ...user,
        ...(sessionData?.profile || {}),
        id: user.id,
        avatar_id: sessionData?.profile?.avatar_id ?? user.avatar_id ?? null,
        avatar_crop: sessionData?.profile?.avatar_crop ?? user.avatar_crop ?? null,
        avatar_frame_id: sessionData?.profile?.avatar_frame_id ?? user.avatar_frame_id ?? null,
        display_name: sessionData?.profile?.display_name ?? user.display_name ?? null
      }
    : null;
  event.locals.profile = sessionData?.profile || null;
  event.locals.authState = authState;
  event.locals.role = role;

  // Session validation depends on authoritative YugabyteDB. During an outage
  // we cannot distinguish a revoked session from an active one: everything is
  // fail-closed except the explicit read-only public allowlist and the
  // local-only logout (which never claims server revocation). Public pages
  // render anonymously — never as the cookie's user — and the cookie is kept
  // so the next request re-checks the persisted session (revocation still wins
  // as soon as the DB recovers).
  if (authState === 'AUTH_ERROR' && !isAllowedDuringOutage(event.request.method, event.url.pathname)) {
    return new Response(
      JSON.stringify({
        message:
          'A verificação da sessão está temporariamente indisponível. Tente novamente em instantes ou saia apenas deste navegador em /logout-local (a sessão no servidor não será revogada).',
        localLogout: '/logout-local'
      }),
      {
        status: 503,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'private, no-cache, no-store, must-revalidate',
          'Retry-After': '5'
        }
      }
    );
  }

  // Strict fail-closed security for administrative areas
  if (event.url.pathname.startsWith('/admin')) {
    if (event.locals.authState === 'AUTH_PENDING' || event.locals.authState === 'AUTH_ERROR') {
      return new Response(JSON.stringify({ message: 'A verificação da equipe está temporariamente em recuperação. Tente novamente em instantes.' }), {
        status: 503,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'private, no-cache, no-store, must-revalidate',
          'Pragma': 'no-cache',
          'Expires': '0'
        }
      });
    }
    if (!event.locals.user) {
      return new Response(null, {
        status: 303,
        headers: {
          'Location': `/entrar?redirect=${encodeURIComponent(event.url.pathname + event.url.search)}`,
          'Cache-Control': 'private, no-cache, no-store, must-revalidate',
          'Pragma': 'no-cache',
          'Expires': '0'
        }
      });
    }
    if (!['STAFF_SITE', 'MODERATOR', 'ADMIN', 'GERENTE'].includes(event.locals.role || '')) {
      // No panel access at all: 'Voltar ao painel' would loop back into this 403.
      return adminForbidden(event.request, 'Esta área é exclusiva da equipe editorial.', { href: '/', label: 'Voltar ao início' });
    }
    // Members & roles: Líder and Moderador (admin-rbac limits what a Moderador may change). Site settings: Líder only.
    if (event.url.pathname.startsWith('/admin/gestao/configuracoes') && event.locals.role !== 'ADMIN') {
      return adminForbidden(event.request, 'Esta área é exclusiva da liderança do site.');
    }
    if ((event.url.pathname.startsWith('/admin/gestao') || event.url.pathname.startsWith('/admin/rankings')) && !isSiteAdminRole(event.locals.role)) {
      return adminForbidden(event.request, 'Esta área é exclusiva da liderança e da moderação do site.');
    }
  }

  const resolved = await resolve(event, {
    filterSerializedResponseHeaders: (name: string) => name === 'content-range'
  });

  // Media and static assets handle their own caching and security headers; return immediately
  if (isMedia || isStaticAsset) {
    const mediaResponse = new Response(resolved.body, resolved);
    mediaResponse.headers.set('X-Robots-Tag', 'noindex, noimageindex');
    return mediaResponse;
  }

  const response = new Response(resolved.body, resolved);
  // nosniff, X-Frame-Options, Permissions-Policy and HSTS come from nginx (single source, B-003).
  // Keep a stricter policy set by the route itself (the email-confirmation page
  // carries a bearer token in its URL and must answer with no-referrer).
  if (!response.headers.has('Referrer-Policy')) {
    response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  }
  // The confirmation link carries a one-shot token in its query. Its redirect
  // must not be cached and must not forward any Referer to the next hop; the
  // form page then re-declares `same-origin` so the browser keeps the real
  // Origin on the POST (see src/routes/auth/confirm-email/+server.ts).
  // Trailing slashes are normalized because the route opts out of SvelteKit's
  // own headerless 308 (`trailingSlash = 'ignore'`), so this sees its 303 too.
  if (event.url.pathname.replace(/\/+$/, '') === '/auth/confirm-email' && response.status >= 300 && response.status < 400) {
    response.headers.set('Referrer-Policy', 'no-referrer');
    response.headers.set('Cache-Control', 'no-store');
  }
  
  const totalDuration = Math.round(performance.now() - reqStart);
  const renderDuration = Math.max(0, totalDuration - authDuration);
  response.headers.set('Server-Timing', `auth;dur=${authDuration}, render;dur=${renderDuration}, total;dur=${totalDuration}`);

  // Only the default anonymous Home document is safe to share. Personalized
  // pages (including anonymous age/blur preferences) remain strictly private.
  // Static assets and media endpoints handle their own caching headers.
  if (!isMedia && !isStaticAsset) {
    const isHtml = response.headers.get('content-type')?.includes('text/html') || event.request.headers.get('accept')?.includes('text/html');
    const isApi = event.url.pathname.startsWith('/api/');
    const hasHomePreference = Boolean(event.cookies.get('nox-age-status') || event.cookies.get('nox-blur-nsfw'));
    const isSharedAnonymousHome =
      isHtml &&
      event.request.method === 'GET' &&
      event.url.pathname === '/' &&
      !event.url.search &&
      !user &&
      !hasAuthCookie &&
      !hasHomePreference;

    const isPrivateArea =
      user ||
      hasAuthCookie ||
      Boolean(event.request.headers.get('authorization')) ||
      event.url.pathname === '/adulto' ||
      event.url.pathname.startsWith('/adulto/') ||
      event.url.pathname.startsWith('/admin') ||
      event.url.pathname.startsWith('/api/admin') ||
      event.url.pathname.startsWith('/api/staff') ||
      event.url.pathname.startsWith('/api/scan') ||
      event.url.pathname.startsWith('/api/internal') ||
      event.url.pathname.startsWith('/api/action') ||
      event.url.pathname.startsWith('/api/auth') ||
      event.url.pathname.startsWith('/auth') ||
      event.url.pathname.startsWith('/me') ||
      event.url.pathname === '/scan' ||
      event.url.pathname.startsWith('/scan/') ||
      event.url.pathname.startsWith('/perfil') ||
      event.url.pathname.startsWith('/biblioteca') ||
      event.url.pathname.startsWith('/favoritos') ||
      event.url.pathname.startsWith('/historico') ||
      event.url.pathname.startsWith('/notificacoes') ||
      event.url.pathname.startsWith('/settings') ||
      event.url.pathname.startsWith('/configuracoes');

    const existingCacheControl = response.headers.get('Cache-Control') || '';
    const isExplicitlyPublic = existingCacheControl.includes('public');
    const hasExplicitCache = existingCacheControl.length > 0 && !existingCacheControl.includes('no-store');

    if (isPrivateArea) {
      response.headers.set('Cache-Control', 'private, no-cache, no-store, must-revalidate');
      response.headers.set('CDN-Cache-Control', 'private, no-cache, no-store, must-revalidate');
      response.headers.set('Cloudflare-CDN-Cache-Control', 'private, no-cache, no-store, must-revalidate');
      response.headers.set('Vary', 'Cookie, Authorization, Accept');
      response.headers.set('Pragma', 'no-cache');
      response.headers.set('Expires', '0');
    } else if (isExplicitlyPublic) {
      // Preserve explicit public caching configured by public routes (+page.server.ts / +server.ts)
      // Edge pre-worker cache MUST NOT bypass worker guards for HTML documents or JSON APIs; in-worker shared cache handles it.
      if (isHtml || isApi) {
        response.headers.set('CDN-Cache-Control', 'private, no-cache, no-store, must-revalidate');
        response.headers.set('Cloudflare-CDN-Cache-Control', 'private, no-cache, no-store, must-revalidate');
      }
      response.headers.set('Vary', 'Accept-Encoding');
    } else if (hasExplicitCache) {
      // Preserve explicit private max-age caching (e.g. for anonymous user with adult/blur preferences)
      if (isHtml || isApi) {
        response.headers.set('CDN-Cache-Control', 'private, no-cache, no-store, must-revalidate');
        response.headers.set('Cloudflare-CDN-Cache-Control', 'private, no-cache, no-store, must-revalidate');
      }
      response.headers.set('Vary', 'Cookie, Accept');
    } else if (isSharedAnonymousHome) {
      response.headers.set('Cache-Control', 'public, max-age=30, s-maxage=30, stale-while-revalidate=60');
      response.headers.set('CDN-Cache-Control', 'private, no-cache, no-store, must-revalidate');
      response.headers.set('Cloudflare-CDN-Cache-Control', 'private, no-cache, no-store, must-revalidate');
      response.headers.set('Vary', 'Accept-Encoding');
    } else if (response.status >= 400) {
      response.headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
      response.headers.set('CDN-Cache-Control', 'no-store');
      response.headers.set('Cloudflare-CDN-Cache-Control', 'no-store');
      response.headers.set('Pragma', 'no-cache');
      response.headers.set('Expires', '0');
    } else if (isHtml || isApi) {
      response.headers.set('Cache-Control', 'private, no-cache, no-store, must-revalidate');
      response.headers.set('CDN-Cache-Control', 'private, no-cache, no-store, must-revalidate');
      response.headers.set('Cloudflare-CDN-Cache-Control', 'private, no-cache, no-store, must-revalidate');
      response.headers.set('Vary', 'Cookie, Authorization, Accept');
      response.headers.set('Pragma', 'no-cache');
      response.headers.set('Expires', '0');
    }

    if (isHtml) {
      response.headers.set(
        'Accept-CH',
        'Save-Data, ECT, Downlink, DPR, Viewport-Width, Device-Memory, Sec-CH-UA-Mobile'
      );
    }

    // Authoritative Nginx micro-cache instruction (strictly anonymous public 200 GET HTML without personalization/Set-Cookie).
    if (!building) {
      const hasReaderPref = Boolean(
        event.cookies.get('nox_reader_prefs') ||
          event.cookies.get('nox-reader-prefs') ||
          event.cookies.get('nox_net_hint')
      );
      const hasAdaptiveHint =
        event.url.pathname.startsWith('/ler/') &&
        Boolean(
          event.request.headers.get('save-data') === 'on' ||
            event.request.headers.get('ect') ||
            event.request.headers.get('downlink') ||
            event.request.headers.get('device-memory') ||
            event.request.headers.get('sec-ch-ua-mobile') === '?1' ||
            /Android|Mobile|iPhone|iPod|Opera Mini|SamsungBrowser/i.test(event.request.headers.get('user-agent') || '')
        );
      const hasSetCookie = response.headers.has('Set-Cookie');
      const path = event.url.pathname;
      // Avoid event.url.searchParams on prerenderable routes (SvelteKit forbids accessing searchParams during prerender).
      const isAdultOrPreviewQuery = /(?:^|[?&])(?:adult|preview)(?:=|&|$)/.test(event.url.search);
      const canNginxMicroCache =
        !isPrivateArea &&
        path !== '/' &&
        !path.startsWith('/lancamentos') &&
        isHtml &&
        event.request.method === 'GET' &&
        response.status === 200 &&
        !hasHomePreference &&
        !hasReaderPref &&
        !hasAdaptiveHint &&
        !hasSetCookie &&
        !isAdultOrPreviewQuery &&
        (isSharedAnonymousHome || isExplicitlyPublic);

      if (canNginxMicroCache) {
        const accelTtl = path === '/'
          ? '15'
          : path.startsWith('/catalogo')
            ? '20'
            : path.startsWith('/ler/')
              ? '60'
              : '30';
        response.headers.set('X-Accel-Expires', accelTtl);
      } else {
        response.headers.set('X-Accel-Expires', '0');
      }
    }
  }
  response.headers.set('X-Robots-Tag', 'noindex, nofollow, noarchive');

  return response;
}

const escapeHtml = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// Browsers navigating here used to get raw JSON; API callers still get JSON.
function adminForbidden(request: Request, message: string, back = { href: '/admin', label: 'Voltar ao painel' }): Response {
  const headers = {
    'Cache-Control': 'private, no-cache, no-store, must-revalidate',
    Pragma: 'no-cache',
    Expires: '0',
  };
  if (!(request.headers.get('accept') || '').includes('text/html')) {
    return new Response(JSON.stringify({ message }), { status: 403, headers: { ...headers, 'Content-Type': 'application/json' } });
  }
  const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Acesso restrito · Project Nox</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#07080c;color:#e5e7eb;font:16px/1.5 system-ui,sans-serif;padding:24px}main{max-width:32rem}small{color:#a78bfa;letter-spacing:.12em;font-weight:700}h1{font-size:2rem;margin:.25rem 0}p{color:#9ca3af}a{display:inline-block;margin-top:1rem;padding:.75rem 1.25rem;border-radius:.75rem;background:#7c3aed;color:#fff;text-decoration:none;font-weight:600}</style></head>
<body><main><small>PROJECT NOX · 403</small><h1>Acesso restrito.</h1><p>${escapeHtml(message)}</p><a href="${back.href}">${back.label}</a></main></body></html>`;
  return new Response(html, { status: 403, headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' } });
}

export const handle: Handle = async ({ event, resolve }) => {
  const reqStart = performance.now();

  // adapter-cloudflare's emulate() memoizes one platform instance and returns it
  // for every request (consumed at @sveltejs/kit respond.js:226). Writing to it
  // (injected env below, request-scoped read session) would leak one request's
  // state into concurrent ones, so each request works on its own shallow copy.
  event.platform = { ...(event.platform as any) };

  // SvelteKit throws a plain Error (→ 500) for the reserved `?/default` action name
  // (kit runtime/server/page/actions.js); it is a client error.
  if (event.request.method === 'POST' && event.url.searchParams.has('/default')) {
    return new Response('Bad Request', { status: 400, headers: { 'Cache-Control': 'no-store' } });
  }

  const isPrerenderableStatic = building || event.url.pathname === '/sobre' || event.url.pathname === '/privacidade';
  if (isPrerenderableStatic) {
    return handleRequest(event, resolve, reqStart);
  }

  injectVpsOrDevPlatform(event);

  return withPostgresReadSession(
    event.platform?.env,
    async (sessionEnv) => {
      const platform = event.platform as any;
      const previousEnv = platform?.env;
      if (platform && sessionEnv) {
        platform.env = sessionEnv;
      }
      try {
        return await handleRequest(event, resolve, reqStart);
      } finally {
        // event.platform can be shared by workerd/test:browser. Do not retain
        // a request-scoped (and soon closed) read session on it.
        if (platform && sessionEnv) {
          platform.env = previousEnv;
        }
      }
    },
    2
  );
};

// Unhandled-error logging is a security boundary. The request URL, its path,
// query string and headers are attacker-controlled and may carry a one-shot
// credential (email-change token, OAuth code, reset key). The error message,
// stack and raw error object are dropped too: regex scrubbing of untrusted text
// cannot prove a secret is gone. Only fixed, developer-controlled fields are
// kept — an allowlisted error name/code, an HTTP status and the route pattern
// (never the concrete path).
const LOGGABLE_ERROR_NAMES = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'URIError',
  'EvalError',
  'AggregateError'
]);
// SQLSTATEs and app codes this codebase raises on purpose. Anything else
// (including a thrown object that stuffs a secret into `code`) is dropped.
const LOGGABLE_ERROR_CODES = new Set([
  '23502',
  '23503',
  '23505',
  '40001',
  '40P01',
  '42501',
  '42P01',
  '57014',
  'XX000',
  'POSTGRES_READ_SESSION_CLOSED'
]);
// A route id is a developer-defined pattern (`/u/[username]`), never the
// concrete request path. The charset gate keeps control characters out.
const LOGGABLE_ROUTE_ID = /^\/[A-Za-z0-9._~/[\]=-]{0,200}$/;

function loggableName(error: any): string {
  return LOGGABLE_ERROR_NAMES.has(error?.name) ? error.name : 'Error';
}

function loggableCode(error: any): string | undefined {
  return LOGGABLE_ERROR_CODES.has(error?.code) ? error.code : undefined;
}

function loggableStatus(error: any): number | undefined {
  const status = error?.status;
  return Number.isInteger(status) && status >= 400 && status <= 599 ? status : undefined;
}

function loggableRoute(event: any): string | undefined {
  const id = event?.route?.id;
  return typeof id === 'string' && LOGGABLE_ROUTE_ID.test(id) ? id : undefined;
}

// Code location only (file basename:line:col of the top frames): no message,
// function names or directories, so an unexpected error is diagnosable without
// logging data. Message lines are skipped so a crafted message cannot pose as a frame.
const STACK_FRAME_LOCATION = /^at .*?([A-Za-z0-9_.-]{1,80}\.(?:js|mjs|cjs|ts|svelte)):(\d{1,7}):(\d{1,7})\)?$/;

function loggableLocation(error: any): string | undefined {
  if (typeof error?.stack !== 'string') return undefined;
  const skip = 1 + (typeof error.message === 'string' ? error.message.split('\n').length - 1 : 0);
  const frames = error.stack
    .split('\n')
    .slice(skip, skip + 3)
    .map((line: string) => STACK_FRAME_LOCATION.exec(line.trim()))
    .filter(Boolean)
    .map((m: RegExpExecArray) => `${m[1]}:${m[2]}:${m[3]}`);
  return frames.length ? frames.join(' < ') : undefined;
}

export const handleError = ({ error, event, status: kitStatus }: any) => {
  // A missing route also lands here (SvelteKitError 404): it is not a server fault, so no alarm log and no 500 text.
  if (kitStatus === 404) return { message: 'Página não encontrada' };
  const entry: Record<string, string | number> = { name: loggableName(error) };
  const code = loggableCode(error);
  if (code) entry.code = code;
  const status = loggableStatus(error);
  if (status) entry.status = status;
  const route = loggableRoute(event);
  if (route) entry.route = route;
  const at = loggableLocation(error);
  if (at) entry.at = at;
  console.error('[UNHANDLED SERVER ERROR]', entry);
  // SvelteKit only calls handleError for unexpected errors; expected errors
  // from `error(status, message)` keep their own client message without
  // reaching here (node_modules/@sveltejs/kit/src/runtime/server/utils.js).
  // The raw message can embed a secret, so the client gets a fixed string.
  return { message: 'Erro interno no servidor' };
};

