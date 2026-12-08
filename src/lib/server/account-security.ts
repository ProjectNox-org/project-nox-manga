import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { executePostgresSql, withPostgresTransaction } from './postgres';
import { getAuthSecret, signSessionJwt, verifySessionJwt } from './postgres-auth';
import { enqueueAccountEmailNotice } from './account-email-outbox';
import { formatRecipientGreetingName } from './recipient-identity';

const key = (env?: any) => createHash('sha256').update(`nox-totp-v1:${getAuthSecret(env)}`).digest();
export function encryptSecret(secret: string, env?: any): string {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key(env), iv);
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return `${iv.toString('base64')}.${cipher.getAuthTag().toString('base64')}.${ciphertext.toString('base64')}`;
}
export function decryptSecret(value: string, env?: any): string {
  const [iv, tag, ciphertext] = value.split('.');
  if (!iv || !tag || !ciphertext) throw new Error('Invalid encrypted secret');
  const decipher = createDecipheriv('aes-256-gcm', key(env), Buffer.from(iv, 'base64'), { authTagLength: 16 });
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64')), decipher.final()]).toString('utf8');
}
const normalize = (code: string) => code.toUpperCase().replace(/[\s-]/g, '');
export function generateRecoveryCodes(n = 10): string[] {
  return Array.from({ length: n }, () => `${randomBytes(2).toString('hex').toUpperCase()}-${randomBytes(2).toString('hex').toUpperCase()}`);
}
export function hashRecoveryCode(userId: string, code: string): string {
  return createHash('sha256').update(`${userId}:${normalize(code)}`).digest('hex');
}
export async function createSessionRow(userId: string, sessionId: string, expiresAt: number | Date, userAgent: string | null, ip: string | null, env?: any) {
  const res = await executePostgresSql(
    `INSERT INTO public.member_sessions (id,user_id,expires_at,user_agent,ip) VALUES ($1,$2,to_timestamp($3),$4,$5) ON CONFLICT (id) DO NOTHING RETURNING id`,
    [sessionId, userId, typeof expiresAt === 'number' ? expiresAt : expiresAt.getTime() / 1000, userAgent, ip],
    env
  );
  // Never issue an authenticated cookie when the row was not actually written.
  if (!res.rows?.[0]) throw new Error('SESSION_PERSIST_FAILED');
  return res;
}
export async function renewSessionExpiry(userId: string, sessionId: string, expiresAtSec: number, env?: any) {
  // Atomic predicate: a concurrent revocation must win and block renewal.
  const res = await executePostgresSql(
    `UPDATE public.member_sessions SET expires_at = to_timestamp($3), last_seen_at = now()
     WHERE user_id = $1 AND id = $2 AND revoked_at IS NULL AND expires_at > now()
     RETURNING id`,
    [userId, sessionId, expiresAtSec],
    env
  );
  return Boolean(res.rows?.[0]);
}
// Canonical recovery fingerprint shared by token issuance, link confirmation and
// the password reset predicate. Accounts without a bcrypt hash fall back to the
// account's updated_at rendered as an ISO-8601 UTC instant, so a Date object in
// Node and a timestamptz in SQL compare identically.
export const RECOVERY_FP_SQL = `COALESCE(NULLIF(right(encrypted_password, 10), ''), to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'initial')`;
export function recoveryFingerprint(row: { encrypted_password?: string | null; updated_at?: Date | string | null }): string {
  const hash = typeof row.encrypted_password === 'string' ? row.encrypted_password : '';
  if (hash) return hash.slice(-10);
  const value = row.updated_at;
  if (!value) return 'initial';
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.getTime()) ? 'initial' : parsed.toISOString();
}
export async function listActiveSessions(userId: string, env?: any) {
  return (await executePostgresSql(`SELECT id,created_at,last_seen_at,expires_at,user_agent,ip FROM public.member_sessions WHERE user_id=$1 AND revoked_at IS NULL AND expires_at > now() ORDER BY last_seen_at DESC`, [userId], env)).rows;
}
export async function revokeSession(userId: string, sessionId: string, env?: any) {
  return executePostgresSql(`UPDATE public.member_sessions SET revoked_at=now() WHERE user_id=$1 AND id=$2 AND revoked_at IS NULL`, [userId, sessionId], env);
}
export async function revokeAllSessions(userId: string, exceptSessionId?: string, env?: any) {
  return executePostgresSql(`UPDATE public.member_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL ${exceptSessionId ? 'AND id <> $2' : ''}`, exceptSessionId ? [userId, exceptSessionId] : [userId], env);
}
export async function isSessionActive(userId: string, sessionId: string, env?: any): Promise<boolean | null> {
  const row = (await executePostgresSql(`SELECT revoked_at IS NULL AND expires_at > now() AS active FROM public.member_sessions WHERE user_id=$1 AND id=$2`, [userId, sessionId], env)).rows[0];
  return row ? Boolean(row.active) : null;
}
export async function touchSessionLastSeen(userId: string, sessionId: string, env?: any): Promise<void> {
  try {
    await executePostgresSql(
      `UPDATE public.member_sessions
       SET last_seen_at = now()
       WHERE user_id = $1 AND id = $2 AND revoked_at IS NULL AND expires_at > now()
         AND last_seen_at < now() - interval '5 minutes'`,
      [userId, sessionId],
      env
    );
  } catch {
    // Non-fatal: browsing must not fail if a throttled heartbeat update misses.
  }
}
// Account-state version bound into the email-change token: a successful email change,
// password change or any other auth.users update moves it, so old links stay dead even
// if the address later returns to a previous value (ABA replay).
export const EMAIL_CHANGE_STATE_SQL = `COALESCE(right(NULLIF(encrypted_password, ''), 10), '') || ':' || COALESCE(to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), 'initial')`;
// Single atomic consumption: the WHERE clause is the one-time/state guard and the
// DB unique constraint on auth.users.email is the concurrency guard (never NOT EXISTS).
export const EMAIL_CHANGE_UPDATE_SQL = `UPDATE auth.users SET email = $2, updated_at = now()
  WHERE id = $1 AND email = $3 AND ${EMAIL_CHANGE_STATE_SQL} = $4
  RETURNING id`;
export async function applyEmailChange({ userId, newEmail, oldEmail, fingerprint }: { userId: string; newEmail: string; oldEmail: string; fingerprint: string }, env?: any): Promise<boolean> {
  try {
    return await withPostgresTransaction(env, async (client) => {
      const res = await client.query(EMAIL_CHANGE_UPDATE_SQL, [userId, newEmail, oldEmail, fingerprint]);
      if (res.rowCount !== 1) return false;
      // Email is an authentication factor: retire every existing session in the same commit.
      await client.query(`UPDATE public.member_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [userId]);
      let memRes: { rows: any[] };
      try {
        await client.query('SAVEPOINT sp_email_change_member');
        memRes = await client.query(
          `SELECT NULLIF(BTRIM(display_name), '') AS display_name, NULLIF(LTRIM(BTRIM(username), '@'), '') AS username FROM public.members WHERE id = $1 LIMIT 1`,
          [userId]
        );
        await client.query('RELEASE SAVEPOINT sp_email_change_member');
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT sp_email_change_member').catch(() => {});
        memRes = { rows: [] };
      }
      const memRow = memRes?.rows?.[0];
      const recipientName = memRow
        ? formatRecipientGreetingName({ displayName: memRow.display_name, username: memRow.username })
        : undefined;
      // The security notice row commits with the swap or not at all. Fail-closed
      // is deliberate: losing the notice would leave the change silent.
      await enqueueAccountEmailNotice(client, { userId, oldEmail, newEmail, fingerprint, recipientName });
      // Clear any pending email-change banner row when the table is provisioned.
      const pendingTbl = await client.query(`SELECT to_regclass('public.member_pending_email_changes') AS tbl`).catch(() => ({ rows: [{ tbl: null }] }));
      if (pendingTbl.rows?.[0]?.tbl) {
        await client.query(`DELETE FROM public.member_pending_email_changes WHERE user_id = $1`, [userId]);
      }
      return true;
    });
  } catch (error: any) {
    // 23505 = another account took the address after the pre-check (unique index on
    // lower(email)); treat it as a plain "not applied". Everything else propagates.
    if (error?.code === '23505' && /email/i.test(String(error?.constraint || error?.detail || ''))) return false;
    throw error;
  }
}
export async function signEmailChangeToken({ userId, newEmail, oldEmail, fingerprint }: { userId: string; newEmail: string; oldEmail: string; fingerprint: string }, env?: any): Promise<string> {
  if (!oldEmail || !fingerprint) throw new Error('EMAIL_CHANGE_STATE_MISSING');
  const now = Math.floor(Date.now() / 1000);
  return signSessionJwt({ sub: userId, email: newEmail, old_email: oldEmail, fp: fingerprint, type: 'email_change', iat: now, exp: now + 3600 }, getAuthSecret(env));
}
export async function verifyEmailChangeToken(token: string, env?: any): Promise<{ userId: string; newEmail: string; oldEmail: string; fingerprint: string } | null> {
  const payload = await verifySessionJwt(token, getAuthSecret(env)) as any;
  return payload && payload.type === 'email_change' && typeof payload.email === 'string' && typeof payload.old_email === 'string' && typeof payload.fp === 'string'
    ? { userId: payload.sub, newEmail: payload.email, oldEmail: payload.old_email, fingerprint: payload.fp }
    : null;
}
