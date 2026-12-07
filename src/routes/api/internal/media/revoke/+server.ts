import { json, error, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { revokeMedia, unrevokeMedia } from '$lib/server/media-revocation';
import { invalidateMediaMetadataCache, executePostgresSql } from '$lib/server/postgres';

import { extractFullAuthCookie, decodeSessionJwt, resolveSessionData } from '$lib/server/session-cache';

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

export const POST: RequestHandler = async ({ request, url, platform, cookies }) => {
  const expectedToken = platform?.env?.NOX_STORAGE_BRIDGE_TOKEN || env.NOX_STORAGE_BRIDGE_TOKEN;
  const authHeader = request.headers.get('authorization') || '';
  let isAuthorized = false;

  // 1. Check bridge token
  if (expectedToken && authHeader.startsWith('Bearer ') && safeTokenCompare(authHeader.slice(7).trim(), expectedToken)) {
    isAuthorized = true;
  }

  // 2. Check admin session cookie if bridge token was not provided
  if (!isAuthorized) {
    const rawCookie = extractFullAuthCookie(cookies.getAll());
    const token = rawCookie || (authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '');
    if (token) {
      const { jwt, accessToken } = decodeSessionJwt(token);
      if (jwt) {
        try {
          const session = await resolveSessionData(null, jwt, accessToken, platform?.env);
          if (['STAFF_SITE', 'ADMIN', 'EDITOR'].includes(session?.role || '')) {
            isAuthorized = true;
          }
        } catch {
          // Authentication resolution failure
        }
      }
    }
  }

  if (!isAuthorized) {
    error(401, 'Não autorizado');
  }

  let body: any;
  try {
    body = await request.json();
  } catch {
    error(400, 'JSON inválido');
  }

  const rawIds: string[] = Array.isArray(body?.mediaIds)
    ? body.mediaIds
    : body?.mediaId
    ? [body.mediaId]
    : [];

  if (rawIds.length === 0) {
    error(400, 'mediaId ou mediaIds obrigatório');
  }

  // Strict validation of administrative action:
  // Legacy flow omits the action field (undefined), defaulting to revoke (or privatize if accessClass is provided).
  // Supported actions: 'revoke', 'unrevoke'.
  // Any unknown action (e.g. 'purge', 'delete', etc.) MUST be rejected immediately with HTTP 400
  // before ANY operations on YSQL or KV to prevent inadvertent status = 'DELETED' mutations.
  const normalizedAction = typeof body?.action === 'string'
    ? body.action.trim().toLowerCase()
    : undefined;

  if (body?.action !== undefined) {
    if (normalizedAction !== 'revoke' && normalizedAction !== 'unrevoke') {
      error(400, `Ação administrativa desconhecida: '${body.action}'. Ações suportadas: 'revoke', 'unrevoke'`);
    }
  }

  const cache = typeof caches !== 'undefined' && (caches as any).default ? (caches as any).default : null;
  const kv = platform?.env?.COVER_THUMBNAILS;

  const isUnrevoke = normalizedAction === 'unrevoke';
  const hasExplicitStatus = typeof body?.status === 'string' && body.status.trim().length > 0;
  const isPrivatization = !isUnrevoke && Boolean(body?.accessClass);

  // Determine target status and target access class with strict semantic separation:
  // If status is explicitly passed, honor it.
  // Otherwise, privatization/restriction preserves status = 'ACTIVE'.
  // Revocation/deletion sets status = 'DELETED'.
  const targetStatus = hasExplicitStatus
    ? body.status.trim()
    : isPrivatization
    ? 'ACTIVE'
    : 'DELETED';

  const targetAccessClass = typeof body?.accessClass === 'string' && body.accessClass.trim()
    ? body.accessClass.trim()
    : undefined;

  const processedIds: string[] = [];
  const revokedIds: string[] = [];
  const restoredIds: string[] = [];
  const pendingIds: string[] = [];
  const invalidIds: string[] = [];
  const errors: Array<{ mediaId: string; error: string }> = [];
  const results: any[] = [];

  for (const rawId of rawIds) {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      invalidIds.push(id);
      continue;
    }

    processedIds.push(id);
    invalidateMediaMetadataCache(id);

    // 1. Authoritative persistence in public.media.status BEFORE KV write and Cache purge
    if (!isUnrevoke) {
      try {
        if (targetAccessClass) {
          await executePostgresSql(
            `UPDATE public.media SET status = $1, access_class = $2 WHERE id = $3;`,
            [targetStatus, targetAccessClass, id],
            platform?.env
          );
        } else {
          await executePostgresSql(
            `UPDATE public.media SET status = $1 WHERE id = $2;`,
            [targetStatus, id],
            platform?.env
          );
        }
      } catch (dbErr: any) {
        pendingIds.push(id);
        errors.push({ mediaId: id, error: `DB_UPDATE_FAILED: ${dbErr?.message || dbErr}` });
        continue;
      }
    } else {
      try {
        if (targetAccessClass) {
          await executePostgresSql(
            `UPDATE public.media SET status = $1, access_class = $2 WHERE id = $3;`,
            ['ACTIVE', targetAccessClass, id],
            platform?.env
          );
        } else {
          await executePostgresSql(
            `UPDATE public.media SET status = 'ACTIVE' WHERE id = $1;`,
            [id],
            platform?.env
          );
        }
      } catch (dbErr: any) {
        pendingIds.push(id);
        errors.push({ mediaId: id, error: `DB_UPDATE_FAILED: ${dbErr?.message || dbErr}` });
        continue;
      }
    }

    try {
      const res = isUnrevoke
        ? await unrevokeMedia(id, {
            kv,
            cache,
            ctx: platform?.context || platform?.ctx,
            origin: url.origin,
            reason: body.reason || 'MANUAL_RESTORATION',
            accessClass: targetAccessClass,
            skipDb: true,
            platformEnv: platform?.env
          })
        : await revokeMedia(id, {
            kv,
            cache,
            ctx: platform?.context || platform?.ctx,
            origin: url.origin,
            reason: body.reason || (isPrivatization ? 'MANUAL_PRIVATIZATION' : 'MANUAL_REVOCATION'),
            accessClass: targetAccessClass,
            status: targetStatus,
            requirePurgeDispatch: true,
            skipDb: true,
            platformEnv: platform?.env
          });

      if (res.success && res.errors.length === 0) {
        if (isUnrevoke) {
          restoredIds.push(id);
        } else {
          revokedIds.push(id);
        }
      } else {
        pendingIds.push(id);
        errors.push({ mediaId: id, error: res.errors.join('; ') || (isUnrevoke ? 'PARTIAL_RESTORATION_FAILURE' : 'PARTIAL_REVOCATION_FAILURE') });
      }
      results.push(res);
    } catch (err: any) {
      pendingIds.push(id);
      errors.push({ mediaId: id, error: err?.message || (isUnrevoke ? 'RESTORATION_FAILED' : 'REVOCATION_FAILED') });
    }
  }

  const allSucceeded = errors.length === 0 && invalidIds.length === 0;

  return json({
    success: allSucceeded,
    action: isUnrevoke ? 'unrevoke' : (isPrivatization ? 'privatize' : 'revoke'),
    revokedCount: revokedIds.length,
    restoredCount: restoredIds.length,
    totalRequested: rawIds.length,
    processedIds,
    revokedIds,
    restoredIds,
    pendingIds,
    invalidIds,
    errors,
    retryRequired: errors.length > 0,
    results
  }, {
    status: allSucceeded ? 200 : 207,
    headers: {
      'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0'
    }
  });
};
