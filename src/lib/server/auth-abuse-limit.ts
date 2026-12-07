import { withPostgresTransaction } from '$lib/server/postgres';
import { getAuthSecret } from '$lib/server/postgres-auth';

/**
 * Persistent abuse limits for security-sensitive account actions.
 *
 * A single shared SQL row per (scope, subject, window) is bumped atomically, so
 * Node/VPS deployments and every replica enforce the same counter instead of a
 * per-process map. Only HMAC digests are stored: no IP address or e-mail is
 * ever written to the database.
 *
 * Fixed windows: a request burst that straddles a boundary can be counted in
 * two adjacent windows, so the effective short-term rate is up to 2x the limit.
 */
export const EMAIL_CHANGE_LIMITS = Object.freeze({
  /** Per authenticated account, per window: also caps outbound e-mails. */
  account: 5,
  /** Per trusted client IP, per window. */
  origin: 20,
  windowMs: 3_600_000
});

export const AUTH_ABUSE_ENSURE_SQL = `INSERT INTO public.auth_abuse_buckets (scope, subject_hash, window_start, hits)
VALUES ($1, $2, $3, 0)
ON CONFLICT DO NOTHING`;

export const AUTH_ABUSE_BUMP_SQL = `UPDATE public.auth_abuse_buckets
SET hits = hits + 1
WHERE scope = $1 AND subject_hash = $2 AND window_start = $3
RETURNING hits`;

export const AUTH_ABUSE_GC_SQL = `DELETE FROM public.auth_abuse_buckets WHERE window_start < $1`;

export type AbuseDecision = 'allowed' | 'limited' | 'unavailable';

const RETRYABLE_CODES = new Set(['40001', '40P01']);

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function isNodeRuntime(): boolean {
  return typeof process !== 'undefined' && Boolean(process.versions?.node);
}

function normalizeIp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const ip = value.trim();
  if (!ip || ip.length > 64 || /[\s,]/.test(ip)) return null;
  return ip;
}

/**
 * Trusted client IP, from the runtime's own provenance only.
 *
 * Node: SvelteKit's getClientAddress(), which is the socket address or the
 * ADDRESS_HEADER a deployment explicitly declares for its proxy.
 * Cloudflare: cf-connecting-ip, which Cloudflare overwrites on every request.
 *
 * X-Forwarded-For is never parsed here because any client can set it. When the
 * runtime cannot prove an address, origin limiting is skipped and the account
 * bucket still applies; nothing is keyed on a header we did not verify.
 */
export function trustedClientIp(event: any): string | null {
  if (isNodeRuntime()) {
    let socket: string | null;
    try {
      socket = normalizeIp(event?.getClientAddress?.());
    } catch {
      return null;
    }
    // VPS: the only public path is Cloudflare -> cloudflared -> nginx on
    // loopback, and Cloudflare overwrites cf-connecting-ip. Without this every
    // visitor would share the 127.0.0.1 bucket.
    if (socket && LOOPBACK.has(socket)) return normalizeIp(event?.request?.headers?.get('cf-connecting-ip'));
    return socket;
  }
  return normalizeIp(event?.request?.headers?.get('cf-connecting-ip'));
}

async function subjectDigest(secret: string, scope: string, subject: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`${scope}\0${subject}`)));
  return Array.from(mac, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

type Bucket = { scope: string; hash: string; limit: number };

async function bump(windowStart: Date, buckets: Bucket[], env: any): Promise<number[]> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await withPostgresTransaction(env, async (client) => {
        // Ensure the row exists (ON CONFLICT DO NOTHING is supported by both
        // PostgreSQL and YSQL), then increment under its row lock.
        for (const bucket of buckets) {
          await client.query(AUTH_ABUSE_ENSURE_SQL, [bucket.scope, bucket.hash, windowStart]);
        }
        const hits: number[] = [];
        for (const bucket of buckets) {
          const result = await client.query(AUTH_ABUSE_BUMP_SQL, [bucket.scope, bucket.hash, windowStart]);
          const raw = result.rows?.[0]?.hits;
          const next = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
          // A bump must return exactly one positive counter; a missing or
          // malformed row is corruption, not a zero, so fail closed below.
          if (result.rows?.length !== 1 || !Number.isSafeInteger(next) || next < 1) {
            throw new Error('AUTH_ABUSE_BUMP_INVALID_COUNTER');
          }
          hits.push(next);
        }
        // Opportunistic hygiene, not a security control: old windows are dead.
        if (Math.random() < 0.01) {
          await client.query(AUTH_ABUSE_GC_SQL, [new Date(windowStart.getTime() - 7 * 24 * 60 * 60 * 1000)]);
        }
        return hits;
      });
    } catch (error: any) {
      // Snapshot-isolation engines (YSQL) can abort a concurrent ensure/update
      // pair; retry with a fresh snapshot before failing closed.
      if (attempt < 2 && RETRYABLE_CODES.has(String(error?.code))) continue;
      throw error;
    }
  }
}

export async function checkAccountActionAbuse({
  event,
  env,
  scopePrefix,
  userId,
  accountLimit = EMAIL_CHANGE_LIMITS.account,
  originLimit = EMAIL_CHANGE_LIMITS.origin,
  windowMs = EMAIL_CHANGE_LIMITS.windowMs,
  now = Date.now()
}: {
  event: any;
  env: any;
  scopePrefix: string;
  userId: string;
  accountLimit?: number;
  originLimit?: number;
  windowMs?: number;
  now?: number;
}): Promise<AbuseDecision> {
  if (!userId) return 'unavailable';
  let secret: string;
  try {
    secret = getAuthSecret(env);
  } catch {
    return 'unavailable';
  }
  const windowStart = new Date(Math.floor(now / windowMs) * windowMs);
  const ip = trustedClientIp(event);
  const specs: Array<{ scope: string; subject: string; limit: number }> = [
    { scope: `${scopePrefix}:account`, subject: userId, limit: accountLimit }
  ];
  if (ip) specs.push({ scope: `${scopePrefix}:origin`, subject: ip, limit: originLimit });

  try {
    const buckets: Bucket[] = await Promise.all(
      specs.map(async (spec) => ({
        scope: spec.scope,
        hash: await subjectDigest(secret, spec.scope, spec.subject),
        limit: spec.limit
      }))
    );
    const hits = await bump(windowStart, buckets, env);
    return buckets.some((bucket, index) => hits[index] > bucket.limit) ? 'limited' : 'allowed';
  } catch {
    return 'unavailable';
  }
}

export async function checkEmailChangeAbuse({
  event,
  env,
  userId,
  now = Date.now()
}: {
  event: any;
  env: any;
  userId: string;
  now?: number;
}): Promise<AbuseDecision> {
  return checkAccountActionAbuse({
    event,
    env,
    scopePrefix: 'email-change',
    userId,
    accountLimit: EMAIL_CHANGE_LIMITS.account,
    originLimit: EMAIL_CHANGE_LIMITS.origin,
    windowMs: EMAIL_CHANGE_LIMITS.windowMs,
    now
  });
}

/** Login/registration/recovery/2FA attempts on deployments without Cloudflare limiter bindings. */
export const AUTH_ATTEMPT_LIMITS = Object.freeze({
  /** Per trusted client IP, all accounts. */
  origin: 60,
  /** Per trusted client IP and account. */
  subject: 10,
  /** Per account across all networks: bounds distributed guessing; high enough that a lockout costs the attacker. */
  account: 100,
  windowMs: 900_000
});

export async function checkCanonicalAuthSubjectAbuse({
  event,
  env,
  mode,
  canonicalId,
  now = Date.now()
}: {
  event: any;
  env: any;
  mode: string;
  canonicalId: string;
  now?: number;
}): Promise<AbuseDecision> {
  const id = String(canonicalId || '').trim().toLowerCase();
  if (!id || id.length > 256 || !mode || mode.length > 64) return 'unavailable';
  let secret: string;
  try {
    secret = getAuthSecret(env);
  } catch {
    return 'unavailable';
  }
  const { windowMs } = AUTH_ATTEMPT_LIMITS;
  const windowStart = new Date(Math.floor(now / windowMs) * windowMs);
  const ip = trustedClientIp(event);
  // Canonical account bucket shares the budget across e-mail, handle and @handle
  // without double-counting the per-IP auth:origin bucket.
  const specs: Array<{ scope: string; subject: string; limit: number }> = [
    { scope: `auth:${mode}:canonical-account`, subject: id, limit: AUTH_ATTEMPT_LIMITS.account }
  ];
  if (ip) {
    specs.push({ scope: `auth:${mode}:canonical-subject`, subject: `${ip}\0${id}`, limit: AUTH_ATTEMPT_LIMITS.subject });
  }
  try {
    const buckets: Bucket[] = await Promise.all(
      specs.map(async (spec) => ({
        scope: spec.scope,
        hash: await subjectDigest(secret, spec.scope, spec.subject),
        limit: spec.limit
      }))
    );
    const hits = await bump(windowStart, buckets, env);
    return buckets.some((bucket, index) => hits[index] > bucket.limit) ? 'limited' : 'allowed';
  } catch {
    return 'unavailable';
  }
}

export async function checkAuthAttemptAbuse({
  event,
  env,
  mode,
  subject,
  now = Date.now()
}: {
  event: any;
  env: any;
  mode: string;
  subject: string;
  now?: number;
}): Promise<AbuseDecision> {
  const id = String(subject || '').trim().toLowerCase();
  if (id.length > 1024 || !mode || mode.length > 64) return 'unavailable';
  let secret: string;
  try {
    secret = getAuthSecret(env);
  } catch {
    return 'unavailable';
  }
  const { windowMs } = AUTH_ATTEMPT_LIMITS;
  const windowStart = new Date(Math.floor(now / windowMs) * windowMs);
  const ip = trustedClientIp(event);
  const specs: Array<{ scope: string; subject: string; limit: number }> = [];
  if (id) specs.push({ scope: `auth:${mode}:account`, subject: id, limit: AUTH_ATTEMPT_LIMITS.account });
  if (ip) specs.push({ scope: 'auth:origin', subject: ip, limit: AUTH_ATTEMPT_LIMITS.origin });
  if (ip && id) specs.push({ scope: `auth:${mode}:subject`, subject: `${ip}\0${id}`, limit: AUTH_ATTEMPT_LIMITS.subject });
  // Nothing provable to key on: the edge rate-limit rule is the remaining brake.
  if (!specs.length) return 'allowed';
  try {
    const buckets: Bucket[] = await Promise.all(
      specs.map(async (spec) => ({ scope: spec.scope, hash: await subjectDigest(secret, spec.scope, spec.subject), limit: spec.limit }))
    );
    const hits = await bump(windowStart, buckets, env);
    return buckets.some((bucket, index) => hits[index] > bucket.limit) ? 'limited' : 'allowed';
  } catch {
    return 'unavailable';
  }
}
