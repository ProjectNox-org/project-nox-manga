import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { executeYugabyteSql } from './yugabyte';
import { getAuthSecret, signSessionJwt, verifySessionJwt } from './yugabyte-auth';

const key = (env?: any) => createHash('sha256').update(`nox-totp-v1:${getAuthSecret(env)}`).digest();
export function encryptSecret(secret: string, env?: any): string {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key(env), iv);
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return `${iv.toString('base64')}.${cipher.getAuthTag().toString('base64')}.${ciphertext.toString('base64')}`;
}
export function decryptSecret(value: string, env?: any): string {
  const [iv, tag, ciphertext] = value.split('.');
  if (!iv || !tag || !ciphertext) throw new Error('Invalid encrypted secret');
  const decipher = createDecipheriv('aes-256-gcm', key(env), Buffer.from(iv, 'base64'));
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
  return executeYugabyteSql(`INSERT INTO public.member_sessions (id,user_id,expires_at,user_agent,ip) VALUES ($1,$2,to_timestamp($3),$4,$5) ON CONFLICT (id) DO NOTHING`, [sessionId, userId, typeof expiresAt === 'number' ? expiresAt : expiresAt.getTime() / 1000, userAgent, ip], env);
}
export async function listActiveSessions(userId: string, env?: any) {
  return (await executeYugabyteSql(`SELECT id,created_at,last_seen_at,expires_at,user_agent,ip FROM public.member_sessions WHERE user_id=$1 AND revoked_at IS NULL AND expires_at > now() ORDER BY last_seen_at DESC`, [userId], env)).rows;
}
export async function revokeSession(userId: string, sessionId: string, env?: any) {
  return executeYugabyteSql(`UPDATE public.member_sessions SET revoked_at=now() WHERE user_id=$1 AND id=$2 AND revoked_at IS NULL`, [userId, sessionId], env);
}
export async function revokeAllSessions(userId: string, exceptSessionId?: string, env?: any) {
  return executeYugabyteSql(`UPDATE public.member_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL ${exceptSessionId ? 'AND id <> $2' : ''}`, exceptSessionId ? [userId, exceptSessionId] : [userId], env);
}
export async function isSessionActive(userId: string, sessionId: string, env?: any): Promise<boolean | null> {
  const row = (await executeYugabyteSql(`SELECT revoked_at IS NULL AND expires_at > now() AS active FROM public.member_sessions WHERE user_id=$1 AND id=$2`, [userId, sessionId], env)).rows[0];
  return row ? Boolean(row.active) : null;
}
export async function signEmailChangeToken({ userId, newEmail }: { userId: string; newEmail: string }, env?: any): Promise<string> {
  return signSessionJwt({ sub: userId, email: newEmail, type: 'email_change', exp: Math.floor(Date.now() / 1000) + 3600 }, getAuthSecret(env));
}
export async function verifyEmailChangeToken(token: string, env?: any): Promise<{ userId: string; newEmail: string } | null> {
  const payload = await verifySessionJwt(token, getAuthSecret(env));
  return payload && (payload as any).type === 'email_change' && typeof payload.email === 'string' ? { userId: payload.sub, newEmail: payload.email } : null;
}
