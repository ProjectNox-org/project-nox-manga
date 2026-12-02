import { redirect } from '@sveltejs/kit';
import { applyEmailChange, verifyEmailChangeToken } from '$lib/server/account-security';
import { canDispatchOutboxImmediately, scheduleImmediateOutboxTask } from '$lib/server/immediate-outbox';
import { invalidateUserSession } from '$lib/server/session-cache';
import { invalidateRecipientContactCache } from '$lib/server/recipient-identity';
import { createNotification } from '$lib/server/notifications';

const PAGE = '/auth/confirm-email';
const TOKEN_COOKIE = 'nox-email-change';
// Both `/auth/confirm-email` and `/auth/confirm-email/` must reach this handler:
// SvelteKit's own trailing-slash redirect is answered before hooks.server.ts and
// would carry the token in `Location` without `no-referrer`/`no-store`.
export const trailingSlash = 'ignore';
const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char] as string));
const maskEmail = (email: string) => {
  const [local, domain] = email.split('@');
  return `${local ? local[0] : ''}***@${domain || ''}`;
};

const HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  // `same-origin`, not `no-referrer`: Chromium/Firefox downgrade a same-origin
  // form POST's Origin to `null` under `no-referrer`, which the strict origin
  // check rejects (403). This still withholds the token page from cross-origin
  // Referers, and the token is not in the rendered URL.
  'referrer-policy': 'same-origin',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
};

const render = (inner: string) =>
  new Response(
    `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Confirmação de e-mail</title></head>
<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#f1f0f5;background:#0c0a13">
<main>${inner}</main></body></html>`,
    { status: 200, headers: HEADERS }
  );

const confirmPage = (token: string, maskedEmail: string) => render(`<h1 style="font-size:1.25rem">Confirmar novo e-mail</h1>
<p>Confirme a troca do e-mail da sua conta para <strong>${escapeHtml(maskedEmail)}</strong>. O link expira em uma hora e só pode ser usado uma vez.</p>
<form method="POST"><input type="hidden" name="token" value="${escapeHtml(token)}"><button type="submit" style="padding:.75rem 1.25rem;border:0;border-radius:.5rem;background:#7c3aed;color:#fff;font-weight:600;cursor:pointer">Confirmar troca de e-mail</button></form>
<p style="font-size:.875rem;color:#c4c0d0">Se você não solicitou esta alteração, ignore esta página.</p>`);

// No token, address or confirmation link is ever echoed back here: the page is
// public because every session is revoked as soon as the change is applied.
const resultPage = (state: string) =>
  render(
    state === 'done'
      ? `<h1 style="font-size:1.25rem">E-mail atualizado</h1><p>A troca foi concluída e, por segurança, todas as sessões foram encerradas. Entre novamente com o novo endereço e sua senha.</p>`
      : state === 'error'
        ? `<h1 style="font-size:1.25rem">Não foi possível concluir</h1><p>O endereço não pôde ser atualizado agora. Solicite uma nova confirmação nas configurações da conta.</p>`
        : `<h1 style="font-size:1.25rem">Link inválido</h1><p>Este link é inválido, já foi usado ou expirou. Solicite uma nova confirmação nas configurações da conta.</p>`
  );

// GET is intentionally side-effect free: mail scanners prefetch links. The
// token is moved out of the URL into an HttpOnly cookie and the browser is
// redirected to a clean address, so the token never reaches the rendered
// document, the form's Referer or a shared cache. The redirect itself is
// served `no-referrer` + `no-store` by hooks.server.ts; the remaining request
// is the browser's own GET with the token in the query, which is why
// handleError logs neither the URL nor any query name or value.
export const GET = async ({ url, cookies, platform }: any) => {
  const token = url.searchParams.get('token') || '';
  if (token) {
    const payload = await verifyEmailChangeToken(token, platform?.env);
    if (!payload) redirect(303, `${PAGE}?state=invalid`);
    cookies.set(TOKEN_COOKIE, token, {
      path: PAGE,
      httpOnly: true,
      // Lax: the link opens as a cross-site top-level navigation, so a Strict
      // cookie would not be sent on the redirect that renders the form.
      sameSite: 'lax',
      // Behind a TLS-terminating proxy the request URL is http even for https
      // clients; only plain localhost may omit Secure.
      secure: url.protocol === 'https:' || !['localhost', '127.0.0.1', '::1', '[::1]'].includes(url.hostname),
      maxAge: 900
    });
    redirect(303, PAGE);
  }
  const state = url.searchParams.get('state');
  if (state === 'done' || state === 'error' || state === 'invalid') return resultPage(state);
  const stored = cookies.get(TOKEN_COOKIE) || '';
  const payload = stored ? await verifyEmailChangeToken(stored, platform?.env) : null;
  if (!payload) return resultPage('invalid');
  return confirmPage(stored, maskEmail(payload.newEmail));
};

export const POST = async ({ request, cookies, platform }: any) => {
  const form = await request.formData().catch(() => null);
  const fromForm = form ? String(form.get('token') || '') : '';
  const token = fromForm || cookies.get(TOKEN_COOKIE) || '';
  // The confirmation attempt is one-shot, success or failure.
  cookies.delete(TOKEN_COOKIE, { path: PAGE });
  const payload = await verifyEmailChangeToken(token, platform?.env);
  if (!payload) redirect(303, `${PAGE}?state=invalid`);
  let applied = false;
  try {
    applied = await applyEmailChange(payload, platform?.env);
  } catch (error: any) {
    // Never log the token, the address or the DB message (which may contain both).
    console.warn('[EMAIL_CHANGE_CONFIRM_FAILED]', { code: String(error?.code || 'unknown') });
  }
  if (!applied) redirect(303, `${PAGE}?state=error`);
  invalidateRecipientContactCache(payload.userId);
  if (canDispatchOutboxImmediately(platform)) {
    scheduleImmediateOutboxTask(async () => {
      const mod = await import('$lib/server/account-email-outbox');
      if (typeof mod.runAccountOutboxIsolated === 'function') {
        return mod.runAccountOutboxIsolated({ env: platform?.env, workerId: 'immediate-email-change', limit: 2 });
      }
      return null;
    });
  }
  // The security notice is enqueued inside applyEmailChange's transaction, so
  // there is no direct send here: the outbox processor is the only delivery path.
  // Also record an in-app security notification (skipEmail: true) so the user
  // sees the alert in their notification center without sending a duplicate email.
  await createNotification({
    recipientUserId: payload.userId,
    type: 'SECURITY_EMAIL_CHANGED',
    title: 'E-mail da conta alterado',
    body: `O endereço de e-mail da sua conta foi alterado para ${maskEmail(payload.newEmail)}. Todas as sessões anteriores foram encerradas por segurança.`,
    deepLink: '/me?tab=settings',
    priority: 'URGENT',
    dedupeKey: `sec_email_changed:${payload.userId}:${payload.fingerprint}`,
    skipEmail: true,
    platform
  }).catch(() => {});
  invalidateUserSession(payload.userId);
  redirect(303, `${PAGE}?state=done`);
};
