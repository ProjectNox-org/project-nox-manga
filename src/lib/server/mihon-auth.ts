import { executePostgresSql, withPostgresTransaction } from './postgres';
import { hashToken, invalidateMihonTokenCache, recordMihonTokenRevocation } from './mihon';

export const ALLOWED_BASE_SCOPES = [
  'catalog:read',
  'profile:read',
  'progress:sync',
  'library:sync',
  'adult:check'
] as const;

export const ALLOWED_MIHON_SCOPES = [
  ...ALLOWED_BASE_SCOPES,
  'xp:claim'
] as const;

export const ALLOWED_CLIENT_KINDS = ['mihon_extension', 'komikku_extension', 'nox_app'] as const;

const DEVICE_CODE_TTL_SEC = 600; // 10 minutes
const ACCESS_TOKEN_TTL_DAYS = 30;
const REFRESH_TOKEN_TTL_DAYS = 180;
const USER_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randomHex(byteCount: number): string {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function generateUserCode(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let raw = '';
  for (let i = 0; i < 8; i++) {
    raw += USER_CODE_ALPHABET[bytes[i] % USER_CODE_ALPHABET.length];
  }
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
}

export function normalizeUserCode(input: string): string {
  const cleaned = String(input || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (cleaned.length !== 8) return '';
  return `${cleaned.slice(0, 4)}-${cleaned.slice(4, 8)}`;
}

function base64UrlFromBuffer(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function verifyPkceS256(codeVerifier: string, codeChallenge: string): Promise<boolean> {
  if (!codeVerifier || !codeChallenge) return false;
  if (codeVerifier.length < 43 || codeVerifier.length > 128) return false;
  if (!/^[A-Za-z0-9._~-]+$/.test(codeVerifier)) return false;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier));
  const computed = base64UrlFromBuffer(digest);
  return timingSafeEqualStr(computed, codeChallenge);
}

export function sanitizeScopes(requested?: unknown, clientKind = 'mihon_extension'): string[] {
  const allowed = new Set<string>(ALLOWED_BASE_SCOPES);
  if (clientKind === 'nox_app') {
    allowed.add('xp:claim');
  }
  if (!Array.isArray(requested) || requested.length === 0) {
    return [...ALLOWED_BASE_SCOPES];
  }
  const filtered = Array.from(
    new Set(requested.map((s) => String(s || '').trim()).filter((s) => allowed.has(s)))
  );
  return filtered.length > 0 ? filtered : [...ALLOWED_BASE_SCOPES];
}

export async function createDeviceAuthRequest(
  params: {
    codeChallenge: string;
    deviceName?: string;
    clientKind?: string;
    scopes?: unknown;
    origin: string;
  },
  platformEnv?: any
) {
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(params.codeChallenge || '')) {
    throw new Error('PKCE code_challenge inválido');
  }
  const deviceName = String(params.deviceName || 'Mihon Android').trim().slice(0, 60) || 'Mihon Android';
  const clientKind = ALLOWED_CLIENT_KINDS.includes(params.clientKind as any)
    ? String(params.clientKind)
    : 'mihon_extension';
  const scopes = sanitizeScopes(params.scopes, clientKind);

  const deviceCode = `nox_dc_${randomHex(24)}`;
  const deviceCodeHash = await hashToken(deviceCode);
  const userCode = generateUserCode();
  const expiresAt = new Date(Date.now() + DEVICE_CODE_TTL_SEC * 1000).toISOString();

  await executePostgresSql(
    `INSERT INTO public.mihon_auth_codes (
       device_code_hash, user_code, code_challenge, code_challenge_method,
       device_name, client_kind, scopes, status, expires_at
     ) VALUES ($1, $2, $3, 'S256', $4, $5, $6::text[], 'PENDING', $7::timestamptz);`,
    [deviceCodeHash, userCode, params.codeChallenge, deviceName, clientKind, scopes, expiresAt],
    platformEnv
  );

  const baseOrigin = params.origin.replace(/\/+$/, '');
  return {
    device_code: deviceCode,
    user_code: userCode,
    verification_uri: `${baseOrigin}/mihon/autorizar`,
    verification_uri_complete: `${baseOrigin}/mihon/autorizar?code=${encodeURIComponent(userCode)}`,
    expires_in: DEVICE_CODE_TTL_SEC,
    interval: 3,
    scopes
  };
}

export async function getPendingDeviceAuthByUserCode(rawUserCode: string, platformEnv?: any) {
  const userCode = normalizeUserCode(rawUserCode);
  if (!userCode) return null;
  const res = await executePostgresSql(
    `SELECT id, user_code, device_name, client_kind, scopes, status, expires_at, created_at
     FROM public.mihon_auth_codes
     WHERE user_code = $1
     LIMIT 1;`,
    [userCode],
    platformEnv
  );
  const row = res.rows?.[0];
  if (!row) return null;
  const expired = new Date(row.expires_at).getTime() <= Date.now();
  return {
    ...row,
    expired
  };
}

export async function decideDeviceAuthByUserCode(
  params: {
    userCode: string;
    userId: string;
    decision: 'APPROVE' | 'DENY';
    allowXpClaim?: boolean;
  },
  platformEnv?: any
): Promise<{ ok: boolean; status: string; error?: string }> {
  const normalized = normalizeUserCode(params.userCode);
  if (!normalized) {
    return { ok: false, status: 'INVALID', error: 'Código de dispositivo inválido.' };
  }

  const nextStatus = params.decision === 'APPROVE' ? 'APPROVED' : 'DENIED';
  const allowXpClaim = Boolean(params.allowXpClaim);
  const res = await executePostgresSql<{ id: string; status: string }>(
    `UPDATE public.mihon_auth_codes
     SET status = $1,
         user_id = CASE WHEN $1 = 'APPROVED' THEN $2::uuid ELSE NULL END,
         approved_at = CASE WHEN $1 = 'APPROVED' THEN now() ELSE NULL END,
         scopes = CASE
           WHEN $1 = 'APPROVED' AND client_kind = 'nox_app' AND $4::boolean = true THEN scopes
           ELSE array_remove(scopes, 'xp:claim')
         END
     WHERE user_code = $3
       AND status = 'PENDING'
       AND expires_at > now()
     RETURNING id, status;`,
    [nextStatus, params.userId, normalized, allowXpClaim],
    platformEnv
  );

  if (!res.rows?.[0]) {
    return { ok: false, status: 'EXPIRED_OR_USED', error: 'Código expirado, inválido ou já utilizado.' };
  }
  return { ok: true, status: res.rows[0].status };
}

export async function exchangeDeviceCodeForTokens(
  params: {
    deviceCode: string;
    codeVerifier: string;
  },
  platformEnv?: any
): Promise<
  | { ok: true; access_token: string; refresh_token: string; token_type: 'Bearer'; expires_in: number; expires_at: string; scopes: string[] }
  | { ok: false; status: number; error: string; error_code: 'authorization_pending' | 'access_denied' | 'expired_token' | 'invalid_grant' }
> {
  const deviceCodeHash = await hashToken(params.deviceCode);

  const lookupRes = await executePostgresSql(
    `SELECT id, user_id, code_challenge, device_name, client_kind, scopes, status, expires_at
     FROM public.mihon_auth_codes
     WHERE device_code_hash = $1
     LIMIT 1;`,
    [deviceCodeHash],
    platformEnv
  );

  const codeRow = lookupRes.rows?.[0];
  if (!codeRow) {
    return { ok: false, status: 400, error: 'Código de dispositivo inválido.', error_code: 'invalid_grant' };
  }
  if (new Date(codeRow.expires_at).getTime() <= Date.now()) {
    return { ok: false, status: 400, error: 'Código de autorização expirado.', error_code: 'expired_token' };
  }
  if (codeRow.status === 'PENDING') {
    return { ok: false, status: 400, error: 'Aguardando autorização no navegador.', error_code: 'authorization_pending' };
  }
  if (codeRow.status === 'DENIED') {
    return { ok: false, status: 403, error: 'Autorização recusada pelo usuário.', error_code: 'access_denied' };
  }
  if (codeRow.status !== 'APPROVED' || !codeRow.user_id) {
    return { ok: false, status: 400, error: 'Código já utilizado.', error_code: 'invalid_grant' };
  }

  const pkceValid = await verifyPkceS256(params.codeVerifier, codeRow.code_challenge);
  if (!pkceValid) {
    return { ok: false, status: 400, error: 'Verificação PKCE inválida.', error_code: 'invalid_grant' };
  }

  const accessToken = `nox_mh_${randomHex(24)}`;
  const refreshToken = `nox_mhr_${randomHex(32)}`;
  const [accessHash, refreshHash] = await Promise.all([hashToken(accessToken), hashToken(refreshToken)]);

  const expiresAt = new Date(Date.now() + ACCESS_TOKEN_TTL_DAYS * 86_400_000).toISOString();
  const refreshExpiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_DAYS * 86_400_000).toISOString();
  const scopes = Array.isArray(codeRow.scopes) ? codeRow.scopes.map(String) : [...ALLOWED_MIHON_SCOPES];

  const consumed = await withPostgresTransaction(platformEnv, async (client) => {
    const upd = await client.query(
      `UPDATE public.mihon_auth_codes
       SET status = 'CONSUMED', consumed_at = now()
       WHERE id = $1 AND status = 'APPROVED' AND expires_at > now()
       RETURNING id;`,
      [codeRow.id]
    );
    if (!upd.rows?.[0]) {
      return false;
    }

    await client.query(
      `INSERT INTO public.mihon_tokens (
         user_id, token_hash, refresh_token_hash, token_type, device_name,
         client_kind, scopes, expires_at, refresh_expires_at
       ) VALUES ($1, $2, $3, 'access', $4, $5, $6::text[], $7::timestamptz, $8::timestamptz);`,
      [
        codeRow.user_id,
        accessHash,
        refreshHash,
        codeRow.device_name || 'Mihon Android',
        codeRow.client_kind || 'mihon_extension',
        scopes,
        expiresAt,
        refreshExpiresAt
      ]
    );
    return true;
  });

  if (!consumed) {
    return { ok: false, status: 400, error: 'Código já consumido.', error_code: 'invalid_grant' };
  }

  return {
    ok: true,
    access_token: accessToken,
    refresh_token: refreshToken,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL_DAYS * 86_400,
    expires_at: expiresAt,
    scopes
  };
}

export async function refreshMihonTokens(
  rawRefreshToken: string,
  platformEnv?: any
): Promise<
  | { ok: true; access_token: string; refresh_token: string; token_type: 'Bearer'; expires_in: number; expires_at: string; scopes: string[] }
  | { ok: false; status: number; error: string }
> {
  if (!rawRefreshToken || !/^nox_mhr_[a-f0-9]{32,}$/i.test(rawRefreshToken)) {
    return { ok: false, status: 401, error: 'Refresh token inválido.' };
  }

  const refreshHash = await hashToken(rawRefreshToken);
  const newAccessToken = `nox_mh_${randomHex(24)}`;
  const newRefreshToken = `nox_mhr_${randomHex(32)}`;
  const [newAccessHash, newRefreshHash] = await Promise.all([
    hashToken(newAccessToken),
    hashToken(newRefreshToken)
  ]);

  const expiresAt = new Date(Date.now() + ACCESS_TOKEN_TTL_DAYS * 86_400_000).toISOString();
  const refreshExpiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_DAYS * 86_400_000).toISOString();

  const rotated = await withPostgresTransaction(platformEnv, async (client) => {
    const cur = await client.query(
      `SELECT t.id, t.user_id, t.token_hash, t.revoked, t.refresh_expires_at, t.scopes, t.device_name, t.client_kind,
              COALESCE(ar.suspended, false) AS suspended
       FROM public.mihon_tokens t
       LEFT JOIN public.access_roles ar ON ar.user_id = t.user_id
       WHERE t.refresh_token_hash = $1
       LIMIT 1;`,
      [refreshHash]
    );

    const row = cur.rows?.[0];
    if (!row) return { ok: false as const, status: 401, error: 'Refresh token inválido ou reutilizado.' };
    if (row.revoked) return { ok: false as const, status: 401, error: 'Sessão revogada.' };
    if (row.suspended) return { ok: false as const, status: 403, error: 'Conta suspensa.' };
    if (!row.refresh_expires_at || new Date(row.refresh_expires_at).getTime() <= Date.now()) {
      return { ok: false as const, status: 401, error: 'Refresh token expirado.' };
    }

    // Rotate atomically: revoke old token row and insert successor
    const rev = await client.query(
      `UPDATE public.mihon_tokens
       SET revoked = true, revoked_at = now()
       WHERE id = $1 AND revoked = false
       RETURNING id;`,
      [row.id]
    );
    if (!rev.rows?.[0]) {
      return { ok: false as const, status: 401, error: 'Refresh token já rotacionado.' };
    }

    const scopes = Array.isArray(row.scopes) ? row.scopes.map(String) : [...ALLOWED_MIHON_SCOPES];
    await client.query(
      `INSERT INTO public.mihon_tokens (
         user_id, token_hash, refresh_token_hash, token_type, device_name,
         client_kind, scopes, expires_at, refresh_expires_at
       ) VALUES ($1, $2, $3, 'access', $4, $5, $6::text[], $7::timestamptz, $8::timestamptz);`,
      [
        row.user_id,
        newAccessHash,
        newRefreshHash,
        row.device_name || 'Mihon Android',
        row.client_kind || 'mihon_extension',
        scopes,
        expiresAt,
        refreshExpiresAt
      ]
    );

    return { ok: true as const, oldHash: row.token_hash, scopes };
  });

  if (!rotated.ok) {
    return rotated;
  }

  invalidateMihonTokenCache();
  if (rotated.oldHash && platformEnv?.COVER_THUMBNAILS) {
    await recordMihonTokenRevocation(rotated.oldHash, platformEnv.COVER_THUMBNAILS).catch(() => {});
  }

  return {
    ok: true,
    access_token: newAccessToken,
    refresh_token: newRefreshToken,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL_DAYS * 86_400,
    expires_at: expiresAt,
    scopes: rotated.scopes
  };
}

export async function revokeMihonTokenByRaw(rawToken: string, platformEnv?: any): Promise<boolean> {
  const hash = await hashToken(rawToken);
  const res = await executePostgresSql<{ token_hash: string }>(
    `UPDATE public.mihon_tokens
     SET revoked = true, revoked_at = now()
     WHERE (token_hash = $1 OR refresh_token_hash = $1) AND revoked = false
     RETURNING token_hash;`,
    [hash],
    platformEnv
  );
  if (!res.rows?.[0]) return false;
  invalidateMihonTokenCache();
  if (platformEnv?.COVER_THUMBNAILS) {
    await recordMihonTokenRevocation(res.rows[0].token_hash, platformEnv.COVER_THUMBNAILS).catch(() => {});
  }
  return true;
}
