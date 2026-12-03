import { describe, expect, it, vi } from 'vitest';

process.env.AUTH_SECRET = 'origin-csrf-test-secret-at-least-32-chars';

// The hook only needs the request-scoped session wrapper to pass through; the
// origin check runs before any database-backed session or route work.
vi.mock('$lib/server/yugabyte', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/server/yugabyte')>();
  return {
    ...actual,
    withYugabyteReadSession: async (_env: any, cb: (env: any) => any) => cb(_env)
  };
});

import { handle } from '../src/hooks.server';

const ORIGIN = 'https://nox.invalid';
const PAGE = '/auth/confirm-email';

function makeEvent(method: string, origin: string | null, path = PAGE, cookies: Array<{ name: string; value: string }> = []) {
  const headers: Record<string, string> = { accept: 'text/html' };
  if (origin !== null) headers.origin = origin;
  return {
    url: new URL(`${ORIGIN}${path}`),
    request: new Request(`${ORIGIN}${path}`, { method, headers }),
    platform: { env: {} },
    locals: {} as any,
    cookies: {
      getAll: () => cookies,
      get: () => undefined,
      set: () => {},
      delete: () => {}
    }
  } as any;
}

async function rejection(run: () => Promise<unknown>) {
  try {
    await run();
  } catch (error: any) {
    return error;
  }
  throw new Error('expected the hook to reject the request');
}

describe('CSRF origin enforcement on the email-confirmation POST', () => {
  it('accepts the browser Origin for a same-origin form submission', async () => {
    const resolve = vi.fn(async () => new Response('ok', { status: 200 }));
    const response = await handle({ event: makeEvent('POST', ORIGIN), resolve });
    expect(response.status).toBe(200);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('rejects a cross-site Origin', async () => {
    const resolve = vi.fn(async () => new Response('ok', { status: 200 }));
    const error = await rejection(() => handle({ event: makeEvent('POST', 'https://evil.example'), resolve }));
    expect(error.status).toBe(403);
    expect(error.body?.message).toBe('Origem inválida');
    expect(resolve).not.toHaveBeenCalled();
  });

  it('rejects Origin: null instead of accepting it for this route', async () => {
    const resolve = vi.fn(async () => new Response('ok', { status: 200 }));
    const error = await rejection(() => handle({ event: makeEvent('POST', 'null'), resolve }));
    expect(error.status).toBe(403);
    expect(error.body?.message).toBe('Origem inválida');
    expect(resolve).not.toHaveBeenCalled();
  });

  it('rejects a mutating request that omits Origin', async () => {
    const resolve = vi.fn(async () => new Response('ok', { status: 200 }));
    const error = await rejection(() => handle({ event: makeEvent('POST', null), resolve }));
    expect(error.status).toBe(403);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('does not apply the Origin check to a safe GET', async () => {
    const resolve = vi.fn(async () => new Response('ok', { status: 200 }));
    const response = await handle({ event: makeEvent('GET', null), resolve });
    expect(response.status).toBe(200);
    expect(resolve).toHaveBeenCalledTimes(1);
  });
});

describe('CSRF origin enforcement on /api/internal', () => {
  const INTERNAL = '/api/internal/scan-autodrop';
  // Shape of a real session cookie: header.payload.signature JWT under the canonical name.
  const jwt = (p: object) => ['e30', Buffer.from(JSON.stringify(p)).toString('base64url'), 'sig'].join('.');
  const sessionCookie = [{ name: 'nox-auth-token', value: jwt({ sub: 'u1', exp: 4102444800 }) }];

  it('lets a cookie-less internal call (timer/Bearer bridge) through without Origin', async () => {
    const resolve = vi.fn(async () => new Response('ok', { status: 200 }));
    const response = await handle({ event: makeEvent('POST', null, INTERNAL), resolve });
    expect(response.status).toBe(200);
  });

  it('rejects a cross-site POST to an internal route when a browser session cookie is present', async () => {
    const resolve = vi.fn(async () => new Response('ok', { status: 200 }));
    const error = await rejection(async () =>
      handle({ event: makeEvent('POST', 'https://evil.example', INTERNAL, sessionCookie), resolve })
    );
    expect(error.status).toBe(403);
    expect(resolve).not.toHaveBeenCalled();
  });
});

describe('email-confirmation redirect hardening', () => {
  const redirectResolve = async () => new Response(null, { status: 303, headers: { location: PAGE } });

  it('serves the token-bearing redirect with no-referrer and no-store', async () => {
    const response = await handle({
      event: makeEvent('GET', null, `${PAGE}?token=one-shot.jwt.value`),
      resolve: redirectResolve
    });
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(PAGE);
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('cache-control')).toContain('no-store');
  });

  it('keeps the default referrer policy outside the confirmation redirect', async () => {
    const response = await handle({
      event: makeEvent('GET', null, '/me'),
      resolve: async () => new Response('ok', { status: 200 })
    });
    expect(response.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
  });

  it('applies the same policy when the route is requested with a trailing slash', async () => {
    const resolve = vi.fn(redirectResolve);
    const response = await handle({
      event: makeEvent('GET', null, `${PAGE}/?token=one-shot.jwt.value`),
      resolve
    });
    expect(response.status).toBe(303);
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('does not apply the no-referrer redirect rule to the rendered form page', async () => {
    const response = await handle({
      event: makeEvent('GET', null, PAGE),
      resolve: async () =>
        new Response('ok', { status: 200, headers: { 'referrer-policy': 'same-origin' } })
    });
    expect(response.headers.get('referrer-policy')).toBe('same-origin');
  });
});
