import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { actions, load } from '../src/routes/logout-local/+page.server';

type CookieCall = { name: string; options?: { path?: string } };

function cookiesMock(
  initial: Array<{ name: string; value: string }> = [
    { name: 'nox-auth-token', value: 'secret-token' },
    { name: 'nox-auth-token.0', value: 'secret-chunk-0' },
    { name: 'sb-izregkwaqdygwioqzwwo-auth-token', value: 'legacy-token' },
    { name: 'sb-izregkwaqdygwioqzwwo-auth-token.0', value: 'legacy-chunk-0' },
    { name: 'nox-recovery-pending', value: 'recovery-token' },
    { name: 'nox-2fa-pending', value: 'two-factor-token' }
  ]
) {
  const deleted: CookieCall[] = [];
  const jar = new Map(initial.map((c) => [c.name, c.value]));
  return {
    deleted,
    jar,
    getAll: () => Array.from(jar, ([name, value]) => ({ name, value })),
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) } : undefined),
    set: (name: string, value: string) => jar.set(name, value),
    delete: (name: string, options?: { path?: string }) => {
      deleted.push({ name, options });
      jar.delete(name);
    }
  };
}

describe('local-only logout during a session DB outage', () => {
  it('deletes auth, chunked and purpose cookies on the root path', async () => {
    const cookies = cookiesMock();
    const result = await actions.default({ locals: { authState: 'AUTH_ERROR' }, cookies } as any);

    expect(result).toEqual({ localLogout: true });
    expect(cookies.deleted.every((call) => call.options?.path === '/')).toBe(true);
    for (const name of [
      'nox-auth-token',
      'nox-auth-token.0',
      'sb-izregkwaqdygwioqzwwo-auth-token',
      'sb-izregkwaqdygwioqzwwo-auth-token.0',
      'nox-recovery-pending',
      'nox-2fa-pending'
    ]) {
      expect(cookies.deleted.map((call) => call.name), name).toContain(name);
      expect(cookies.jar.has(name), name).toBe(false);
    }
  });

  it('never attempts server revocation or database access from this action', () => {
    const source = readFileSync('src/routes/logout-local/+page.server.ts', 'utf8');
    expect(source).not.toMatch(/revokeSession|revokeAllSessions|executePostgresSql|withPostgresTransaction/);
  });

  it('refuses local-only logout while the database is available', async () => {
    for (const authState of ['AUTHENTICATED', 'ANONYMOUS']) {
      const cookies = cookiesMock();
      const result = await actions.default({ locals: { authState }, cookies } as any);

      expect(result).toMatchObject({ status: 409 });
      expect(cookies.deleted).toEqual([]);
    }
  });

  it('does not expose the token in the response', async () => {
    const cookies = cookiesMock();
    const result = await actions.default({ locals: { authState: 'AUTH_ERROR' }, cookies } as any);
    expect(JSON.stringify(result)).not.toContain('secret-token');
  });
});

describe('logout-local page state', () => {
  it('only offers the emergency state when the session database is unavailable', async () => {
    await expect(
      load({ locals: { authState: 'AUTH_ERROR', user: null } } as any)
    ).resolves.toEqual({ serviceAvailable: false, isAuthenticated: false });

    await expect(
      load({ locals: { authState: 'AUTHENTICATED', user: { id: 'user-1' } } } as any)
    ).resolves.toEqual({ serviceAvailable: true, isAuthenticated: true });

    await expect(
      load({ locals: { authState: 'ANONYMOUS', user: null } } as any)
    ).resolves.toEqual({ serviceAvailable: true, isAuthenticated: false });
  });

  it('uses the real account-settings label and normal logout when service is available', () => {
    const source = readFileSync('src/routes/logout-local/+page.svelte', 'utf8');
    expect(source).toContain('Encerrar outras sessões');
    expect(source).not.toContain('Encerrar todas as sessões');
    expect(source).toContain('data.serviceAvailable');
    expect(source).toContain('action="/auth/sair"');
  });
});
