import { beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';

const TEST_SECRET = 'public-outage-test-secret-at-least-32-chars';
process.env.AUTH_SECRET = TEST_SECRET;

const mocks = vi.hoisted(() => ({
  resolveSessionData: vi.fn()
}));

vi.mock('$lib/server/session-cache', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/server/session-cache')>();
  return { ...actual, resolveSessionData: mocks.resolveSessionData };
});

vi.mock('$lib/server/yugabyte', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/server/yugabyte')>();
  return {
    ...actual,
    withYugabyteReadSession: async (_env: any, cb: (env: any) => any) => cb(_env)
  };
});

import { handle } from '../src/hooks.server';
import { signSessionJwt } from '../src/lib/server/yugabyte-auth';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const SESSION_ID = '22222222-2222-4222-8222-222222222222';

async function sessionCookie() {
  const token = await signSessionJwt(
    { sub: USER_ID, exp: Math.floor(Date.now() / 1000) + 3600, session_id: SESSION_ID, token_use: 'session' },
    TEST_SECRET
  );
  return `nox-auth-token=${token}`;
}

function makeEvent(
  path: string,
  cookie: string,
  method = 'GET',
  origin: string | null = 'https://nox.invalid'
) {
  const [name, value] = cookie.split('=');
  const jar = new Map([[name, value]]);
  const headers: Record<string, string> = { accept: 'text/html' };
  if (origin !== null) headers.origin = origin;
  return {
    url: new URL(`https://nox.invalid${path}`),
    request: new Request(`https://nox.invalid${path}`, { method, headers }),
    platform: { env: {} },
    locals: {} as any,
    cookies: {
      getAll: () => Array.from(jar, ([n, v]) => ({ name: n, value: v })),
      get: (n: string) => (jar.has(n) ? { name: n, value: jar.get(n) } : undefined),
      set: (n: string, v: string) => jar.set(n, v),
      delete: (n: string) => jar.delete(n)
    },
    _jar: jar
  } as any;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveSessionData.mockRejectedValue(new Error('SESSION_DB_UNAVAILABLE'));
});

describe('routes during a session database outage', () => {
  it.each(['/sobre', '/privacidade'])(
    'releases the prerendered static page %s anonymously without clearing the auth cookie',
    async (path) => {
      const e = makeEvent(path, await sessionCookie());
      const resolved: any[] = [];
      const resolve = vi.fn(async (event: any) => {
        resolved.push(event);
        return new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } });
      });

      const response = await handle({ event: e, resolve });

      expect(response.status, path).toBe(200);
      expect(resolve, path).toHaveBeenCalledTimes(1);
      expect(resolved[0].locals.user).toBeNull();
      expect(resolved[0].locals.authState).toBe('AUTH_ERROR');
      expect(e._jar.has('nox-auth-token'), path).toBe(true);
    }
  );

  it.each(['/sobre', '/privacidade'])('has no server load or side effects in %s', (route) => {
    const dir = `src/routes${route}`;
    expect(readFileSync(`${dir}/+page.ts`, 'utf8')).toContain('prerender = true');
    expect(existsSync(`${dir}/+page.server.ts`)).toBe(false);
  });

  it.each([
    '/',
    '/catalogo',
    '/lancamentos',
    '/ranking',
    '/ranking/hall-da-fama',
    '/obra/alguma-obra',
    '/ler/11111111-1111-4111-8111-111111111111',
    '/u/leitor',
    '/loja',
    '/scans',
    '/scans/algum-scan',
    '/adulto',
    '/downloads'
  ])('fails closed for DB-backed public page %s', async (path) => {
    const e = makeEvent(path, await sessionCookie());
    const resolve = vi.fn(async () => new Response('ok', { status: 200 }));

    const response = await handle({ event: e, resolve });

    expect(response.status, path).toBe(503);
    expect(resolve, path).not.toHaveBeenCalled();
  });

  it('keeps protected pages fail-closed with 503', async () => {
    for (const path of ['/me', '/admin', '/notificacoes', '/convite/abc', '/auth/entrar']) {
      const e = makeEvent(path, await sessionCookie());
      const resolve = vi.fn(async () => new Response('ok'));
      const response = await handle({ event: e, resolve });
      expect(response.status, path).toBe(503);
      expect(resolve, path).not.toHaveBeenCalled();
    }
  });

  it('defaults unknown dynamic pages to fail-closed', async () => {
    const e = makeEvent('/rota-dinamica-desconhecida', await sessionCookie());
    const resolve = vi.fn(async () => new Response('ok'));
    const response = await handle({ event: e, resolve });
    expect(response.status).toBe(503);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('does not allow non-GET requests on the static allowlist', async () => {
    const e = makeEvent('/sobre', await sessionCookie(), 'POST');
    const resolve = vi.fn(async () => new Response('ok'));
    const response = await handle({ event: e, resolve });
    expect(response.status).toBe(503);
    expect(resolve).not.toHaveBeenCalled();
  });

  it.each(['GET', 'POST'])('releases the local-only logout page with %s', async (method) => {
    const e = makeEvent('/logout-local', await sessionCookie(), method);
    const resolve = vi.fn(async () => new Response('ok', { status: 200 }));

    const response = await handle({ event: e, resolve });

    expect(response.status).toBe(200);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(e._jar.has('nox-auth-token')).toBe(true);
  });

  it('rejects a cross-origin local logout POST without deleting the cookie', async () => {
    const e = makeEvent('/logout-local', await sessionCookie(), 'POST', 'https://attacker.invalid');
    const resolve = vi.fn(async () => new Response('ok'));

    await expect(handle({ event: e, resolve })).rejects.toMatchObject({ status: 403 });
    expect(resolve).not.toHaveBeenCalled();
    expect(e._jar.has('nox-auth-token')).toBe(true);
  });

  it('rejects a local logout POST with no Origin header', async () => {
    const e = makeEvent('/logout-local', await sessionCookie(), 'POST', null);
    const resolve = vi.fn(async () => new Response('ok'));

    await expect(handle({ event: e, resolve })).rejects.toMatchObject({ status: 403 });
    expect(resolve).not.toHaveBeenCalled();
    expect(e._jar.has('nox-auth-token')).toBe(true);
  });

  it('advertises the local logout escape hatch in the 503 body', async () => {
    const e = makeEvent('/me', await sessionCookie());
    const resolve = vi.fn(async () => new Response('ok'));

    const response = await handle({ event: e, resolve });
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.localLogout).toBe('/logout-local');
    expect(body.message).toContain('não será revogada');
  });

  it.each([
    ['GET', '/api/health'],
    ['GET', '/api/trending'],
    ['GET', '/api/chapters/11111111-1111-4111-8111-111111111111/pages'],
    ['POST', '/api/chapters/11111111-1111-4111-8111-111111111111/view'],
    ['POST', '/api/works/11111111-1111-4111-8111-111111111111/rating'],
    ['POST', '/api/comments/upload'],
    ['POST', '/api/mihon/progress'],
    ['POST', '/api/action/some-action'],
    ['GET', '/api/catalog/tags']
  ])('fails closed for identity-sensitive endpoint %s %s', async (method, path) => {
    const e = makeEvent(path, await sessionCookie(), method);
    const resolve = vi.fn(async () => new Response('ok'));
    const response = await handle({ event: e, resolve });
    expect(response.status).toBe(503);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('never records an authenticated chapter view anonymously during the outage', async () => {
    const e = makeEvent(
      '/api/chapters/11111111-1111-4111-8111-111111111111/view',
      await sessionCookie(),
      'POST'
    );
    const resolve = vi.fn(async () => new Response('{"counted":true}', { status: 200 }));

    const response = await handle({ event: e, resolve });

    expect(response.status).toBe(503);
    expect(resolve).not.toHaveBeenCalled();
    expect(e._jar.has('nox-auth-token')).toBe(true);
  });

  it('keeps auth confirmation fail-closed because it mutates the database', async () => {
    for (const path of ['/auth/confirm?token_hash=x&type=signup', '/auth/confirm-email?token=x']) {
      const e = makeEvent(path, await sessionCookie());
      const resolve = vi.fn(async () => new Response('ok'));
      const response = await handle({ event: e, resolve });
      expect(response.status, path).toBe(503);
      expect(resolve, path).not.toHaveBeenCalled();
    }
  });
});
