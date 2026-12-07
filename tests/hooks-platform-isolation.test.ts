import { describe, expect, it } from 'vitest';
import { handle } from '../src/hooks.server';

// adapter-cloudflare's emulate() memoizes one platform instance and hands it to
// every request (node_modules/@sveltejs/adapter-cloudflare/index.js:181-212,
// consumed at @sveltejs/kit respond.js:226). This suite runs two concurrent
// requests over that same object and checks the request-scoped read session
// never leaves its own request.
const SESSION_KEY = Symbol.for('nox.postgres.readSession');
const BASE_ENV = { HYPERDRIVE: { connectionString: 'postgresql://qa:qa@127.0.0.1:1/qa' } };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

function makeEvent(platform: any) {
  const jar = new Map<string, string>();
  return {
    url: new URL('https://nox.invalid/entrar'),
    request: new Request('https://nox.invalid/entrar', { headers: { accept: 'text/html' } }),
    platform,
    locals: {} as any,
    params: {},
    route: { id: '/entrar' },
    isDataRequest: false,
    setHeaders: () => {},
    cookies: {
      getAll: () => Array.from(jar, ([name, value]) => ({ name, value })),
      get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) } : undefined),
      set: (name: string, value: string) => jar.set(name, value),
      delete: (name: string) => jar.delete(name)
    }
  } as any;
}

const ok = () => new Response('ok', { status: 200, headers: { 'content-type': 'text/html' } });

describe('request-scoped read sessions stay inside their request', () => {
  it('gives concurrent requests distinct read sessions and never closes a live one', async () => {
    // The single platform object the adapter reuses for every request.
    const shared: any = { env: BASE_ENV, ctx: { waitUntil() {} }, context: { waitUntil() {} }, caches: {} };

    const eventA = makeEvent(shared);
    const enteredA = deferred();
    const releaseA = deferred();
    const pendingA = handle({
      event: eventA,
      resolve: async () => {
        enteredA.resolve();
        await releaseA.promise;
        return ok();
      }
    });
    await enteredA.promise;

    const sessionA = eventA.platform.env[SESSION_KEY];
    expect(sessionA, 'request A must own a read session while it runs').toBeDefined();
    expect(sessionA.isClosed()).toBe(false);

    // Request B starts while A is still inside its read session.
    const eventB = makeEvent(shared);
    const enteredB = deferred();
    const releaseB = deferred();
    const pendingB = handle({
      event: eventB,
      resolve: async () => {
        enteredB.resolve();
        await releaseB.promise;
        return ok();
      }
    });
    await enteredB.promise;

    const sessionB = eventB.platform.env[SESSION_KEY];
    expect(sessionB, 'request B must own its own read session').toBeDefined();
    expect(sessionB, 'B must not inherit the session object created by A').not.toBe(sessionA);

    // A ends first: its session is closed with its own request...
    releaseA.resolve();
    await pendingA;
    expect(sessionA.isClosed()).toBe(true);
    // ...and B, still running, must not be holding that closed session.
    expect(sessionB.isClosed(), 'a live request kept a session closed by another request').toBe(false);

    releaseB.resolve();
    await pendingB;
    expect(sessionB.isClosed()).toBe(true);

    // The adapter's shared platform object must never carry request-scoped state.
    expect(shared.env).toBe(BASE_ENV);
    expect(shared.env[SESSION_KEY]).toBeUndefined();
  });
});

describe('reserved ?/default action name', () => {
  it('answers 400 without reaching the route (B-038)', async () => {
    const event = makeEvent({ env: BASE_ENV, ctx: { waitUntil() {} }, context: { waitUntil() {} }, caches: {} });
    event.url = new URL('https://nox.invalid/entrar?/default');
    event.request = new Request('https://nox.invalid/entrar?/default', { method: 'POST', body: 'x=1' });
    let reached = false;
    const res = await handle({ event, resolve: async () => ((reached = true), ok()) });
    expect(res.status).toBe(400);
    expect(reached).toBe(false);
  });
});
