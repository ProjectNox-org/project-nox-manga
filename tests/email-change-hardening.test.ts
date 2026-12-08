import { beforeAll, describe, expect, it, vi } from 'vitest';

const applyEmailChange = vi.fn(async () => true);
const invalidateUserSession = vi.fn();

vi.mock('$lib/server/account-security', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return { ...actual, applyEmailChange };
});
vi.mock('$lib/server/session-cache', () => ({ invalidateUserSession }));
vi.mock('$lib/server/notifications', () => ({ createNotification: vi.fn(async () => ({ notificationId: 'n1', emailQueued: false })) }));

const sendBrevoEmail = vi.fn(async () => ({ success: true, status: 201 }));
const executePostgresSql = vi.fn(async (): Promise<{ rows: any[] }> => ({ rows: [] }));
const checkEmailChangeAbuse = vi.fn(async () => 'allowed');

vi.mock('$lib/server/brevo', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return { ...actual, sendBrevoEmail };
});
vi.mock('$lib/server/postgres', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return { ...actual, executePostgresSql };
});
vi.mock('$lib/server/auth-abuse-limit', () => ({ checkEmailChangeAbuse }));

let signEmailChangeToken: (state: any, env?: any) => Promise<string>;
let signSessionJwt: (payload: Record<string, any>, secret: string) => Promise<string>;
let GET: any, POST: any, actions: any;

const PAGE = '/auth/confirm-email';
const SECRET = 'email-change-hardening-test-secret-32chars';
const USER = '11111111-1111-4111-8111-111111111111';

beforeAll(async () => {
  ({ signEmailChangeToken } = await import('../src/lib/server/account-security'));
  ({ signSessionJwt } = await import('../src/lib/server/postgres-auth'));
  ({ GET, POST } = await import('../src/routes/auth/confirm-email/+server'));
  ({ actions } = await import('../src/routes/me/+page.server'));
});

function makeCookies(initial: Record<string, string> = {}) {
  const jar = new Map(Object.entries(initial));
  const writes: Array<{ op: string; name: string; options?: any }> = [];
  return {
    jar,
    writes,
    get: (name: string) => jar.get(name),
    set: (name: string, value: string, options?: any) => {
      jar.set(name, value);
      writes.push({ op: 'set', name, options });
    },
    delete: (name: string) => {
      jar.delete(name);
      writes.push({ op: 'delete', name });
    }
  };
}

async function catchRedirect(run: () => any) {
  try {
    await run();
  } catch (error: any) {
    if (error?.status >= 300 && error?.status < 400) return error as { status: number; location: string };
    throw error;
  }
  throw new Error('expected a redirect');
}

async function tokenFor(overrides: Record<string, unknown> = {}) {
  return signEmailChangeToken(
    {
      userId: USER,
      newEmail: 'novo@example.invalid',
      oldEmail: 'antigo@example.invalid',
      fingerprint: 'fp-1',
      ...overrides
    },
    { AUTH_SECRET: SECRET }
  );
}

describe('email confirmation URL and token handling', () => {
  it('moves the token out of the URL into an HttpOnly cookie and redirects to a clean path', async () => {
    const cookies = makeCookies();
    const token = await tokenFor();
    const redirect = await catchRedirect(() =>
      GET({ url: new URL(`https://nox.example${PAGE}?token=${encodeURIComponent(token)}`), cookies, platform: { env: { AUTH_SECRET: SECRET } } })
    );
    expect(redirect.status).toBe(303);
    expect(redirect.location).toBe(PAGE);
    expect(redirect.location).not.toContain('token');
    expect(cookies.jar.get('nox-email-change')).toBe(token);
    const options = cookies.writes.find((w) => w.op === 'set')!.options;
    // Lax, not Strict: the link arrives as a cross-site top-level navigation, so
    // a Strict cookie is withheld on the redirect that renders the form.
    expect(options).toMatchObject({ httpOnly: true, sameSite: 'lax', path: PAGE, secure: true });
  });

  it('keeps the cookie Secure behind a TLS-terminating proxy', async () => {
    const token = await tokenFor();
    const publicHost = makeCookies();
    await catchRedirect(() =>
      GET({ url: new URL(`http://nox.example${PAGE}?token=${encodeURIComponent(token)}`), cookies: publicHost, platform: { env: { AUTH_SECRET: SECRET } } })
    );
    expect(publicHost.writes.find((write) => write.op === 'set')!.options.secure).toBe(true);

    const local = makeCookies();
    await catchRedirect(() =>
      GET({ url: new URL(`http://localhost:5173${PAGE}?token=${encodeURIComponent(token)}`), cookies: local, platform: { env: { AUTH_SECRET: SECRET } } })
    );
    expect(local.writes.find((write) => write.op === 'set')!.options.secure).toBe(false);
  });

  it('does not set a cookie for an invalid or expired token', async () => {
    const cookies = makeCookies();
    const redirect = await catchRedirect(() =>
      GET({ url: new URL(`https://nox.example${PAGE}?token=bogus`), cookies, platform: { env: { AUTH_SECRET: SECRET } } })
    );
    expect(redirect.location).toBe(`${PAGE}?state=invalid`);
    expect(cookies.writes).toEqual([]);
  });

  it('rejects a token past its one-hour expiry without setting a cookie', async () => {
    const now = Math.floor(Date.now() / 1000);
    const expired = await signSessionJwt(
      { sub: USER, email: 'novo@example.invalid', old_email: 'antigo@example.invalid', fp: 'fp-1', type: 'email_change', iat: now - 7200, exp: now - 3600 },
      SECRET
    );
    const cookies = makeCookies();
    const redirect = await catchRedirect(() =>
      GET({ url: new URL(`https://nox.example${PAGE}?token=${encodeURIComponent(expired)}`), cookies, platform: { env: { AUTH_SECRET: SECRET } } })
    );
    expect(redirect.location).toBe(`${PAGE}?state=invalid`);
    expect(cookies.writes).toEqual([]);
  });

  it('renders the form from the cookie with private headers and a masked address', async () => {
    const cookies = makeCookies({ 'nox-email-change': await tokenFor() });
    const response = await GET({ url: new URL(`https://nox.example${PAGE}`), cookies, platform: { env: { AUTH_SECRET: SECRET } } });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    // Chromium/Firefox send `Origin: null` on a same-origin form POST when the
    // form document is served with `Referrer-Policy: no-referrer`. That trips the
    // strict origin check in hooks.server.ts (403 Origem inválida). Same-origin
    // keeps the token out of cross-origin Referers without suppressing Origin.
    expect(response.headers.get('referrer-policy')).toBe('same-origin');
    expect(response.headers.get('referrer-policy')).not.toBe('no-referrer');
    expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");
    const body = await response.text();
    expect(body).toContain('n***@example.invalid');
    expect(body).not.toContain('novo@example.invalid');
  });

  it('renders a neutral failure page without login and without secrets', async () => {
    const cookies = makeCookies();
    const response = await GET({ url: new URL(`https://nox.example${PAGE}?state=invalid`), cookies, platform: {} });
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).toContain('Link inválido');
    expect(body).not.toContain('@');
    expect(body).not.toContain('token=');
  });

  it('shows the result publicly so it survives session revocation', async () => {
    const response = await GET({
      url: new URL(`https://nox.example${PAGE}?state=done`),
      cookies: makeCookies(),
      platform: {}
    });
    const body = await response.text();
    expect(body).toContain('E-mail atualizado');
    expect(body).not.toContain('/me');
  });
});

describe('email confirmation POST', () => {
  it('consumes the cookie token, revokes cache state and lands on the public result', async () => {
    applyEmailChange.mockResolvedValueOnce(true);
    const cookies = makeCookies({ 'nox-email-change': await tokenFor() });
    const request = new Request(`https://nox.example${PAGE}`, {
      method: 'POST',
      body: new URLSearchParams()
    });
    const redirect = await catchRedirect(() =>
      POST({ request, cookies, platform: { env: { AUTH_SECRET: SECRET } } })
    );
    expect(redirect.location).toBe(`${PAGE}?state=done`);
    expect(cookies.jar.has('nox-email-change')).toBe(false);
    expect(invalidateUserSession).toHaveBeenCalledWith(USER);
  });

  it('reports a generic failure without exposing the token when the change is rejected', async () => {
    applyEmailChange.mockResolvedValueOnce(false);
    const cookies = makeCookies({ 'nox-email-change': await tokenFor() });
    const request = new Request(`https://nox.example${PAGE}`, {
      method: 'POST',
      body: new URLSearchParams()
    });
    const redirect = await catchRedirect(() =>
      POST({ request, cookies, platform: { env: { AUTH_SECRET: SECRET } } })
    );
    expect(redirect.location).toBe(`${PAGE}?state=error`);
    expect(redirect.location).not.toContain('token');
  });

  it('cannot replay a used link into a second change', async () => {
    const token = await tokenFor();
    applyEmailChange.mockResolvedValueOnce(true);
    const first = makeCookies({ 'nox-email-change': token });
    await catchRedirect(() =>
      POST({ request: new Request(`https://nox.example${PAGE}`, { method: 'POST', body: new URLSearchParams() }), cookies: first, platform: { env: { AUTH_SECRET: SECRET } } })
    );
    expect(first.jar.has('nox-email-change')).toBe(false);

    // Re-opening the same link stores the token again, but the old address no
    // longer matches, so the change cannot be applied twice.
    const replayCookies = makeCookies();
    await catchRedirect(() =>
      GET({ url: new URL(`https://nox.example${PAGE}?token=${encodeURIComponent(token)}`), cookies: replayCookies, platform: { env: { AUTH_SECRET: SECRET } } })
    );
    applyEmailChange.mockResolvedValueOnce(false);
    const redirect = await catchRedirect(() =>
      POST({ request: new Request(`https://nox.example${PAGE}`, { method: 'POST', body: new URLSearchParams() }), cookies: replayCookies, platform: { env: { AUTH_SECRET: SECRET } } })
    );
    expect(redirect.location).toBe(`${PAGE}?state=error`);
    expect(redirect.location).not.toContain('token');
    expect(replayCookies.jar.has('nox-email-change')).toBe(false);
  });
});

describe('requestEmailChange rate limiting', () => {
  const request = new Request('https://nox.example/me?/requestEmailChange', {
    method: 'POST',
    headers: { 'cf-connecting-ip': '203.0.113.7' }
  });
  const formData = async () => {
    const form = new FormData();
    form.set('newEmail', 'novo@example.invalid');
    form.set('currentPassword', 'senha-atual');
    return form;
  };
  const call = (env: any) =>
    actions.requestEmailChange({
      request: Object.assign(request.clone(), { formData }),
      locals: { user: { id: USER, email: 'antigo@example.invalid' } },
      platform: { env: { AUTH_SECRET: SECRET, ...env } },
      url: new URL('https://nox.example/me')
    });

  it('rejects with 429 once the persistent limiter is exhausted, before touching the database', async () => {
    executePostgresSql.mockClear();
    sendBrevoEmail.mockClear();
    checkEmailChangeAbuse.mockResolvedValueOnce('limited');
    const result = await call({});
    expect(result.status).toBe(429);
    expect(result.data.error).toMatch(/Muitas tentativas/);
    expect(executePostgresSql).not.toHaveBeenCalled();
    expect(sendBrevoEmail).not.toHaveBeenCalled();
  });

  it('fails closed when the limiter backend is unavailable', async () => {
    checkEmailChangeAbuse.mockResolvedValueOnce('unavailable');
    const result = await call({});
    expect(result.status).toBe(503);
    expect(sendBrevoEmail).not.toHaveBeenCalled();
  });

  it('still allows a normal request and sends exactly one message', async () => {
    checkEmailChangeAbuse.mockResolvedValueOnce('allowed');
    executePostgresSql.mockResolvedValueOnce({
      rows: [{ current_email: 'antigo@example.invalid', fingerprint: 'fp-1', exists: false, password_ok: true }]
    });
    const result = await call({});
    expect(result).toMatchObject({ success: true });
    expect(sendBrevoEmail).toHaveBeenCalledTimes(1);
  });
});
