import { beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_SECRET = 'session-hardening-test-secret-at-least-32-chars';
process.env.AUTH_SECRET = TEST_SECRET;

const state = vi.hoisted(() => ({
  sessions: new Map<string, { revoked: boolean; expires: number }>(),
  failDb: false,
  failInsert: false,
  queries: [] as string[]
}));

vi.mock('$lib/server/postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/server/postgres')>();
  return {
    ...actual,
    executePostgresSql: vi.fn(async (sql: string, params: any[]) => {
      state.queries.push(sql);
      if (state.failDb) throw new Error('connection refused');

      if (sql.includes('AS session_active')) {
        const [userId, sessionId] = params;
        const row = state.sessions.get(sessionId);
        const active = Boolean(row && !row.revoked && row.expires > Math.floor(Date.now() / 1000));
        return {
          rows: [{
            profile: { id: userId, username: 'reader', display_name: 'Reader' },
            role: { role: 'USER', suspended: false },
            scans: [],
            unread_count: 0,
            session_active: active
          }]
        };
      }

      if (sql.includes('AS active') && sql.includes('public.member_sessions')) {
        const [, sessionId] = params;
        const row = state.sessions.get(sessionId);
        return {
          rows: row && !row.revoked && row.expires > Math.floor(Date.now() / 1000) ? [{ active: true }] : []
        };
      }

      if (sql.includes('INSERT INTO public.member_sessions')) {
        if (state.failInsert) return { rowCount: 0, rows: [] };
        const [sessionId] = params;
        state.sessions.set(sessionId, { revoked: false, expires: Math.floor(Date.now() / 1000) + 3600 });
        return { rowCount: 1, rows: [{ id: sessionId }] };
      }

      if (sql.includes('UPDATE public.member_sessions SET expires_at')) {
        const [, sessionId] = params;
        const row = state.sessions.get(sessionId);
        if (!row || row.revoked || row.expires <= Math.floor(Date.now() / 1000)) return { rowCount: 0, rows: [] };
        return { rowCount: 1, rows: [{ id: sessionId }] };
      }

      return { rowCount: 0, rows: [] };
    })
  };
});

import { clearSessionCache, decodeSessionJwt, resolveSessionData } from '../src/lib/server/session-cache';
import { signSessionJwt } from '../src/lib/server/postgres-auth';
import { createSessionRow, renewSessionExpiry } from '../src/lib/server/account-security';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const SESSION_ID = '22222222-2222-4222-8222-222222222222';

function future() {
  return Math.floor(Date.now() / 1000) + 3600;
}

async function sessionToken(overrides: Record<string, any> = {}) {
  return signSessionJwt(
    { sub: USER_ID, exp: future(), session_id: SESSION_ID, token_use: 'session', ...overrides },
    TEST_SECRET
  );
}

beforeEach(() => {
  clearSessionCache();
  state.sessions.clear();
  state.failDb = false;
  state.failInsert = false;
  state.queries.length = 0;
  state.sessions.set(SESSION_ID, { revoked: false, expires: future() });
});

describe('persistent session revocation and fail-closed DB behaviour', () => {
  it('fails closed with SESSION_DB_UNAVAILABLE instead of a degraded identity', async () => {
    const token = await sessionToken();
    const { jwt, accessToken } = decodeSessionJwt(token);
    expect(jwt).not.toBeNull();

    state.failDb = true;
    await expect(resolveSessionData(null, jwt!, accessToken)).rejects.toThrow('SESSION_DB_UNAVAILABLE');
  });

  it('rejects a revoked session even when it is present in the memory cache', async () => {
    const token = await sessionToken();
    const { jwt, accessToken } = decodeSessionJwt(token);

    const first = await resolveSessionData(null, jwt!, accessToken);
    expect(first.user.id).toBe(USER_ID);

    state.sessions.get(SESSION_ID)!.revoked = true;

    await expect(resolveSessionData(null, jwt!, accessToken)).rejects.toThrow('SESSION_REVOKED');
  });

  it('rejects a missing session row (persistence is mandatory)', async () => {
    const token = await sessionToken({ session_id: '33333333-3333-4333-8333-333333333333' });
    const { jwt, accessToken } = decodeSessionJwt(token);

    await expect(resolveSessionData(null, jwt!, accessToken)).rejects.toThrow('SESSION_REVOKED');
  });

  it('rejects a legacy token without session_id', async () => {
    const token = await signSessionJwt({ sub: USER_ID, exp: future(), token_use: 'session' }, TEST_SECRET);
    const { jwt, accessToken } = decodeSessionJwt(token);

    await expect(resolveSessionData(null, jwt!, accessToken)).rejects.toThrow('SESSION_INVALID');
  });

  it('treats a non-UUID session_id as an invalid session instead of a database outage', async () => {
    const token = await signSessionJwt(
      { sub: USER_ID, exp: future(), session_id: 'not-a-uuid', token_use: 'session' },
      TEST_SECRET
    );
    const { jwt, accessToken } = decodeSessionJwt(token);

    await expect(resolveSessionData(null, jwt!, accessToken)).rejects.toThrow('SESSION_INVALID');
    expect(state.queries).toHaveLength(0);
  });

  it('never accepts a recovery/2FA/email token as a session', async () => {
    for (const type of ['recovery', '2fa', 'signup', 'email_change']) {
      const token = await sessionToken({ type });
      expect(decodeSessionJwt(token).jwt).toBeNull();
      await expect(
        resolveSessionData(null, { sub: USER_ID, exp: future(), session_id: SESSION_ID, type }, token)
      ).rejects.toThrow('SESSION_INVALID');
    }
  });

  it('does not renew expiry when the session was revoked concurrently', async () => {
    expect(await renewSessionExpiry(USER_ID, SESSION_ID, future(), undefined)).toBe(true);
    state.sessions.get(SESSION_ID)!.revoked = true;
    expect(await renewSessionExpiry(USER_ID, SESSION_ID, future(), undefined)).toBe(false);
  });

  it('refuses to issue a session when the row was not persisted', async () => {
    state.failInsert = true;
    await expect(
      createSessionRow(USER_ID, SESSION_ID, future(), 'vitest', '127.0.0.1', undefined)
    ).rejects.toThrow('SESSION_PERSIST_FAILED');
  });
});
