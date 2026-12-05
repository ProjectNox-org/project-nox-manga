import { describe, expect, it, vi } from 'vitest';

// Importing hooks.server pulls the request-scoped session wrapper; stub it so the
// error handler runs without a database.
vi.mock('$lib/server/yugabyte', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/server/yugabyte')>();
  return { ...actual, withYugabyteReadSession: async (_env: any, cb: (env: any) => any) => cb(_env) };
});

import { handleError } from '../src/hooks.server';

const TOKEN = ['eyJhbGciOiJIUzI1NiJ9', 'c2VjcmV0LWp3dC12YWx1ZQ', 'sigbmF0dXJlLXZhbHVl'].join('.');
// Short enough that the old "long opaque run" regex would have let it through.
const SHORT_SECRET = 'k3y';
const SECRET = 'one-shot-secret-value-0123456789';

function logged(error: unknown, routeId?: string, path = '/me') {
  const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
  handleError({
    error,
    event: {
      url: new URL(`https://nox.invalid${path}`),
      route: routeId ? { id: routeId } : undefined
    }
  });
  const line = spy.mock.calls
    .flat()
    .map((part) => (typeof part === 'string' ? part : JSON.stringify(part)))
    .join(' ');
  spy.mockRestore();
  return line;
}

describe('handleError logging', () => {
  it('logs only the allowlisted code, status and route pattern', () => {
    const error = Object.assign(new Error('boom'), { code: '23505', status: 500 });
    const line = logged(error, '/auth/confirm-email', '/auth/confirm-email?token=x');
    expect(line).toContain('23505');
    expect(line).toContain('"status":500');
    expect(line).toContain('/auth/confirm-email');
  });

  it('never logs the URL, path or query names and values', () => {
    const line = logged(new Error('boom'), '/auth/confirm-email', `/auth/confirm-email?${SECRET}=1&token=${TOKEN}`);
    expect(line).not.toContain('https://nox.invalid');
    expect(line).not.toContain('token=');
    expect(line).not.toContain(SECRET);
    expect(line).not.toContain(TOKEN);
  });

  it('does not log a secret embedded in the concrete path', () => {
    const line = logged(new Error('boom'), '/u/[username]', `/u/${SECRET}`);
    expect(line).not.toContain(SECRET);
    expect(line).toContain('/u/[username]');
  });

  it('drops a short secret in the message that a regex would miss', () => {
    const line = logged(new Error(`bad ${SHORT_SECRET}`), '/me');
    expect(line).not.toContain(SHORT_SECRET);
    expect(line).not.toContain('bad');
  });

  it('drops the message, function names and directories; keeps only file:line:col', () => {
    const error = new Error('boom');
    error.stack = 'Error: boom\n    at verify (/app/account-security.ts:103:20)\n    at /srv/x/chunk-Ab1.js:7:9';
    const line = logged(error, '/me');
    expect(line).not.toContain('boom');
    expect(line).not.toContain('verify');
    expect(line).not.toContain('/app/');
    expect(line).not.toContain('/srv/');
    expect(line).toContain('"at":"account-security.ts:103:20 < chunk-Ab1.js:7:9"');
    expect(line).not.toContain('redacted');
  });

  it('a multi-line message cannot pose as a stack frame', () => {
    const error = new Error(`x\nat y (${SECRET}.js:1:1)`);
    error.stack = `Error: x\nat y (${SECRET}.js:1:1)\n    at f (/app/a.ts:1:2)`;
    const line = logged(error, '/me');
    expect(line).not.toContain(SECRET);
    expect(line).toContain('"at":"a.ts:1:2"');
  });

  it('drops a secret smuggled into the error code or name', () => {
    const byCode = logged({ code: SECRET }, '/me');
    expect(byCode).not.toContain(SECRET);
    expect(byCode).not.toContain('code');
    const byName = logged(Object.assign(new Error('x'), { name: SECRET }), '/me');
    expect(byName).not.toContain(SECRET);
    expect(byName).toContain('"name":"Error"');
  });

  it('drops arbitrary payload fields such as headers and objects', () => {
    const line = logged(
      { message: SECRET, stack: SECRET, headers: { authorization: `Bearer ${SECRET}` }, url: `/me?${SECRET}` },
      '/me'
    );
    expect(line).not.toContain(SECRET);
    expect(line).not.toContain('authorization');
  });

  it('keeps an unexpected throw from breaking the handler', () => {
    expect(() => logged(null, '/me')).not.toThrow();
    expect(() => logged(undefined)).not.toThrow();
    expect(() => handleError({ error: { code: 'XX000' } })).not.toThrow();
    expect(logged({ code: 'XX000' }, '/me')).toContain('XX000');
  });

  it('drops non-error statuses and malformed status values', () => {
    expect(logged(Object.assign(new Error('x'), { status: 999 }), '/me')).not.toContain('999');
    expect(logged(Object.assign(new Error('x'), { status: '403' }), '/me')).not.toContain('403');
  });

  it('cannot emit ANSI or Unicode control characters', () => {
    const error = Object.assign(new Error(`\u001b[31m${SECRET}\u0000\u202e`), { name: '\u001b[31m' });
    const line = logged(error, '/me\u001b[31m', `/me?x=\u001b[31m`);
    expect(line).not.toContain('\u001b');
    expect(line).not.toContain('\u0000');
    expect(line).not.toContain('\u202e');
    expect(line).toContain('"name":"Error"');
  });

  it('returns a generic client message without the error text or any secret', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const bySecret = handleError({ error: new Error(`boom ${SHORT_SECRET} ${TOKEN}`) });
    const byStack = handleError({ error: Object.assign(new Error('boom'), { stack: `at ${SECRET}` }) });
    spy.mockRestore();
    for (const result of [bySecret, byStack]) {
      expect(result).toEqual({ message: 'Erro interno no servidor' });
      expect(JSON.stringify(result)).not.toContain(SHORT_SECRET);
      expect(JSON.stringify(result)).not.toContain(TOKEN);
      expect(JSON.stringify(result)).not.toContain(SECRET);
      expect(JSON.stringify(result)).not.toContain('boom');
    }
  });

  it('tolerates a missing event and keeps the handler useful', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = handleError({ error: new Error('boom') });
    const line = spy.mock.calls.flat().map((part) => (typeof part === 'string' ? part : JSON.stringify(part))).join(' ');
    spy.mockRestore();
    expect(line).toContain('"name":"Error"');
    expect(line).not.toContain('boom');
    expect(result.message).toBe('Erro interno no servidor');
  });
});

describe('handleError for a missing route', () => {
  it('says "not found" and does not raise the unhandled-error alarm', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const body = handleError({
      error: Object.assign(new Error('Not found: /admin/comunidade'), { status: 404 }),
      event: { url: new URL('https://nox.invalid/admin/comunidade'), route: { id: null } },
      status: 404,
      message: 'Not Found'
    });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    expect(body).toEqual({ message: 'Página não encontrada' });
  });

  it('keeps the fixed generic text for real server failures', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const body = handleError({ error: new Error(SECRET), event: {}, status: 500, message: 'Internal Error' });
    spy.mockRestore();
    expect(body).toEqual({ message: 'Erro interno no servidor' });
  });
});

