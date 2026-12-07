import { executePostgresSql, withPostgresTransaction } from './postgres';
import { claimHandleForSignup, UsernameError } from './username-window';
import type { Cookies } from '@sveltejs/kit';

export interface DecodedAuthToken {
  sub: string;
  aud?: string;
  email?: string;
  exp?: number;
  role?: string;
  user_metadata?: Record<string, any>;
  app_metadata?: Record<string, any>;
  session_id?: string;
  token_use?: string;
  type?: string;
}

export interface AuthSession {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  expires_at: number;
  session_id?: string;
  user: {
    id: string;
    email: string;
    aud?: string;
    role?: string;
    email_confirmed_at?: string | null;
    app_metadata?: Record<string, any>;
    user_metadata?: Record<string, any>;
  };
}

export const AUTH_COOKIE_NAME = 'nox-auth-token';
export const LEGACY_AUTH_COOKIE_NAME = 'sb-izregkwaqdygwioqzwwo-auth-token';
export function getAuthSecrets(platformEnv?: any): string[] {
  const secrets = new Set<string>();
  const add = (s?: string) => {
    if (s && typeof s === 'string' && s.trim()) secrets.add(s.trim());
  };
  add(platformEnv?.AUTH_SECRET);
  add(platformEnv?.JWT_SECRET);
  add(platformEnv?.BETTER_AUTH_SECRET);
  if (typeof process !== 'undefined' && process.env) {
    add(process.env.AUTH_SECRET);
    add(process.env.JWT_SECRET);
    add(process.env.BETTER_AUTH_SECRET);
  }
  return Array.from(secrets);
}

export function getAuthSecret(platformEnv?: any): string {
  const secrets = getAuthSecrets(platformEnv);
  if (secrets.length === 0) {
    throw new Error('AUTH_SECRET_MISSING: Nenhum segredo criptográfico de autenticação configurado no ambiente.');
  }
  return secrets[0];
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function base64UrlEncode(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(base64Url: string): string {
  let base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
  while (base64.length % 4 !== 0) {
    base64 += '=';
  }
  const binary = atob(base64);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

async function getHmacKey(secret: string): Promise<CryptoKey> {
  const enc = new TextEncoder();
  return crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

/**
 * Sign a standard HS256 JWT using Web Crypto API (works in CF Workers and Node)
 */
export async function signSessionJwt(payload: Record<string, any>, secret: string): Promise<string> {
  const header = { alg: 'HS256', typ: 'JWT' };
  const headerB64 = base64UrlEncode(JSON.stringify(header));
  const payloadB64 = base64UrlEncode(JSON.stringify(payload));
  const data = `${headerB64}.${payloadB64}`;

  const key = await getHmacKey(secret);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
  const sigBytes = new Uint8Array(sig);
  let binarySig = '';
  for (let i = 0; i < sigBytes.byteLength; i++) {
    binarySig += String.fromCharCode(sigBytes[i]);
  }
  const sigB64 = btoa(binarySig).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${data}.${sigB64}`;
}

/**
 * Verify HS256 JWT signature, algorithm, payload claims, and expiration
 */
export async function verifySessionJwt(token: string, secret: string): Promise<DecodedAuthToken | null> {
  try {
    if (!token || typeof token !== 'string' || !token.includes('.')) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;

    // 1. Strict header validation: algorithm MUST be HS256
    const headerJson = base64UrlDecode(parts[0]);
    const header = JSON.parse(headerJson);
    if (!header || typeof header !== 'object' || header.alg !== 'HS256') {
      return null;
    }

    // 2. Strict payload validation
    const payloadJson = base64UrlDecode(parts[1]);
    const payload = JSON.parse(payloadJson) as DecodedAuthToken;
    if (!payload || typeof payload !== 'object' || !payload.sub || typeof payload.sub !== 'string' || !UUID_REGEX.test(payload.sub)) {
      return null;
    }

    // Reject anonymous tokens masquerading as user sessions
    if ((payload as any).role === 'anon' || payload.aud === 'anon') {
      return null;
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
      return null;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    // Expiration is MANDATORY for session security
    if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
      return null;
    }
    // Issued at sanity: allow up to 300s clock skew into future, reject far future
    if ((payload as any).iat !== undefined && (typeof (payload as any).iat !== 'number' || (payload as any).iat > nowSec + 300)) {
      return null;
    }
    if ((payload as any).nbf !== undefined && (typeof (payload as any).nbf !== 'number' || (payload as any).nbf > nowSec + 60)) {
      return null;
    }

    // 3. Cryptographic HMAC signature check
    const data = `${parts[0]}.${parts[1]}`;
    let sigBase64 = parts[2].replace(/-/g, '+').replace(/_/g, '/');
    while (sigBase64.length % 4 !== 0) {
      sigBase64 += '=';
    }
    const binarySig = atob(sigBase64);
    const sigBytes = Uint8Array.from(binarySig, (c) => c.charCodeAt(0));

    const key = await getHmacKey(secret);
    const isValid = await crypto.subtle.verify('HMAC', key, sigBytes, new TextEncoder().encode(data));
    if (!isValid) return null;

    return payload;
  } catch {
    return null;
  }
}

async function verifyWithJwks(_token: string, _platformEnv?: any): Promise<DecodedAuthToken | null> {
  // Supabase JWKS decoupled - native Yugabyte auth uses Web Crypto HMAC
  return null;
}

/**
 * Verify JWT signature across all candidate environment secrets (HS256) and JWKS (RS256/ES256)
 */
export async function verifySessionJwtAny(token: string, platformEnv?: any): Promise<DecodedAuthToken | null> {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  try {
    const header = JSON.parse(base64UrlDecode(parts[0]));
    if (header?.alg === 'RS256' || header?.alg === 'ES256') {
      return await verifyWithJwks(token, platformEnv);
    }
  } catch {
    return null;
  }

  const secrets = getAuthSecrets(platformEnv);
  for (const secret of secrets) {
    const verified = await verifySessionJwt(token, secret);
    if (verified) return verified;
  }
  return null;
}

const EMAIL_IDENTIFIER_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const HANDLE_IDENTIFIER_RE = /^[a-z0-9_]{3,30}$/;

export type ParsedLoginIdentifier =
  | { kind: 'email'; email: string; rateSubject: string }
  | { kind: 'handle'; handle: string; rateSubject: string }
  | { kind: 'invalid'; rateSubject: string };

/**
 * Classifies a login identifier strictly as an e-mail address OR an exclusive
 * account handle (`@handle` or `handle`). Never accepts display_name.
 */
export function parseLoginIdentifier(raw: unknown): ParsedLoginIdentifier {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return { kind: 'invalid', rateSubject: '' };

  if (EMAIL_IDENTIFIER_RE.test(trimmed)) {
    const email = trimmed.toLowerCase();
    return { kind: 'email', email, rateSubject: email };
  }

  // Only allow at most one leading '@' for handle login; spaces/display names never match.
  const withoutAt = trimmed.startsWith('@') ? trimmed.slice(1) : trimmed;
  if (!withoutAt.includes('@')) {
    const normalized = withoutAt.toLowerCase();
    if (HANDLE_IDENTIFIER_RE.test(normalized)) {
      return { kind: 'handle', handle: normalized, rateSubject: `@${normalized}` };
    }
  }

  return { kind: 'invalid', rateSubject: trimmed.toLowerCase() };
}

/**
 * Resolves an existing account ID & e-mail strictly from email or members.username
 * (never display_name) for canonical rate-limit protection across identifier variants.
 */
export async function resolveCanonicalLoginTarget(
  identifier: string,
  platformEnv?: any
): Promise<{ userId: string; email: string } | null> {
  const parsed = parseLoginIdentifier(identifier);
  if (parsed.kind === 'invalid') return null;

  try {
    const sql =
      parsed.kind === 'email'
        ? `SELECT id, email FROM auth.users WHERE LOWER(email) = LOWER($1) LIMIT 1;`
        : `SELECT u.id, u.email
             FROM public.members m
             JOIN auth.users u ON u.id = m.id
            WHERE LOWER(m.username) = LOWER($1)
            LIMIT 1;`;
    const param = parsed.kind === 'email' ? parsed.email : parsed.handle;
    const res = await executePostgresSql(sql, [param], platformEnv);
    const row = res?.rows?.[0];
    if (!row?.id || !row?.email) return null;
    return { userId: String(row.id), email: String(row.email) };
  } catch {
    return null;
  }
}

/**
 * Direct authoritative YugabyteDB password authentication by email or @handle
 */
export async function authenticateWithPostgres(
  identifier: string,
  pass: string,
  platformEnv?: any
): Promise<{ success: boolean; session?: AuthSession; error?: any }> {
  const parsed = parseLoginIdentifier(identifier);
  const rawPassword = String(pass || '');

  if (parsed.kind === 'invalid' || !rawPassword) {
    return {
      success: false,
      error: { message: 'E-mail, @usuário ou senha incorretos.', status: 400 }
    };
  }

  try {
    const lookupSql =
      parsed.kind === 'email'
        ? `SELECT u.id, u.email, u.encrypted_password, u.email_confirmed_at, u.raw_user_meta_data,
                  (u.encrypted_password IS NOT NULL AND u.encrypted_password != '' AND u.encrypted_password = crypt($2, u.encrypted_password)) AS matched
           FROM auth.users u
           WHERE LOWER(u.email) = LOWER($1)
           LIMIT 1;`
        : `SELECT u.id, u.email, u.encrypted_password, u.email_confirmed_at, u.raw_user_meta_data,
                  (u.encrypted_password IS NOT NULL AND u.encrypted_password != '' AND u.encrypted_password = crypt($2, u.encrypted_password)) AS matched
           FROM public.members m
           JOIN auth.users u ON u.id = m.id
           WHERE LOWER(m.username) = LOWER($1)
           LIMIT 1;`;
    const lookupParam = parsed.kind === 'email' ? parsed.email : parsed.handle;

    const res = await executePostgresSql(
      lookupSql,
      [lookupParam, rawPassword],
      platformEnv
    );

    const userRow = res.rows[0];
    if (!userRow || !userRow.matched) {
      return {
        success: false,
        error: { message: 'E-mail, @usuário ou senha incorretos.', status: 400 }
      };
    }

    if (!userRow.email_confirmed_at) {
      return {
        success: false,
        error: {
          message: 'Verifique seu e-mail para continuar.',
          unconfirmed: true,
          status: 400
        }
      };
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const expiresIn = 60 * 60 * 24 * 30; // 30 days
    const exp = nowSec + expiresIn;
    const secret = getAuthSecret(platformEnv);

    const tokenPayload = {
      aud: 'authenticated',
      exp,
      sub: userRow.id,
      email: userRow.email,
      phone: '',
      app_metadata: { provider: 'email', providers: ['email'] },
      user_metadata: userRow.raw_user_meta_data || {},
      role: 'authenticated',
      aal: 'aal1',
      amr: [{ method: 'password', timestamp: nowSec }],
      session_id: crypto.randomUUID(),
      token_use: 'session'
    };

    const accessToken = await signSessionJwt(tokenPayload, secret);
    const refreshToken = crypto.randomUUID();

    const session: AuthSession = {
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: 'bearer',
      expires_in: expiresIn,
      expires_at: exp,
      session_id: tokenPayload.session_id,
      user: {
        id: userRow.id,
        email: userRow.email,
        aud: 'authenticated',
        role: 'authenticated',
        email_confirmed_at: userRow.email_confirmed_at,
        app_metadata: { provider: 'email', providers: ['email'] },
        user_metadata: userRow.raw_user_meta_data || {}
      }
    };

    return { success: true, session };
  } catch (err: any) {
    console.error('[POSTGRES_AUTH_ERROR]', err?.message || err);
    return {
      success: false,
      error: { message: 'Não foi possível processar o login no momento. Tente novamente em instantes.', status: 500 }
    };
  }
}

/**
 * Set the standard base64-encoded cookie recognized by @supabase/ssr and session-cache
 */
export function setAuthCookie(cookies: Cookies, session: AuthSession, isSecure: boolean): void {
  // Clear any stale chunked cookies (.0, .1, etc.) and legacy cookies before writing the fresh session
  if (typeof cookies.getAll === 'function') {
    for (const c of cookies.getAll()) {
      if (/^sb-.*-auth-token(?:\.\d+)?$/.test(c.name) || c.name === LEGACY_AUTH_COOKIE_NAME) {
        cookies.delete(c.name, { path: '/' });
      }
    }
  }
  try {
    cookies.delete(LEGACY_AUTH_COOKIE_NAME, { path: '/' });
  } catch { /* cookie may be absent */ }

  const jsonStr = JSON.stringify(session);
  const bytes = new TextEncoder().encode(jsonStr);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  const b64 = btoa(binary);
  const cookieVal = `base64-${b64}`;

  cookies.set(AUTH_COOKIE_NAME, cookieVal, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: isSecure,
    maxAge: session.expires_in
  });
}

/**
 * Clear all Supabase and Nox auth cookies
 */
export function clearAllAuthCookies(cookies: Cookies): void {
  try {
    cookies.delete(AUTH_COOKIE_NAME, { path: '/' });
    cookies.delete(LEGACY_AUTH_COOKIE_NAME, { path: '/' });
    cookies.delete('nox-auth-token', { path: '/' });
    for (let i = 0; i < 5; i++) {
      cookies.delete(`${AUTH_COOKIE_NAME}.${i}`, { path: '/' });
      cookies.delete(`${LEGACY_AUTH_COOKIE_NAME}.${i}`, { path: '/' });
      cookies.delete(`nox-auth-token.${i}`, { path: '/' });
    }
  } catch { /* cookie may be absent */ }

  if (typeof cookies.getAll === 'function') {
    for (const c of cookies.getAll()) {
      if (/^(?:sb-.*-auth-token|nox-auth-token)(?:\.\d+)?$/.test(c.name) || c.name === AUTH_COOKIE_NAME || c.name === LEGACY_AUTH_COOKIE_NAME) {
        cookies.delete(c.name, { path: '/' });
      }
    }
  }
}

/**
 * Direct authoritative YugabyteDB user registration
 */
export async function registerWithPostgres(
  email: string,
  pass: string,
  rawUsername: string,
  displayName: string,
  platformEnv?: any,
  termsConsent?: { termsVersion?: string; privacyVersion?: string }
): Promise<{ success: boolean; user?: any; error?: any }> {
  const trimmedEmail = String(email || '').trim().toLowerCase();
  const rawPassword = String(pass || '');
  const username = String(rawUsername || '').trim().toLowerCase();
  const name = String(displayName || '').trim() || username;

  if (!trimmedEmail || !rawPassword || !username) {
    return {
      success: false,
      error: { message: 'Dados incompletos para cadastro.', status: 400 }
    };
  }

  const userId = crypto.randomUUID();

  try {
    // auth.users + members + access_roles + ledger commit together, so a losing
    // concurrent signup never leaves an orphan auth user behind.
    await withPostgresTransaction(platformEnv, (client) =>
      claimHandleForSignup(client as any, {
        userId,
        handle: username,
        email: trimmedEmail,
        password: rawPassword,
        displayName: name,
        termsVersion: termsConsent?.termsVersion,
        privacyVersion: termsConsent?.privacyVersion
      })
    );

    return {
      success: true,
      user: { id: userId, email: trimmedEmail, username, display_name: name, unconfirmed: true }
    };
  } catch (err: any) {
    if (err instanceof UsernameError) {
      if (err.code === 'RESERVED') {
        return {
          success: false,
          error: { message: `O @${username} está temporariamente reservado ao dono anterior. Escolha outro.`, status: 400 }
        };
      }
      if (err.code === 'TAKEN') {
        return {
          success: false,
          error: { message: `O nome de usuário @${username} já está em uso.`, status: 400 }
        };
      }
    }
    // 23505 on the case-insensitive e-mail index means a concurrent signup won.
    if (err?.code === '23505' && /email/i.test(String(err?.constraint || err?.detail || ''))) {
      return {
        success: false,
        error: { message: 'Este e-mail já está cadastrado.', status: 400 }
      };
    }
    if (err?.code === '23505') {
      return {
        success: false,
        error: { message: `O nome de usuário @${username} já está em uso.`, status: 400 }
      };
    }
    console.error('[POSTGRES_SIGNUP_ERROR]', err?.message || err);
    return {
      success: false,
      error: { message: 'Não foi possível cadastrar no momento. Tente novamente.', status: 500 }
    };
  }
}
