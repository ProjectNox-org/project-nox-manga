import { executePostgresSql } from '$lib/server/postgres';
import { verifySessionJwtAny, AUTH_COOKIE_NAME } from '$lib/server/postgres-auth';
import { broadcastClusterInvalidation, registerClusterInvalidator } from '$lib/server/cluster-ipc';

export interface DecodedJwt {
  sub: string;
  email?: string;
  exp?: number;
  role?: string;
  user_metadata?: Record<string, any>;
  app_metadata?: Record<string, any>;
  session_id?: string;
  token_use?: string;
  type?: string;
}

export interface CachedSession {
  user: {
    id: string;
    email?: string;
    user_metadata?: Record<string, any>;
    app_metadata?: Record<string, any>;
    isPending?: boolean;
  };
  role: string | null;
  profile: any;
  userScans: any[];
  unread: number;
  cachedAt: number;
  tokenExp?: number;
  sessionId?: string;
  /** access_roles snapshot (role|suspended) the cached identity was built from. */
  roleFp?: string;
}

const SESSION_CACHE_TTL_MS = 60_000; // 60s window (invalidated immediately on mutations via invalidateUserSession)
const VERIFIED_TOKEN_TTL_MS = 300_000; // 5m verified JWT signature cache
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sessionCache = new Map<string, CachedSession>();
const activeFlights = new Map<string, Promise<CachedSession>>();
const verifiedTokens = new Map<string, { userId: string; expiresAt: number }>();

function decodeBase64Safe(str: string): string {
  let normalized = str.replace(/-/g, '+').replace(/_/g, '/');
  while (normalized.length % 4 !== 0) {
    normalized += '=';
  }
  const binary = atob(normalized);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/**
 * Reconstruct full auth cookie string even when chunked into .0, .1, etc.
 * Strictly avoids concatenating unchunked and chunked cookies together or merging different cookie roots.
 */
export function extractFullAuthCookie(cookies: Array<{ name: string; value: string }>): string | null {
  if (!Array.isArray(cookies) || cookies.length === 0) return null;
  const authCookieRegex = /^(?:sb-[a-zA-Z0-9_-]+-auth-token|nox-auth-token)(?:\.\d+)?$/;
  const authCookies = cookies.filter((c) => authCookieRegex.test(c.name) && c.value);
  if (authCookies.length === 0) return null;

  // 1. Prioritize canonical AUTH_COOKIE_NAME unchunked if valid
  const canonicalUnchunked = authCookies.find((c) => c.name === AUTH_COOKIE_NAME);
  if (canonicalUnchunked?.value) {
    const test = decodeSessionJwt(canonicalUnchunked.value);
    if (test.jwt) return canonicalUnchunked.value;
  }

  // 2. Check other unchunked cookies that decode to valid JWT
  const unchunkedList = authCookies.filter((c) => !c.name.includes('.'));
  for (const c of unchunkedList) {
    const test = decodeSessionJwt(c.value);
    if (test.jwt) return c.value;
  }

  // 3. If chunked cookies exist, group by base name and join only chunks belonging to the same root cookie
  const chunked = authCookies.filter((c) => c.name.includes('.'));
  if (chunked.length > 0) {
    const grouped = new Map<string, Array<{ name: string; value: string }>>();
    for (const c of chunked) {
      const baseName = c.name.replace(/\.\d+$/, '');
      if (!grouped.has(baseName)) grouped.set(baseName, []);
      grouped.get(baseName)!.push(c);
    }

    const baseNames = Array.from(grouped.keys()).sort((a, b) => {
      if (a === AUTH_COOKIE_NAME) return -1;
      if (b === AUTH_COOKIE_NAME) return 1;
      return 0;
    });

    for (const baseName of baseNames) {
      const list = grouped.get(baseName)!;
      list.sort((a, b) => {
        const idxA = Number(a.name.split('.').pop()) || 0;
        const idxB = Number(b.name.split('.').pop()) || 0;
        return idxA - idxB;
      });
      const joined = list.map((c) => c.value).join('');
      const test = decodeSessionJwt(joined);
      if (test.jwt) return joined;
    }
  }

  return unchunkedList[0] ? unchunkedList[0].value : null;
}

/**
 * Extract and decode JWT payload from raw cookie value safely with algorithm and claims check
 */
export function decodeSessionJwt(rawCookie: string): { jwt: DecodedJwt | null; accessToken: string } {
  try {
    if (!rawCookie || typeof rawCookie !== 'string') return { jwt: null, accessToken: '' };
    let raw = rawCookie.trim();
    if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
      raw = raw.slice(1, -1).trim();
    }
    if (raw.includes('%')) {
      try {
        raw = decodeURIComponent(raw);
      } catch {
        // Keep raw cookie value when percent-decoding fails
      }
    }
    if (raw.startsWith('base64-')) {
      raw = decodeBase64Safe(raw.slice(7));
    }
    let token = '';
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw);
      token = parsed.access_token || '';
    } else if (raw.startsWith('[')) {
      const parsed = JSON.parse(raw);
      token = parsed[0] || '';
    } else {
      token = raw;
    }
    if (!token || !token.includes('.')) return { jwt: null, accessToken: '' };
    const parts = token.split('.');
    if (parts.length !== 3) return { jwt: null, accessToken: '' };

    // Decode and validate header
    const headerJson = decodeBase64Safe(parts[0]);
    const header = JSON.parse(headerJson);
    if (!header || typeof header !== 'object' || !['HS256', 'RS256', 'ES256'].includes(header.alg)) {
      return { jwt: null, accessToken: '' };
    }

    // Decode and validate payload
    const jsonStr = decodeBase64Safe(parts[1]);
    const payload = JSON.parse(jsonStr) as DecodedJwt;

    if (!payload || typeof payload !== 'object' || !payload.sub || typeof payload.sub !== 'string') {
      return { jwt: null, accessToken: '' };
    }

    // Only tokens explicitly scoped to a session may authenticate. This keeps
    // signup/recovery/2FA/email-change tokens from being replayed as cookies.
    if (payload.type || (payload.token_use && payload.token_use !== 'session')) {
      return { jwt: null, accessToken: '' };
    }

    // Explicitly reject Supabase-issued tokens (Supabase Zero policy)
    const iss = typeof (payload as any).iss === 'string' ? (payload as any).iss.toLowerCase() : '';
    const ref = typeof (payload as any).ref === 'string' ? (payload as any).ref.toLowerCase() : '';
    if (
      iss === 'supabase' ||
      iss.includes('supabase') ||
      iss.includes('izregkwaqdygwioqzwwo') ||
      ref === 'izregkwaqdygwioqzwwo' ||
      ref.includes('supabase')
    ) {
      return { jwt: null, accessToken: '' };
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (payload.exp !== undefined && (typeof payload.exp !== 'number' || payload.exp <= nowSec)) {
      return { jwt: null, accessToken: '' };
    }

    return { jwt: payload, accessToken: token };
  } catch {
    return { jwt: null, accessToken: '' };
  }
}

/**
 * Authoritative persisted-session check. Cache hits still call this so a
 * revocation in another process takes effect on the next request.
 */
async function assertSessionActive(userId: string, sessionId: string, platformEnv?: any): Promise<string> {
  // A malformed id is an invalid credential, not a database outage: casting it
  // to uuid in SQL would raise and surface as a persistent 503.
  if (!SESSION_ID_RE.test(sessionId)) throw new Error('SESSION_INVALID');
  let res: any;
  try {
    res = await executePostgresSql(
      `SELECT revoked_at IS NULL AND expires_at > now() AS active,
              (SELECT COALESCE(ar.role, '') || '|' || COALESCE(ar.suspended, false)::text
                 FROM public.access_roles ar WHERE ar.user_id = $1 LIMIT 1) AS role_fp
       FROM public.member_sessions WHERE user_id=$1 AND id=$2::uuid LIMIT 1;`,
      [userId, sessionId],
      platformEnv
    );
  } catch (err: any) {
    console.error('[SESSION_POSTGRES_READ_ERROR]', err?.message || err);
    throw new Error('SESSION_DB_UNAVAILABLE', { cause: err });
  }
  if (!res.rows?.[0] || res.rows[0].active !== true) throw new Error('SESSION_REVOKED');
  return res.rows[0].role_fp ?? '|false';
}

/**
 * Single-flight session resolver with memory cache and resilient fallback
 */
export async function resolveSessionData(
  decodedOrDb: any,
  accessTokenOrDecoded: any,
  platformEnvOrAccessToken?: any,
  maybePlatformEnv?: any
): Promise<CachedSession> {
  const decoded: DecodedJwt = decodedOrDb && typeof decodedOrDb === 'object' && 'sub' in decodedOrDb ? decodedOrDb : accessTokenOrDecoded;
  const accessToken: string = typeof accessTokenOrDecoded === 'string' ? accessTokenOrDecoded : platformEnvOrAccessToken;
  const platformEnv: any = typeof platformEnvOrAccessToken === 'object' && platformEnvOrAccessToken && !('sub' in platformEnvOrAccessToken) ? platformEnvOrAccessToken : maybePlatformEnv;

  // Only the exact verified token may reuse a cached identity.
  const cacheKey = accessToken;
  const now = Date.now();

  const cached = sessionCache.get(cacheKey);
  if (cached && decoded.session_id && now - cached.cachedAt < SESSION_CACHE_TTL_MS) {
    // M26: the role is re-read with the revocation check, so a role change or suspension made on any
    // instance is honoured on the next request instead of after the 60 s TTL.
    const roleFp = await assertSessionActive(decoded.sub, decoded.session_id, platformEnv);
    if (roleFp === cached.roleFp) return cached;
    sessionCache.delete(cacheKey);
  }

  const existingFlight = activeFlights.get(cacheKey);
  if (existingFlight) {
    return existingFlight;
  }

  const flightPromise = (async () => {
    let identityVerified = false;
    try {
      const tokenExpMs = decoded.exp ? decoded.exp * 1000 : now + VERIFIED_TOKEN_TTL_MS;
      if (tokenExpMs <= now) {
        throw new Error('SESSION_NOT_VERIFIED');
      }
      const cachedVerification = verifiedTokens.get(accessToken);
      if (cachedVerification && cachedVerification.userId === decoded.sub && cachedVerification.expiresAt > now) {
        identityVerified = true;
      } else {
        // Fast-path: Web Crypto local HMAC verification across all configured secrets
        const verifiedByJwt = await verifySessionJwtAny(accessToken, platformEnv);
        if (verifiedByJwt && verifiedByJwt.sub === decoded.sub) {
          identityVerified = true;
        }

        // Cryptographic verification is MANDATORY: never accept an identity merely
        // because its UUID exists in the members database table.
        if (!identityVerified) {
          throw new Error('SESSION_NOT_VERIFIED');
        }

        if (verifiedTokens.size > 1000) {
          const oldest = verifiedTokens.keys().next().value;
          if (oldest) verifiedTokens.delete(oldest);
        }
        verifiedTokens.set(accessToken, {
          userId: decoded.sub,
          expiresAt: Math.min(tokenExpMs, now + VERIFIED_TOKEN_TTL_MS)
        });
      }
      const userId = decoded.sub;

      // A session token must carry an explicit purpose and a persisted session
      // id. Legacy session JWTs issued before this control have no `token_use`,
      // accepted only when a matching member_sessions row proves revocability.
      // Tokens minted for signup/recovery/2FA/email-change always carry `type`.
      if (!decoded.session_id || !SESSION_ID_RE.test(decoded.session_id)) throw new Error('SESSION_INVALID');
      if (decoded.type || (decoded.token_use && decoded.token_use !== 'session')) {
        throw new Error('SESSION_INVALID');
      }

      // Run profile, role, scans and unread queries from authoritative YugabyteDB
      let profileData: any = null;
      let roleData: any = null;
      let userScansList: any[] = [];
      let unreadCount = 0;

      try {
        const ybRes = await executePostgresSql(
          `SELECT 
             (SELECT row_to_json(m) FROM (SELECT * FROM members WHERE id = $1 LIMIT 1) m) AS profile,
             (SELECT row_to_json(r) FROM (SELECT role, suspended FROM access_roles WHERE user_id = $1 LIMIT 1) r) AS role,
             (SELECT coalesce(json_agg(row_to_json(sc)), '[]'::json) FROM (
                SELECT sm.role, sm.scan_id, s.id, s.name, s.slug, s.logo_id, s.status
                FROM scan_members sm
                JOIN scans s ON s.id = sm.scan_id
                WHERE sm.user_id = $1 AND s.status = 'ACTIVE'
             ) sc) AS scans,
              (SELECT count(*)::int FROM notifications WHERE user_id = $1 AND read_at IS NULL) AS unread_count,
              (SELECT revoked_at IS NULL AND expires_at > now() FROM public.member_sessions WHERE user_id=$1 AND id=$2::uuid) AS session_active;`,
           [userId, decoded.session_id],
          platformEnv
        );

         const row = ybRes.rows[0];
         // Missing, expired or revoked row: fail closed. No degraded identity.
         if (!row || row.session_active !== true) throw new Error('SESSION_REVOKED');
         if (row.profile !== undefined || row.unread_count !== undefined) {
            profileData = row.profile || null;
            roleData = typeof row.role === 'object' && row.role !== null ? row.role : (row.role ? { role: row.role, suspended: Boolean(row.suspended) } : null);
            userScansList = Array.isArray(row.scans) ? row.scans : [];
            unreadCount = parseInt(row.unread_count || '0', 10);
          } else {
            if (row.role) {
              roleData = typeof row.role === 'object' ? row.role : { role: row.role, suspended: Boolean(row.suspended) };
            }
            if (row.username || row.display_name) {
              profileData = row;
            }
          }
      } catch (err: any) {
        // A revoked session must never be downgraded to a warning; a database
        // outage must never authorize a protected session either.
        if (err?.message === 'SESSION_REVOKED') throw err;
        console.error('[SESSION_POSTGRES_READ_ERROR]', err?.message || err);
        throw new Error('SESSION_DB_UNAVAILABLE', { cause: err });
      }





      let effectiveRole = null;
      if (roleData && !roleData.suspended) {
        effectiveRole = roleData.role;
      }

      // Guarantee platform owner role when DB is degraded or role not explicitly set in table (UUID-based RBAC, never email)
      const isPlatformOwner = Boolean(userId && (userId === (process.env.STAFF_OWNER_USER_ID || '732fbe87-5040-41fb-9983-0aedb2af44c8')));
      if (!effectiveRole && !roleData?.suspended) {
        effectiveRole = isPlatformOwner ? 'ADMIN' : 'USER';
      }

      // Build consolidated user scans preserving official OWNER / ADMIN / MEMBER model
      const scansMap = new Map<string, any>();
      for (const m of userScansList) {
        const scanId = m.id || m.scan_id;
        if (scanId) {
          const existing = scansMap.get(scanId);
          const finalRole = existing?.role === 'OWNER' ? 'OWNER' : m.role;
          scansMap.set(scanId, {
            id: scanId,
            name: m.name,
            slug: m.slug,
            logo_id: m.logo_id,
            status: m.status,
            role: finalRole
          });
        }
      }

      // Guarantee official scan for platform owner if DB scan query was degraded
      if (scansMap.size === 0 && isPlatformOwner) {
        scansMap.set('04872e99-37ad-4d45-aed4-35759d0eae33', {
          id: '04872e99-37ad-4d45-aed4-35759d0eae33',
          name: 'Project Nox',
          slug: 'project-nox',
          logo_id: null,
          status: 'ACTIVE',
          role: 'OWNER'
        });
      }

      const consolidatedUserScans = Array.from(scansMap.values());

      const profile =
        profileData || {
          id: userId,
          display_name: decoded.user_metadata?.display_name || (decoded.email ? decoded.email.split('@')[0] : 'Leitor'),
          username: decoded.user_metadata?.username || (decoded.email ? decoded.email.split('@')[0] : 'leitor'),
          avatar_id: null,
          avatar_frame_id: null,
          role: effectiveRole || 'LEITOR'
        };

      const result: CachedSession = {
        user: {
          id: userId,
          email: decoded.email,
          user_metadata: decoded.user_metadata,
          app_metadata: decoded.app_metadata
        },
        role: effectiveRole,
        profile,
        userScans: consolidatedUserScans,
        unread: unreadCount,
        cachedAt: now,
        tokenExp: decoded.exp,
        sessionId: decoded.session_id,
        roleFp: `${roleData?.role ?? ''}|${Boolean(roleData?.suspended)}`
      };

      sessionCache.set(cacheKey, result);

      // Clean old cache entries if map exceeds 500
      if (sessionCache.size > 500) {
        const earliest = now - SESSION_CACHE_TTL_MS;
        for (const [k, v] of sessionCache.entries()) {
          if (v.cachedAt < earliest) sessionCache.delete(k);
        }
      }

      return result;
    } finally {
      activeFlights.delete(cacheKey);
    }
  })();

  activeFlights.set(cacheKey, flightPromise);
  return flightPromise;
}

/**
 * Clear session cache for a specific user (on logout, role update, etc.)
 */
function invalidateUserSessionLocal(userId: string) {
  for (const [k, session] of sessionCache.entries()) {
    if (session.user.id === userId) {
      sessionCache.delete(k);
    }
  }
  for (const [k, v] of verifiedTokens.entries()) {
    if (v.userId === userId) {
      verifiedTokens.delete(k);
    }
  }
}

export function invalidateUserSession(userId: string) {
  invalidateUserSessionLocal(userId);
  broadcastClusterInvalidation('session-user', userId);
}

/**
 * Clear session cache for a specific access token
 */
export function invalidateToken(token: string) {
  sessionCache.delete(token);
  verifiedTokens.delete(token);
  broadcastClusterInvalidation('session-token', token);
}

/**
 * Reset all session caches (primarily for unit tests and key rotation)
 */
export function clearSessionCache() {
  sessionCache.clear();
  verifiedTokens.clear();
  activeFlights.clear();
  broadcastClusterInvalidation('session-clear');
}

registerClusterInvalidator('session-user', (userId) => {
  if (userId) invalidateUserSessionLocal(userId);
});
registerClusterInvalidator('session-token', (token) => {
  if (token) {
    sessionCache.delete(token);
    verifiedTokens.delete(token);
  }
});
registerClusterInvalidator('session-clear', () => {
  sessionCache.clear();
  verifiedTokens.clear();
  activeFlights.clear();
});
