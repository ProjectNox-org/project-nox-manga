import { error } from '@sveltejs/kit';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { matchesETag, verifyMihonAuth } from '$lib/server/mihon';
import {
  resolveBotDownloadClient,
  normalizeBotReference,
  deduceMangaShardFromFileId
} from '$lib/server/storage-router';
import { TelegramStorageError } from '$lib/server/telegram';
import { extractFullAuthCookie, decodeSessionJwt, resolveSessionData } from '$lib/server/session-cache';
import { generateThumbnail } from '$lib/server/thumbnail';
import { fetchMediaMetadataFromPostgres, executePostgresSql, invalidateMediaMetadataCache } from '$lib/server/postgres';
import {
  MAX_COVER_THUMBNAIL_BYTES,
  persistCoverThumbnail,
  readBoundedCoverResponse,
  readCoverThumbnail
} from '$lib/server/cover-thumbnail-cache';
import { isMediaRevoked, purgeMediaVariants, classifyMediaAccess } from '$lib/server/media-revocation';
import { isSiteStaffRole } from '$lib/role-labels';

const ALLOWED_VARIANT_WIDTHS = new Set([96, 128, 192, 256, 325, 384, 512, 650, 750, 900, 960]);

type SharpLike = ((
  input: Uint8Array,
  options?: { animated?: boolean; page?: number; failOn?: string }
) => {
  rotate: () => any;
  resize: (opts: { width: number; withoutEnlargement?: boolean; fit?: string }) => any;
  webp: (opts: { quality?: number; effort?: number }) => any;
  toBuffer: () => Promise<Buffer>;
}) & {
  concurrency?: (n?: number) => number;
  cache?: (opts?: { memory?: number; files?: number; items?: number } | boolean) => unknown;
};

let sharpLoadAttempted = false;
let cachedSharp: SharpLike | null = null;

async function getOptionalSharp(): Promise<SharpLike | null> {
  if (sharpLoadAttempted) return cachedSharp;
  sharpLoadAttempted = true;
  if (typeof process === 'undefined' || !process.versions?.node) {
    cachedSharp = null;
    return null;
  }
  try {
    const pkgName = 'sharp';
    const mod = await import(/* @vite-ignore */ pkgName);
    const factory = (mod?.default || mod) as SharpLike;
    if (typeof factory === 'function') {
      factory.concurrency?.(1);
      factory.cache?.({ memory: 24, files: 10, items: 50 });
      cachedSharp = factory;
    } else {
      cachedSharp = null;
    }
  } catch {
    cachedSharp = null;
  }
  return cachedSharp;
}

function safeTokenCompare(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const encoder = new TextEncoder();
  const a = encoder.encode(provided);
  const b = encoder.encode(expected);
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function isAuthorizedForMedia(
  mediaMeta: any,
  classification: ReturnType<typeof classifyMediaAccess>,
  cookies: any,
  request: Request,
  platformEnv?: any
): Promise<{
  allowed: boolean;
  isAdultRestricted: boolean;
  isAdultAllowed: boolean;
  isStaff: boolean;
  isOwner: boolean;
  isAuthenticatedAllowed: boolean;
}> {
  if (classification.isPublic) {
    return {
      allowed: true,
      isAdultRestricted: false,
      isAdultAllowed: false,
      isStaff: false,
      isOwner: false,
      isAuthenticatedAllowed: false
    };
  }
  let verifiedSession = null;
  const rawCookie = extractFullAuthCookie(cookies.getAll());
  const authHeader = request.headers.get('authorization') || '';
  const token = rawCookie || (authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '');
  if (token) {
    const { jwt, accessToken } = decodeSessionJwt(token);
    if (jwt) {
      try {
        verifiedSession = await resolveSessionData(null, jwt, accessToken, platformEnv);
      } catch {
        // Authentication resolution failure
      }
    }
  }
  const isStaff = isSiteStaffRole(verifiedSession?.role);
  const isOwner = Boolean(verifiedSession?.user?.id && mediaMeta.created_by === verifiedSession.user.id);
  const isAuthenticatedAllowed = mediaMeta.access_class === 'AUTHENTICATED' && Boolean(verifiedSession?.user?.id);
  const isAdultRestricted = classification.category === 'RESTRICTED' && classification.reason === 'CONTENT_RATING_ADULT_18';
  let isAdultAllowed = false;
  if (isAdultRestricted) {
    const ageCookie = cookies.get('nox-age-status');
    const sessionAgeStatus = verifiedSession?.profile?.age_status;
    // Verified profile age wins over the client cookie, as in resolveServerAgeStatus (B-063).
    const effectiveAge = sessionAgeStatus === 'ADULT' || sessionAgeStatus === 'MINOR' ? sessionAgeStatus : ageCookie;
    if (isStaff || isOwner || effectiveAge === 'ADULT') {
      isAdultAllowed = true;
    } else if (!rawCookie && authHeader.startsWith('Bearer ')) {
      const mihonAuth = await verifyMihonAuth(request, platformEnv).catch(() => null);
      if (mihonAuth?.authenticated && mihonAuth.ageStatus === 'ADULT') {
        isAdultAllowed = true;
      }
    }
  }
  const allowed = isStaff || isOwner || isAuthenticatedAllowed || isAdultAllowed;
  return { allowed, isAdultRestricted, isAdultAllowed, isStaff, isOwner, isAuthenticatedAllowed };
}

const COVER_BODY_IDLE_TIMEOUT_MS = 12_000;
const storageShardBotCache = new Map<string, string>();

async function downloadCoverWithTransientRetry(
  client: { download: (fileId: string) => Promise<ReadableStream<Uint8Array>> },
  fileId: string
) {
  try {
    return await client.download(fileId);
  } catch (failure) {
    const status = failure instanceof TelegramStorageError ? failure.status : undefined;
    // A single bounded retry covers transient Telegram/network/429 failures without
    // turning a broken cover into an unbounded request loop or rate-limit storm.
    if (status === undefined || status >= 500 || status === 429) {
      const waitMs = status === 429
        ? Math.min(Math.max(((failure as TelegramStorageError).retryAfter ?? 1) * 1000, 150), 1500)
        : 100;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      return client.download(fileId);
    }
    throw failure;
  }
}

function buildCandidateBotRefs(primaryBotRef: string, storedBotRef?: string | null, deducedBotRef?: string | null): string[] {
  const normalizedPrimary = normalizeBotReference(primaryBotRef);
  if (normalizedPrimary === 'PRODUCTION_STORAGE') {
    return ['PRODUCTION_STORAGE'];
  }
  const candidates = [
    normalizedPrimary,
    normalizedPrimary === 'MANGA_STORAGE_01' ? 'MANGA_STORAGE_01_LEGACY' : null,
    storedBotRef ? normalizeBotReference(storedBotRef) : null,
    deducedBotRef ? normalizeBotReference(deducedBotRef) : null,
    'MANGA_STORAGE_01',
    'MANGA_STORAGE_01_LEGACY',
    'MANGA_STORAGE_2',
    'OVERFLOW_STORAGE'
  ].filter((ref): ref is string => Boolean(ref) && ref !== 'PRODUCTION_STORAGE');
  return Array.from(new Set(candidates));
}

async function toUint8Array(body: BodyInit, idleTimeoutMs = COVER_BODY_IDLE_TIMEOUT_MS): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
  if (typeof body === 'string') return new TextEncoder().encode(body);
  if (body && typeof (body as any).getReader === 'function') {
    const reader = (body as ReadableStream<Uint8Array>).getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const next = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('cover body timed out')), idleTimeoutMs);
          })
        ]).finally(() => {
          if (timer) clearTimeout(timer);
        });
        const { done, value } = next;
        if (done) break;
        if (value) {
          chunks.push(value);
          total += value.length;
        }
      }
    } catch (failure) {
      await reader.cancel().catch(() => {});
      throw failure;
    }
    const result = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      result.set(c, offset);
      offset += c.length;
    }
    return result;
  }
  return new Uint8Array();
}

function toResponseBodyInit(val: ReadableStream<Uint8Array> | Uint8Array): BodyInit {
  if (val instanceof Uint8Array) return new Uint8Array(val);
  return val as ReadableStream<Uint8Array<ArrayBuffer>>;
}

async function downloadTelegramMedia(
  client: { download: (fileId: string) => Promise<ReadableStream<Uint8Array>> },
  providerKey: string
): Promise<ReadableStream<Uint8Array> | Uint8Array> {
  if (providerKey.startsWith('tgc:')) {
    const rawChunks = providerKey.slice(4).split(',');
    const downloaded: Uint8Array[] = [];
    for (const chunk of rawChunks) {
      const fileId = chunk.split(':')[0].trim();
      if (!fileId) continue;
      const stream = await downloadCoverWithTransientRetry(client, fileId);
      const bytes = await toUint8Array(stream);
      downloaded.push(bytes);
    }
    const totalBytes = downloaded.reduce((acc, c) => acc + c.length, 0);
    const combined = new Uint8Array(totalBytes);
    let offset = 0;
    for (const c of downloaded) {
      combined.set(c, offset);
      offset += c.length;
    }
    return combined;
  }
  return downloadCoverWithTransientRetry(client, providerKey);
}

export const GET = async ({ locals: _locals, params, request, platform, cookies }: any) => {
  if (!/^[0-9a-f-]{36}$/.test(params.id)) error(404);

  // Preserve heavy 31MB uncompressed original and typo alias by redirecting to the 5.6MB optimized animated avatar
  if (params.id === 'bdaa2c94-260c-4f9c-85dc-edfc196815f1' || params.id === '4c812f93-6bb1-40f9-9151-dc2d20e86e5e') {
    const isRevoked = await isMediaRevoked(params.id, platform?.env?.COVER_THUMBNAILS) ||
      await isMediaRevoked('4c86bd8d-1ad8-4142-a660-55fc0824b22a', platform?.env?.COVER_THUMBNAILS);
    if (isRevoked) {
      return new Response(request.method === 'HEAD' ? null : JSON.stringify({ error: 'Acesso não autorizado' }), {
        status: 404,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
          'CDN-Cache-Control': 'no-store',
          'Cloudflare-CDN-Cache-Control': 'no-store',
          'Pragma': 'no-cache',
          'Expires': '0'
        }
      });
    }
    return new Response(null, {
      status: 302,
      headers: {
        'Location': '/media/4c86bd8d-1ad8-4142-a660-55fc0824b22a',
        'Cache-Control': 'public, max-age=86400, s-maxage=86400'
      }
    });
  }

  // 1. Check Cloudflare Edge Cache first for instantaneous sub-millisecond response
  const url = new URL(request.url);
  const sizeParam = url.searchParams.get('size');
  const coverVariant = sizeParam === 'thumb' || sizeParam === 'hero' ? sizeParam : null;
  const posterParam = url.searchParams.get('poster');
  const isPosterRequest = posterParam === '1' || posterParam === 'true';
  const rawW = Number(url.searchParams.get('w') || 0);
  const requestedWidth = ALLOWED_VARIANT_WIDTHS.has(rawW) ? rawW : 0;
  const expectedWarmToken = platform?.env?.NOX_STORAGE_BRIDGE_TOKEN;
  const auth = request.headers.get('authorization') || '';
  const internalCoverWarm = Boolean(
    coverVariant && expectedWarmToken && auth.startsWith('Bearer ') &&
    safeTokenCompare(auth.slice(7).trim(), expectedWarmToken)
  );
  // Do not reuse immutable v1/v2 thumbnails. v3 also avoids the old cold path
  // that buffered a complete small original merely to make a thumbnail.
  let canonicalUrl: string;
  if (isPosterRequest || requestedWidth > 0) {
    const vq = new URLSearchParams();
    if (coverVariant) vq.set('size', coverVariant);
    if (requestedWidth > 0) vq.set('w', String(requestedWidth));
    if (isPosterRequest) vq.set('poster', '1');
    canonicalUrl = `${url.origin}/media/${params.id}?${vq.toString()}`;
  } else {
    canonicalUrl = coverVariant ? `${url.origin}/media/${params.id}?size=${coverVariant}&v=3` : `${url.origin}/media/${params.id}`;
  }
  const cacheKey = new Request(canonicalUrl, { method: 'GET' });
  const cache = platform?.caches?.default || (typeof caches !== 'undefined' && (caches as any).default ? (caches as any).default : null);
  const hasAuth = Boolean(auth) || Boolean(extractFullAuthCookie(cookies.getAll()));
  const ctx = platform?.context || platform?.ctx;
  const waitUntil = typeof ctx?.waitUntil === 'function' ? ctx.waitUntil.bind(ctx) : undefined;
  if (cache && !internalCoverWarm) {
    try {
      const cached = await cache.match(cacheKey);
      const cachedCC = cached?.headers.get('cache-control') || '';
      if (cached && cached.status === 200 && !cachedCC.includes('private') && !cachedCC.includes('no-store')) {
        const isRevoked = await isMediaRevoked(params.id, platform?.env?.COVER_THUMBNAILS, { failClosed: true });
        if (isRevoked) {
          const purgeOptions = {
            cache,
            ctx,
            origin: url.origin,
            currentUrl: request.url,
            requirePurgeDispatch: true
          };
          if (waitUntil) {
            waitUntil(purgeMediaVariants(params.id, purgeOptions));
          } else {
            await purgeMediaVariants(params.id, purgeOptions);
          }
          if (!hasAuth) {
            return new Response(request.method === 'HEAD' ? null : JSON.stringify({ error: 'Acesso não autorizado' }), {
              status: 404,
              headers: {
                'Content-Type': 'application/json',
                'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
                'CDN-Cache-Control': 'no-store',
                'Cloudflare-CDN-Cache-Control': 'no-store',
                'Pragma': 'no-cache',
                'Expires': '0'
              }
            });
          }
        } else {
        const etag = cached.headers.get('ETag');
        if (etag && matchesETag(request.headers.get('if-none-match'), etag)) {
          const res = new Response(null, { status: 304, headers: cached.headers });
          res.headers.set('X-Media-Cache', 'HIT');
          return res;
        }

        const ifMatch = request.headers.get('if-match');
        if (ifMatch && ifMatch !== '*' && etag) {
          const matchEtags = ifMatch.split(',').map((s: string) => s.trim());
          if (!matchEtags.includes(etag.trim()) || etag.startsWith('W/')) {
            const res = new Response(null, { status: 412, headers: cached.headers });
            res.headers.set('X-Media-Cache', 'HIT');
            return res;
          }
        }

        if (request.method === 'HEAD') {
          const res = new Response(null, { status: 200, headers: cached.headers });
          res.headers.set('X-Media-Cache', 'HIT');
          return res;
        }

        const rangeHeader = request.headers.get('range');
        const ifRange = request.headers.get('if-range');
        let evaluateRange = Boolean(rangeHeader && request.method === 'GET');
        if (evaluateRange && ifRange) {
          // RFC 9110 §13.1.5: Strong validator comparison only. Weak ETags MUST NOT match.
          if (!etag || ifRange.trim().startsWith('W/') || ifRange.trim() !== etag.trim()) {
            evaluateRange = false;
          }
        }

        // Parse single byte range. Multi-range or invalid syntax is ignored per RFC 9110 §14.1.1 & §14.2
        const rangeMatch = evaluateRange && rangeHeader ? rangeHeader.trim().match(/^bytes=(\d*)-(\d*)$/) : null;
        const isRangeValid = Boolean(rangeMatch && (rangeMatch[1] !== '' || rangeMatch[2] !== ''));

        if (isRangeValid && rangeMatch) {
          const ab = await cached.arrayBuffer();
          const total = ab.byteLength;
          let start: number;
          let end: number;
          if (rangeMatch[1] === '' && rangeMatch[2] !== '') {
            const suffixLen = parseInt(rangeMatch[2], 10);
            if (suffixLen === 0 || total === 0) {
              const rangeErrHeaders = new Headers(cached.headers);
              rangeErrHeaders.set('Content-Range', `bytes */${total}`);
              rangeErrHeaders.set('X-Media-Cache', 'HIT');
              return new Response(null, { status: 416, headers: rangeErrHeaders });
            }
            start = Math.max(0, total - suffixLen);
            end = total - 1;
          } else {
            start = rangeMatch[1] ? parseInt(rangeMatch[1], 10) : 0;
            end = rangeMatch[2] ? parseInt(rangeMatch[2], 10) : total - 1;
          }

          if (start >= total || start > end || total === 0) {
            const rangeErrHeaders = new Headers(cached.headers);
            rangeErrHeaders.set('Content-Range', `bytes */${total}`);
            rangeErrHeaders.set('X-Media-Cache', 'HIT');
            return new Response(null, { status: 416, headers: rangeErrHeaders });
          }

          const actualEnd = Math.min(end, total - 1);
          const rangeLen = actualEnd - start + 1;
          const rangeHeaders = new Headers(cached.headers);
          rangeHeaders.set('Content-Range', `bytes ${start}-${actualEnd}/${total}`);
          rangeHeaders.set('Content-Length', String(rangeLen));
          rangeHeaders.set('X-Media-Cache', 'HIT');
          const sliced = ab.slice(start, actualEnd + 1);
          return new Response(new Uint8Array(sliced), { status: 206, headers: rangeHeaders });
        }

        const res = new Response(cached.body, cached);
        res.headers.set('X-Media-Cache', 'HIT');
        return res;
        }
      }
    } catch {
      // Fall through to standard retrieval on cache check failure
    }
  }

  let media: any;
  let metadataLookupFailed = false;
  try {
    media = await fetchMediaMetadataFromPostgres(params.id, platform?.env, { forceFresh: true, authoritative: true });
  } catch {
    metadataLookupFailed = true;
    media = null;
  }
  if (metadataLookupFailed) {
    return new Response(request.method === 'HEAD' ? null : JSON.stringify({ error: 'Serviço de mídia temporariamente indisponível' }), {
      status: 503,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
        'CDN-Cache-Control': 'no-store',
        'Cloudflare-CDN-Cache-Control': 'no-store',
        'Pragma': 'no-cache',
        'Expires': '0'
      }
    });
  }
  if (!media || media.storage_ready !== true || media.status !== 'ACTIVE') {
    if (media && media.status !== 'ACTIVE') {
      invalidateMediaMetadataCache(params.id);
      if (cache || platform?.context?.cache) {
        const purgeTask = purgeMediaVariants(params.id, {
          cache,
          ctx,
          origin: url.origin,
          requirePurgeDispatch: true
        }).catch(() => {});
        if (waitUntil) {
          waitUntil(purgeTask);
        }
      }
    }
    return new Response(request.method === 'HEAD' ? null : JSON.stringify({ error: 'Mídia não encontrada' }), {
      status: 404,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
        'CDN-Cache-Control': 'no-store',
        'Cloudflare-CDN-Cache-Control': 'no-store',
        'Pragma': 'no-cache',
        'Expires': '0'
      }
    });
  }

  if (await isMediaRevoked(params.id, platform?.env?.COVER_THUMBNAILS, { checkTombstone: true, allowActivePrivate: hasAuth })) {
    return new Response(request.method === 'HEAD' ? null : JSON.stringify({ error: 'Acesso não autorizado' }), {
      status: 404,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
        'CDN-Cache-Control': 'no-store',
        'Cloudflare-CDN-Cache-Control': 'no-store',
        'Pragma': 'no-cache',
        'Expires': '0'
      }
    });
  }

  // Authoritative Media Access Classification
  const accessClassification = classifyMediaAccess(media);
  let isPublic = accessClassification.isPublic;

  if (!isPublic) {
    const authCheck = await isAuthorizedForMedia(media, accessClassification, cookies, request, platform?.env);
    if (!authCheck.allowed) {
      // NOTE: Leitura não autorizada NÃO é revogação administrativa; não grava tombstone nem altera manifesto KV.
      // Porém, purga qualquer cache público residual da borda para garantir fail-closed contra entradas antigas.
      if (cache || platform?.context?.cache) {
        const purgePromise = purgeMediaVariants(params.id, {
          cache,
          ctx,
          origin: url.origin,
          currentUrl: request.url,
          requirePurgeDispatch: true
        }).catch(() => {});
        if (waitUntil) {
          waitUntil(purgePromise);
        }
      }
      return new Response(request.method === 'HEAD' ? null : JSON.stringify({
        error: authCheck.isAdultRestricted ? 'Conteúdo restrito a maiores de 18 anos' : 'Acesso não autorizado',
        age_restricted: authCheck.isAdultRestricted
      }), {
        status: authCheck.isAdultRestricted ? 403 : 404,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'private, no-cache, no-store, must-revalidate, max-age=0',
          'CDN-Cache-Control': 'no-store',
          'Cloudflare-CDN-Cache-Control': 'no-store',
          'Pragma': 'no-cache',
          'Expires': '0',
          'Vary': 'Cookie, Authorization'
        }
      });
    }

    if (authCheck.isAdultAllowed && !authCheck.isStaff && !authCheck.isOwner && !authCheck.isAuthenticatedAllowed) {
      // Proceed to serve the media, but ensure headers are strictly private
    } else if (media.access_class !== 'PUBLIC' && !authCheck.isAdultRestricted) {
      // Authorized access to non-public media: redirect to dedicated private endpoint
      // to strictly prevent edge CDN caching under the /media/* zone rule.
      return new Response(null, {
        status: 307,
        headers: {
          'Location': `/api/media/${params.id}${url.search}`,
          'Cache-Control': 'private, no-cache, no-store, must-revalidate, max-age=0',
          'CDN-Cache-Control': 'no-store',
          'Cloudflare-CDN-Cache-Control': 'no-store',
          'Pragma': 'no-cache',
          'Expires': '0',
          'Vary': 'Cookie, Authorization'
        }
      });
    }
  }

  const isPrivateDelivery = !isPublic || accessClassification.category === 'RESTRICTED';
  const headers: Record<string, string> = {
    'Content-Type': media.mime || 'image/jpeg',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'public, max-age=31536000, s-maxage=31536000, immutable',
    'CDN-Cache-Control': 'public, max-age=31536000',
    'Cloudflare-CDN-Cache-Control': 'public, max-age=31536000',
    'Cache-Tag': `media-${params.id},media-public`,
    'X-Cache-Tag': `media-${params.id},media-public`,
    'ETag': `"${media.sha256}"`,
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Access-Control-Allow-Origin': '*',
    'Accept-Ranges': 'bytes',
    'X-Media-Cache': 'MISS'
  };

  if (isPrivateDelivery) {
    headers['Cache-Control'] = 'private, no-cache, no-store, must-revalidate, max-age=0';
    headers['Pragma'] = 'no-cache';
    headers['Expires'] = '0';
    headers['CDN-Cache-Control'] = 'no-store';
    headers['Cloudflare-CDN-Cache-Control'] = 'no-store';
    headers['Vary'] = 'Cookie, Authorization';
    delete headers['Cache-Tag'];
    delete headers['X-Cache-Tag'];
  }

  // Cover thumbnails are derived public media. When verified active and public via authoritative DB,
  // prewarmed KV thumbnails eliminate cold Telegram round-trips and CPU resize operations.
  // Never serve KV thumbnails for private, restricted, or unverified media.
  if (coverVariant && !isPosterRequest && !requestedWidth && isPublic && platform?.env?.COVER_THUMBNAILS) {
    const prewarmed = await readCoverThumbnail(
      platform.env.COVER_THUMBNAILS,
      params.id,
      request.headers.get('if-none-match'),
      coverVariant
    );
    if (prewarmed) {
      const etag = prewarmed.headers.get('ETag');
      const ifMatch = request.headers.get('if-match');
      if (ifMatch && ifMatch !== '*' && etag) {
        const matchEtags = ifMatch.split(',').map((s: string) => s.trim());
        if (!matchEtags.includes(etag.trim()) || etag.startsWith('W/')) {
          return new Response(null, { status: 412, headers: prewarmed.headers });
        }
      }

      if (request.method === 'HEAD') {
        return new Response(null, { status: prewarmed.status, headers: prewarmed.headers });
      }

      const rangeHeader = request.headers.get('range');
      const ifRange = request.headers.get('if-range');
      let evaluateRange = Boolean(rangeHeader && request.method === 'GET' && prewarmed.status === 200);
      if (evaluateRange && ifRange) {
        if (!etag || ifRange.trim().startsWith('W/') || ifRange.trim() !== etag.trim()) {
          evaluateRange = false;
        }
      }

      // Parse single byte range. Multi-range or invalid syntax is ignored per RFC 9110 §14.1.1 & §14.2
      const rangeMatch = evaluateRange && rangeHeader ? rangeHeader.trim().match(/^bytes=(\d*)-(\d*)$/) : null;
      const isRangeValid = Boolean(rangeMatch && (rangeMatch[1] !== '' || rangeMatch[2] !== ''));

      if (isRangeValid && rangeMatch) {
        const ab = await prewarmed.arrayBuffer();
        const total = ab.byteLength;
        let start: number;
        let end: number;
        if (rangeMatch[1] === '' && rangeMatch[2] !== '') {
          const suffixLen = parseInt(rangeMatch[2], 10);
          if (suffixLen === 0 || total === 0) {
            const rangeErrHeaders = new Headers(prewarmed.headers);
            rangeErrHeaders.set('Content-Range', `bytes */${total}`);
            return new Response(null, { status: 416, headers: rangeErrHeaders });
          }
          start = Math.max(0, total - suffixLen);
          end = total - 1;
        } else {
          start = rangeMatch[1] ? parseInt(rangeMatch[1], 10) : 0;
          end = rangeMatch[2] ? parseInt(rangeMatch[2], 10) : total - 1;
        }

        if (start >= total || start > end || total === 0) {
          const rangeErrHeaders = new Headers(prewarmed.headers);
          rangeErrHeaders.set('Content-Range', `bytes */${total}`);
          return new Response(null, { status: 416, headers: rangeErrHeaders });
        }

        const actualEnd = Math.min(end, total - 1);
        const rangeLen = actualEnd - start + 1;
        const rangeHeaders = new Headers(prewarmed.headers);
        rangeHeaders.set('Content-Range', `bytes ${start}-${actualEnd}/${total}`);
        rangeHeaders.set('Content-Length', String(rangeLen));
        const sliced = ab.slice(start, actualEnd + 1);
        return new Response(new Uint8Array(sliced), { status: 206, headers: rangeHeaders });
      }

      // Populate edge cache so subsequent requests hit Worker edge cache with 0 KV reads and 0 YSQL queries
      if (cache && prewarmed.status === 200 && !internalCoverWarm) {
        const cacheResponse = prewarmed.clone();
        const cachePutTask = async () => {
          if (await isMediaRevoked(params.id, platform?.env?.COVER_THUMBNAILS, { checkTombstone: true })) {
            return;
          }
          await cache.put(cacheKey, cacheResponse);
          if (await isMediaRevoked(params.id, platform?.env?.COVER_THUMBNAILS, { checkTombstone: true })) {
            await cache.delete(cacheKey);
          }
        };
        if (waitUntil) {
          waitUntil(cachePutTask());
        } else {
          await cachePutTask();
        }
      }
      return prewarmed;
    }
  }

  if (media.bytes && Number(media.bytes) > 0) {
    headers['Content-Length'] = String(media.bytes);
  }

  if (matchesETag(request.headers.get('if-none-match'), headers.ETag)) {
    return new Response(null, { status: 304, headers });
  }

  const ifMatch = request.headers.get('if-match');
  if (ifMatch && ifMatch !== '*' && headers.ETag) {
    const matchEtags = ifMatch.split(',').map((s: string) => s.trim());
    if (!matchEtags.includes(headers.ETag.trim()) || headers.ETag.startsWith('W/')) {
      return new Response(null, { status: 412, headers });
    }
  }

  if (request.method === 'HEAD') {
    return new Response(null, { status: 200, headers });
  }

  let body: BodyInit;
  let downloadBotRef: string | undefined;
  if (media.provider === 'local_lab') {
    const localDir = platform?.env?.NOX_LOCAL_MEDIA_DIR || process.env.NOX_LOCAL_MEDIA_DIR;
    const providerKey = String(media.provider_key || '');
    if (!localDir || !/^[0-9a-f-]{36}$/i.test(providerKey)) {
      return new Response(JSON.stringify({ error: 'Mídia local indisponível' }), {
        status: 404,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0'
        }
      });
    }
    const localPath = path.join(path.resolve(String(localDir)), path.basename(providerKey));
    const localBytes = await fsp.readFile(localPath).catch(() => null);
    if (!localBytes) {
      return new Response(JSON.stringify({ error: 'Mídia local não encontrada' }), {
        status: 404,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0'
        }
      });
    }
    body = new Uint8Array(localBytes);
  } else if (media.provider === 'supabase') {
    return new Response(JSON.stringify({ error: 'Mídia legada descontinuada' }), {
      status: 502,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0'
      }
    });
  } else {
    // Determine exact bot with strict Bot Affinity
    let botRef = media.bot_reference;
    let shardId = media.storage_shard_id;

    // 1. If storage_shard_id is present and botRef is missing or default 'primary', lookup shard definition
    if (shardId && (!botRef || botRef === 'primary')) {
      if (storageShardBotCache.has(shardId)) {
        botRef = storageShardBotCache.get(shardId)!;
      } else {
        const shardRes = await executePostgresSql(
          'SELECT bot_reference FROM storage_shards WHERE id = $1 LIMIT 1;',
          [shardId],
          platform?.env
        ).catch(() => ({ rows: [] as any[] }));
        if (shardRes.rows[0]?.bot_reference) {
          botRef = shardRes.rows[0].bot_reference;
          storageShardBotCache.set(shardId, botRef);
        }
      }
    }

    // 2. If botRef is still primary or null, deduce from file_id channel signature
    const deduced = deduceMangaShardFromFileId(media.provider_key);
    if (!botRef || botRef === 'primary') {
      if (deduced) {
        botRef = deduced.botRef;
        shardId = shardId || deduced.shardId;
      }
    }

    botRef = normalizeBotReference(botRef);
    const candidateBots = buildCandidateBotRefs(botRef, media.bot_reference, deduced?.botRef);
    let lastDownloadErr: unknown = null;
    let downloaded: ReadableStream<Uint8Array> | Uint8Array | null = null;
    let resolvedBotRef = botRef;

    for (const candidateRef of candidateBots) {
      let client: ReturnType<typeof resolveBotDownloadClient>;
      try {
        client = resolveBotDownloadClient(candidateRef);
      } catch (credErr) {
        lastDownloadErr = credErr;
        if (candidateRef === 'PRODUCTION_STORAGE') break;
        continue;
      }

      try {
        const resBody = await downloadTelegramMedia(client, media.provider_key);
        if (!resBody) {
          throw new Error('empty_media_stream');
        }
        downloaded = resBody;
        resolvedBotRef = candidateRef;
        break;
      } catch (err) {
        lastDownloadErr = err;
        const status = err instanceof TelegramStorageError ? err.status : undefined;
        // Retry alternate bots on bot-mismatch (400/404) or when primary differs from stored/deduced shard.
        if (candidateRef === 'PRODUCTION_STORAGE') break;
        if (status !== undefined && status !== 400 && status !== 404 && status < 500 && status !== 429) {
          break;
        }
      }
    }

    if (!downloaded) {
      console.error('[MEDIA_DOWNLOAD_FAILED]', {
        id: params.id,
        botRef,
        shardId,
        stage: lastDownloadErr instanceof TelegramStorageError ? lastDownloadErr.stage : 'unknown',
        status: lastDownloadErr instanceof TelegramStorageError ? lastDownloadErr.status : undefined
      });
      return new Response(JSON.stringify({ error: 'Página temporariamente indisponível' }), {
        status: 502,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0'
        }
      });
    }

    body = toResponseBodyInit(downloaded);
    downloadBotRef = resolvedBotRef;
    if (resolvedBotRef !== botRef && resolvedBotRef !== 'PRODUCTION_STORAGE' && resolvedBotRef !== 'MANGA_STORAGE_01_LEGACY') {
      // Self-heal DB mapping asynchronously/safely within request lifecycle
      try {
        await executePostgresSql(
          'UPDATE media SET bot_reference = $1 WHERE id = $2;',
          [resolvedBotRef, media.id],
          platform?.env
        );
      } catch (e: any) {
        console.warn('[MEDIA_HEAL_WARN]', e?.message);
      }
    }
  }

  if (isPosterRequest || requestedWidth > 0) {
    const mime = String(media.mime || '').toLowerCase();
    const targetWidth =
      requestedWidth ||
      (coverVariant === 'hero' ? 650 : coverVariant === 'thumb' ? 325 : isPosterRequest ? 325 : 0);
    let handledVariant = false;

    if (mime.startsWith('image/')) {
      const sharp = await getOptionalSharp();
      if (sharp) {
        const rawBytes = body instanceof Uint8Array ? body : await toUint8Array(body);
        try {
          if (isPosterRequest) {
            let pipeline = sharp(rawBytes, { page: 0 }).rotate();
            if (targetWidth > 0) {
              pipeline = pipeline.resize({ width: targetWidth, withoutEnlargement: true, fit: 'inside' });
            }
            const encoded = await pipeline.webp({ quality: 72, effort: 4 }).toBuffer();
            if (encoded.length > 0) {
              body = new Uint8Array(encoded);
              headers['Content-Type'] = 'image/webp';
              headers['Content-Length'] = String(encoded.length);
              headers['ETag'] = `"${media.sha256}-w${targetWidth || 'orig'}-poster"`;
              headers['X-Thumbnail-Strategy'] = 'webp-poster';
              handledVariant = true;
            }
          } else if (targetWidth > 0) {
            const isAnimatedFormat = mime === 'image/gif' || mime === 'image/webp';
            const pipeline = isAnimatedFormat
              ? sharp(rawBytes, { animated: true }).resize({ width: targetWidth, withoutEnlargement: true, fit: 'inside' })
              : sharp(rawBytes).rotate().resize({ width: targetWidth, withoutEnlargement: true, fit: 'inside' });
            const encoded = await pipeline.webp({ quality: 75, effort: 2 }).toBuffer();
            if (encoded.length > 0 && encoded.length < rawBytes.byteLength) {
              body = new Uint8Array(encoded);
              headers['Content-Type'] = 'image/webp';
              headers['Content-Length'] = String(encoded.length);
              headers['ETag'] = `"${media.sha256}-w${targetWidth}"`;
              headers['X-Thumbnail-Strategy'] = isAnimatedFormat ? 'webp-anim' : 'webp';
              handledVariant = true;
            }
          }
        } catch (variantErr) {
          console.warn('[MEDIA_VARIANT_FALLBACK_ORIGINAL]', {
            id: params.id,
            reason: (variantErr as Error)?.message
          });
        }
        if (!handledVariant) {
          body = new Uint8Array(rawBytes);
          headers['Content-Length'] = String(rawBytes.byteLength);
          headers['X-Thumbnail-Strategy'] = 'fallback-original';
          handledVariant = true;
        }
      }
    }

    if (!handledVariant) {
      if (media.bytes && Number(media.bytes) > 0) {
        headers['Content-Length'] = String(media.bytes);
      } else if (body instanceof Uint8Array) {
        headers['Content-Length'] = String(body.byteLength);
      } else if (body instanceof ArrayBuffer) {
        headers['Content-Length'] = String(body.byteLength);
      } else if (body instanceof Blob) {
        headers['Content-Length'] = String(body.size);
      }
    }
  } else if (coverVariant) {
    const bytes = Number(media.bytes) || 0;
    const mime = String(media.mime || '').toLowerCase();
    const pixels = Math.max(0, Number(media.width) || 0) * Math.max(0, Number(media.height) || 0);
    const canResize = mime === 'image/jpeg' || mime === 'image/png';
    const isChapterPage = media.purpose === 'chapter_page';
    const targetMaxW = coverVariant === 'hero' ? 720 : 480;
    const targetMaxH = coverVariant === 'hero' ? 1020 : 680;
    const isAlreadyWithinBounds =
      Number(media.width) > 0 &&
      Number(media.height) > 0 &&
      Number(media.width) <= targetMaxW &&
      Number(media.height) <= targetMaxH;
    const streamOriginal =
      !canResize ||
      isChapterPage ||
      isAlreadyWithinBounds ||
      ((coverVariant === 'thumb' || coverVariant === 'hero') &&
        !internalCoverWarm &&
        bytes > 0 &&
        bytes <= 1_000_000 &&
        pixels > 2_000_000);
    if (streamOriginal) {
      headers['X-Thumbnail-Strategy'] = 'stream-original';
      if (bytes > 0) headers['Content-Length'] = String(bytes);
    } else {
      try {
        const rawBytes = await toUint8Array(body);
        const thumb = await generateThumbnail(rawBytes, media.mime,
          coverVariant === 'hero' ? { maxWidth: 720, maxHeight: 1020 } : undefined);
        body = new Uint8Array(thumb.data);
        headers['Content-Type'] = thumb.mime;
        headers['Content-Length'] = String(thumb.data.length);
        if (thumb.resized) {
          headers['ETag'] = `"${media.sha256}-thumb-v3"`;
          headers['X-Thumbnail-Strategy'] = 'resized';
        } else {
          headers['X-Thumbnail-Strategy'] = 'stream-original';
        }
      } catch (thumbErr) {
        // The first Telegram stream is one-shot. Reopen it once so a stalled
        // decoder/read degrades to a valid original instead of a broken image.
        console.warn('[THUMBNAIL_FALLBACK_TO_ORIGINAL]', {
          id: params.id,
          reason: (thumbErr as Error)?.message
        });
        try {
          const retryClient = resolveBotDownloadClient(downloadBotRef || media.bot_reference || 'PRODUCTION_STORAGE');
          body = toResponseBodyInit(await downloadTelegramMedia(retryClient, media.provider_key));
          headers['X-Thumbnail-Strategy'] = 'fallback-original';
          if (bytes > 0) headers['Content-Length'] = String(bytes);
        } catch {
          return new Response(JSON.stringify({ error: 'Capa temporariamente indisponível' }), {
            status: 502,
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0'
            }
          });
        }
      }
    }
  } else {
    if (media.bytes && Number(media.bytes) > 0) {
      headers['Content-Length'] = String(media.bytes);
    } else if (body instanceof Uint8Array) {
      headers['Content-Length'] = String(body.byteLength);
    } else if (body instanceof ArrayBuffer) {
      headers['Content-Length'] = String(body.byteLength);
    } else if (body instanceof Blob) {
      headers['Content-Length'] = String(body.size);
    }
  }

  // 1. Authoritative post-download re-verification BEFORE Range evaluation, internal cover warm, and edge cache.put:
  // Checks KV tombstone and in-memory revocation sets first, then re-verifies authoritative
  // Yugabyte metadata to ensure that if public.media.status was changed to DELETED or if access_class
  // was changed to PRIVATE/RESTRICTED while download was in-flight but remote PoP KV is lagging/outdated,
  // the media is NEVER returned with public headers (neither 200 nor 206) and NEVER cached at edge.
  let isRevoked = await isMediaRevoked(params.id, platform?.env?.COVER_THUMBNAILS, { checkTombstone: true, allowActivePrivate: hasAuth });
  let authDeniedInfo: { status: number; message: string; isAdultRestricted: boolean } | null = null;

  if (!isRevoked && media.provider !== 'local_lab') {
    try {
      const freshMeta: any = await fetchMediaMetadataFromPostgres(params.id, platform?.env, { forceFresh: true, authoritative: true });
      if (!freshMeta || freshMeta.storage_ready !== true || freshMeta.status !== 'ACTIVE') {
        isRevoked = true;
        invalidateMediaMetadataCache(params.id);
      } else {
        const freshClassification = classifyMediaAccess(freshMeta);
        const wasPublic = isPublic;
        isPublic = isPublic && freshClassification.isPublic;
        const isFreshPrivateDelivery = !isPublic || freshClassification.category === 'RESTRICTED';

        if (isFreshPrivateDelivery) {
          const authCheck = await isAuthorizedForMedia(freshMeta, freshClassification, cookies, request, platform?.env);
          if (!authCheck.allowed) {
            isRevoked = true;
            authDeniedInfo = {
              status: authCheck.isAdultRestricted ? 403 : 404,
              message: authCheck.isAdultRestricted ? 'Conteúdo restrito a maiores de 18 anos' : 'Acesso não autorizado',
              isAdultRestricted: authCheck.isAdultRestricted
            };
            invalidateMediaMetadataCache(params.id);
          } else {
            // Authorized delivery of newly privatized or restricted media:
            // CRITICAL: Recompute headers so private content NEVER inherits public/immutable cache headers.
            headers['Cache-Control'] = 'private, no-cache, no-store, must-revalidate, max-age=0';
            headers['Pragma'] = 'no-cache';
            headers['Expires'] = '0';
            headers['CDN-Cache-Control'] = 'no-store';
            headers['Cloudflare-CDN-Cache-Control'] = 'no-store';
            headers['Vary'] = 'Cookie, Authorization';
            delete headers['Cache-Tag'];
            delete headers['X-Cache-Tag'];

            // Purge edge cache to invalidate any prior public variant that might have been cached
            if (wasPublic && (cache || platform?.context?.cache)) {
              const purgeTask = purgeMediaVariants(params.id, {
                cache,
                ctx,
                origin: url.origin,
                currentUrl: request.url,
                requirePurgeDispatch: true
              }).catch(() => {});
              if (waitUntil) {
                waitUntil(purgeTask);
              }
            }
          }
        }
      }
    } catch {
      // Fail closed for caching: if database status cannot be re-verified after download,
      // fail closed by treating as revoked to strictly prevent committing stale media to cache
      isRevoked = true;
    }
  }

  if (isRevoked) {
    if (cache || platform?.context?.cache) {
      const purgeTask = purgeMediaVariants(params.id, {
        cache,
        ctx,
        origin: url.origin,
        requirePurgeDispatch: true
      }).catch(() => {});
      if (waitUntil) {
        waitUntil(purgeTask);
      }
    }
    const statusCode = authDeniedInfo ? authDeniedInfo.status : 404;
    const errorMessage = authDeniedInfo ? authDeniedInfo.message : 'Acesso não autorizado';
    const isAdult = Boolean(authDeniedInfo?.isAdultRestricted);
    return new Response(request.method === 'HEAD' ? null : JSON.stringify({
      error: errorMessage,
      ...(isAdult ? { age_restricted: true } : {})
    }), {
      status: statusCode,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
        'CDN-Cache-Control': 'no-store',
        'Cloudflare-CDN-Cache-Control': 'no-store',
        'Pragma': 'no-cache',
        'Expires': '0',
        'Vary': 'Cookie, Authorization'
      }
    });
  }

  const rangeHeader = request.headers.get('range');
  const ifRange = request.headers.get('if-range');
  const currentEtag = headers['ETag'] ? String(headers['ETag']).trim() : null;
  let evaluateRange = Boolean(rangeHeader && request.method === 'GET');
  if (evaluateRange && ifRange) {
    // RFC 9110 §13.1.5: Strong validator comparison only. Weak ETags MUST NOT match.
    if (!currentEtag || ifRange.trim().startsWith('W/') || ifRange.trim() !== currentEtag) {
      evaluateRange = false;
    }
  }

  // Parse single byte range. Multi-range or invalid syntax is ignored per RFC 9110 §14.1.1 & §14.2
  const rangeMatch = evaluateRange && rangeHeader ? rangeHeader.trim().match(/^bytes=(\d*)-(\d*)$/) : null;
  const isRangeValid = Boolean(rangeMatch && (rangeMatch[1] !== '' || rangeMatch[2] !== ''));

  if (isRangeValid && rangeMatch) {
    const bytes = body instanceof Uint8Array ? body : await toUint8Array(body);
    const total = bytes.byteLength;
    let start: number;
    let end: number;
    if (rangeMatch[1] === '' && rangeMatch[2] !== '') {
      // RFC 9110 suffix range: bytes=-N
      const suffixLen = parseInt(rangeMatch[2], 10);
      if (suffixLen === 0 || total === 0) {
        return new Response(null, {
          status: 416,
          headers: { ...headers, 'Content-Range': `bytes */${total}` }
        });
      }
      start = Math.max(0, total - suffixLen);
      end = total - 1;
    } else {
      start = rangeMatch[1] ? parseInt(rangeMatch[1], 10) : 0;
      end = rangeMatch[2] ? parseInt(rangeMatch[2], 10) : total - 1;
    }

    if (start >= total || start > end || total === 0) {
      return new Response(null, {
        status: 416,
        headers: { ...headers, 'Content-Range': `bytes */${total}` }
      });
    }

    const actualEnd = Math.min(end, total - 1);
    const sliced = bytes.subarray(start, actualEnd + 1);
    const rangeHeaders = {
      ...headers,
      'Content-Range': `bytes ${start}-${actualEnd}/${total}`,
      'Content-Length': String(sliced.byteLength)
    };
    return new Response(new Uint8Array(sliced), { status: 206, headers: rangeHeaders });
  }

  const response = new Response(body, { status: 200, headers });

  // 2. Only the authenticated publication event may create a global KV entry.
  // Interactive requests still read a hot entry, but never write one: that
  // prevents a cold edge or concurrent browser views from exhausting the KV
  // free-tier write budget. Large/full reader pages never enter this path.
  // Executed ONLY IF verified not revoked.
  const kv = platform?.env?.COVER_THUMBNAILS;
  const responseBytes = Number(headers['Content-Length'] || 0);
  if (internalCoverWarm && isPublic && kv && (!responseBytes || responseBytes <= MAX_COVER_THUMBNAIL_BYTES)) {
    const persist = readBoundedCoverResponse(response.clone())
      .then((bytes) => bytes && persistCoverThumbnail(kv, params.id, bytes, {
        contentType: headers['Content-Type'],
        etag: headers['ETag'],
        contentLength: headers['Content-Length']
      }, coverVariant ?? undefined))
      .catch(() => 'skipped');
    // The event endpoint observes a completed warm only after this single KV
    // write is done; user-facing media never waits for it.
    const persisted = await persist;
    response.headers.set('X-Cover-Warm', persisted === 'stored' ? 'stored' : 'skipped');
  }

  // 3. Only cache valid HTTP 200 public responses in Cloudflare edge cache (up to 10MB)
  const isCachableAtEdge = Boolean(media.bytes ? Number(media.bytes) <= 10_485_760 : true);
  if (cache && isPublic && isCachableAtEdge && !isRevoked) {
    try {
      const cacheResponse = response.clone();
      const putTask = async () => {
        // Pre-put guard: check if media was revoked while the response was preparing
        if (await isMediaRevoked(params.id, platform?.env?.COVER_THUMBNAILS, { checkTombstone: true })) {
          return;
        }
        await cache.put(cacheKey, cacheResponse);
        // Post-put guard: if an administrative revocation occurred concurrently during cache.put,
        // purge the entry immediately so the late-completing put cannot resurrect stale public cache
        if (await isMediaRevoked(params.id, platform?.env?.COVER_THUMBNAILS, { checkTombstone: true })) {
          await cache.delete(cacheKey);
        }
      };
      if (waitUntil) {
        waitUntil(putTask());
      } else {
        await putTask();
      }
    } catch (cacheErr) {
      console.warn('Edge cache put failed:', cacheErr);
    }
  }

  return response;
};

export const HEAD = GET;
