import { executePostgresSql } from './postgres';

export async function hashToken(token: string): Promise<string> {
  const buffer = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export interface MihonUser {
  id: string;
  username: string;
  display_name?: string | null;
  age_status: 'UNKNOWN' | 'MINOR' | 'ADULT';
  blur_nsfw?: boolean;
  xp: number;
  season_xp?: number;
  lifetime_xp?: number;
  is_test: boolean;
}

export interface MihonAuthResult {
  authenticated: boolean;
  user: MihonUser | null;
  ageStatus: 'UNKNOWN' | 'MINOR' | 'ADULT';
  tokenId?: string;
  scopes?: string[];
  clientKind?: string;
  expiresAt?: string | null;
  error?: string;
}

export const MIHON_REVOKED_KV_PREFIX = 'mihon:revoked:';

/**
 * Invalidate local token cache if any isolate-level state exists.
 * Authoritative auth checks bypass in-memory caching to guarantee global revocation freshness.
 */
export function invalidateMihonTokenCache(_tokenHash?: string) {
  // Bypassed: token verification is authoritatively checked against YSQL with KV tombstone fast-path
}

export async function recordMihonTokenRevocation(tokenHash: string, kv?: any): Promise<void> {
  invalidateMihonTokenCache(tokenHash);
  if (!kv || typeof kv.put !== 'function') {
    throw new Error('KV binding COVER_THUMBNAILS missing or unavailable for token revocation');
  }
  // Write KV tombstone with 300s TTL (persists across edge PoPs)
  await kv.put(
    `${MIHON_REVOKED_KV_PREFIX}${tokenHash}`,
    JSON.stringify({ revokedAt: Date.now() }),
    { expirationTtl: 300 }
  );
}

export async function verifyMihonAuth(request: Request, platformEnv?: any): Promise<MihonAuthResult> {
  const authHeader = request.headers.get('Authorization') || '';
  const match = authHeader.match(/^Bearer\s+([A-Za-z0-9_.-]+)$/i);

  if (!match) {
    return { authenticated: false, user: null, ageStatus: 'UNKNOWN' };
  }

  const rawToken = match[1];
  const hash = await hashToken(rawToken);
  const kv = platformEnv?.COVER_THUMBNAILS;

  // 1. Edge KV tombstone fast check: if already tombstoned in KV, reject immediately
  if (kv && typeof kv.get === 'function') {
    try {
      const tombstone = await kv.get(`${MIHON_REVOKED_KV_PREFIX}${hash}`);
      if (tombstone) {
        invalidateMihonTokenCache(hash);
        return { authenticated: false, user: null, ageStatus: 'UNKNOWN', error: 'Token revogado' };
      }
    } catch {
      // Non-fatal KV read failure: proceed to authoritative database verification
    }
  }

  // 2. Authoritative ACID database verification (also checks suspended status)
  try {
    const res = await executePostgresSql(
      `SELECT t.id, t.user_id, t.expires_at, t.revoked, t.scopes, t.client_kind,
              m.id AS member_id, m.username, m.display_name, m.age_status, m.blur_nsfw,
              m.xp, m.season_xp, m.lifetime_xp, m.is_test,
              COALESCE(ar.suspended, false) AS suspended
       FROM public.mihon_tokens t
       JOIN public.members m ON m.id = t.user_id
       LEFT JOIN public.access_roles ar ON ar.user_id = m.id
       WHERE t.token_hash = $1
         AND t.revoked = false
         AND (t.expires_at IS NULL OR t.expires_at > now())
       LIMIT 1;`,
      [hash],
      platformEnv
    );

    const row = res.rows[0];
    if (!row) {
      return { authenticated: false, user: null, ageStatus: 'UNKNOWN', error: 'Token inválido ou expirado' };
    }
    if (row.suspended === true) {
      return { authenticated: false, user: null, ageStatus: 'UNKNOWN', error: 'Conta suspensa' };
    }

    const ageStatus = row.age_status === 'ADULT' || row.age_status === 'MINOR' ? row.age_status : 'UNKNOWN';
    const member: MihonUser = {
      id: row.member_id || row.user_id,
      username: row.username,
      display_name: row.display_name ?? null,
      age_status: ageStatus,
      blur_nsfw: typeof row.blur_nsfw === 'boolean' ? row.blur_nsfw : undefined,
      xp: Number(row.xp || 0),
      season_xp: row.season_xp !== undefined ? Number(row.season_xp || 0) : undefined,
      lifetime_xp: row.lifetime_xp !== undefined ? Number(row.lifetime_xp || 0) : undefined,
      is_test: Boolean(row.is_test)
    };

    const scopes = Array.isArray(row.scopes)
      ? row.scopes.map(String)
      : ['catalog:read', 'profile:read', 'progress:sync', 'adult:check'];

    return {
      authenticated: true,
      user: member,
      ageStatus: member.age_status,
      tokenId: row.id,
      scopes,
      clientKind: row.client_kind || 'mihon_extension',
      expiresAt: row.expires_at || null
    };
  } catch {
    return { authenticated: false, user: null, ageStatus: 'UNKNOWN', error: 'Erro ao verificar token' };
  }
}

export async function generateMihonToken(
  userId: string,
  deviceName = 'Mihon App',
  platformEnv?: any,
  options: {
    scopes?: string[];
    clientKind?: string;
    accessDays?: number;
  } = {}
): Promise<{ token: string; expiresAt: string }> {
  const randomBytes = new Uint8Array(24);
  crypto.getRandomValues(randomBytes);
  const randomHex = Array.from(randomBytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  const token = `nox_mh_${randomHex}`;
  const hash = await hashToken(token);

  const days = options.accessDays ?? 180;
  const expiresDate = new Date();
  expiresDate.setDate(expiresDate.getDate() + days);
  const expiresAt = expiresDate.toISOString();

  const scopes = options.scopes ?? ['catalog:read', 'profile:read', 'progress:sync', 'adult:check'];
  const clientKind = options.clientKind ?? 'mihon_extension';

  await executePostgresSql(
    `INSERT INTO public.mihon_tokens (user_id, token_hash, token_type, device_name, scopes, client_kind, expires_at)
     VALUES ($1, $2, 'access', $3, $4::text[], $5, $6::timestamptz);`,
    [userId, hash, deviceName, scopes, clientKind, expiresAt],
    platformEnv
  );

  return { token, expiresAt };
}

/**
 * RFC 9110 compliant weak comparison function for If-None-Match headers.
 * Compares incoming If-None-Match header (which may contain weak prefix W/, quotes, or multiple tags)
 * against the target representation entity tag.
 */
export function matchesETag(ifNoneMatch: string | null | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const trimmed = ifNoneMatch.trim();
  if (!trimmed) return false;
  if (trimmed === '*') return true;
  const cleanEtag = etag.replace(/^W\//, '');
  const tags = trimmed.split(',').map((t) => t.trim().replace(/^W\//, ''));
  return tags.includes(cleanEtag);
}
