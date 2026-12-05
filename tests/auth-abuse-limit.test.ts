import { beforeEach, describe, expect, it, vi } from 'vitest';

type SqlCall = { sql: string; params: any[] };

const state = {
  calls: [] as SqlCall[],
  hits: [] as number[],
  bumpRows: [] as any[][],
  failure: null as any,
  failOnce: null as any,
  secret: 'unit-test-secret-32-characters-long'
};

vi.mock('$lib/server/yugabyte', () => ({
  withYugabyteTransaction: async (_env: any, operation: any) => {
    if (state.failOnce) {
      const failure = state.failOnce;
      state.failOnce = null;
      throw failure;
    }
    if (state.failure) throw state.failure;
    return operation({
      query: async (sql: string, params: any[]) => {
        state.calls.push({ sql, params });
        // The ensure statement inserts nothing; the bump returns the counter.
        if (sql.trimStart().startsWith('INSERT')) return { rows: [] };
        if (state.bumpRows.length > 0) return { rows: state.bumpRows.shift() };
        return { rows: [{ hits: state.hits.shift() ?? 0 }] };
      }
    });
  }
}));

vi.mock('$lib/server/yugabyte-auth', () => ({
  getAuthSecret: () => {
    if (!state.secret) throw new Error('AUTH_SECRET_MISSING');
    return state.secret;
  }
}));

const { checkEmailChangeAbuse, trustedClientIp, AUTH_ABUSE_BUMP_SQL, EMAIL_CHANGE_LIMITS } = await import(
  '../src/lib/server/auth-abuse-limit'
);

const USER = '11111111-1111-4111-8111-111111111111';

function event(clientAddress?: string | (() => string), headers: Record<string, string> = {}) {
  return {
    request: new Request('https://nox.example/me', { headers }),
    getClientAddress:
      clientAddress === undefined
        ? undefined
        : typeof clientAddress === 'function'
          ? clientAddress
          : () => clientAddress
  };
}

function bumpCalls() {
  return state.calls.filter((call) => call.sql === AUTH_ABUSE_BUMP_SQL);
}

beforeEach(() => {
  state.calls = [];
  state.hits = [];
  state.bumpRows = [];
  state.failure = null;
  state.failOnce = null;
  state.secret = 'unit-test-secret-32-characters-long';
});

describe('trusted client address', () => {
  it('uses getClientAddress on Node and never a spoofable header', () => {
    expect(trustedClientIp(event('203.0.113.7'))).toBe('203.0.113.7');
    expect(trustedClientIp(event(undefined, { 'cf-connecting-ip': '198.51.100.9' }))).toBeNull();
    expect(trustedClientIp(event(undefined, { 'x-forwarded-for': '198.51.100.9' }))).toBeNull();
  });

  it('rejects a combined or malformed address instead of guessing', () => {
    expect(trustedClientIp(event('203.0.113.7, 198.51.100.9'))).toBeNull();
    expect(trustedClientIp(event('   '))).toBeNull();
    expect(trustedClientIp(event(() => { throw new Error('ADDRESS_HEADER_NOT_CONFIGURED'); }))).toBeNull();
  });
});

describe('checkEmailChangeAbuse', () => {
  it('allows under both limits and bumps the account and origin buckets', async () => {
    state.hits = [1, 1];
    await expect(
      checkEmailChangeAbuse({ event: event('203.0.113.7'), env: {}, userId: USER })
    ).resolves.toBe('allowed');
    expect(bumpCalls()).toHaveLength(2);
    expect(bumpCalls().map((call) => call.params[0])).toEqual([
      'email-change:account',
      'email-change:origin'
    ]);
  });

  it('limits exactly at limit + 1', async () => {
    state.hits = [EMAIL_CHANGE_LIMITS.account];
    await expect(checkEmailChangeAbuse({ event: event(), env: {}, userId: USER })).resolves.toBe('allowed');
    state.hits = [EMAIL_CHANGE_LIMITS.account + 1];
    await expect(checkEmailChangeAbuse({ event: event(), env: {}, userId: USER })).resolves.toBe('limited');
  });

  it('limits on the origin bucket even when the account is under its cap', async () => {
    state.hits = [1, EMAIL_CHANGE_LIMITS.origin + 1];
    await expect(
      checkEmailChangeAbuse({ event: event('203.0.113.7'), env: {}, userId: USER })
    ).resolves.toBe('limited');
  });

  it('skips the origin bucket when no address is provable', async () => {
    state.hits = [1];
    await checkEmailChangeAbuse({ event: event(undefined, { 'cf-connecting-ip': '203.0.113.7' }), env: {}, userId: USER });
    expect(bumpCalls()).toHaveLength(1);
    expect(bumpCalls()[0].params[0]).toBe('email-change:account');
  });

  it('stores only HMAC digests, never the account, address or e-mail', async () => {
    state.hits = [1, 1];
    await checkEmailChangeAbuse({
      event: event('203.0.113.7'),
      env: {},
      userId: USER
    });
    for (const call of bumpCalls()) {
      const [, subject, window] = call.params;
      expect(subject).toMatch(/^[0-9a-f]{64}$/);
      expect(subject).not.toContain(USER);
      expect(subject).not.toContain('203.0.113.7');
      expect(window).toBeInstanceOf(Date);
    }
    expect(JSON.stringify(state.calls)).not.toContain('203.0.113.7');
    expect(JSON.stringify(state.calls)).not.toContain(USER);
  });

  it('rotates the window instead of reusing one row forever', async () => {
    state.hits = [1, 1];
    const now = Date.UTC(2026, 0, 1, 12, 30, 0);
    await checkEmailChangeAbuse({ event: event(), env: {}, userId: USER, now });
    const first = bumpCalls()[0].params[2] as Date;
    state.calls = [];
    await checkEmailChangeAbuse({ event: event(), env: {}, userId: USER, now: now + EMAIL_CHANGE_LIMITS.windowMs });
    const second = bumpCalls()[0].params[2] as Date;
    expect(second.getTime() - first.getTime()).toBe(EMAIL_CHANGE_LIMITS.windowMs);
  });

  it('fails closed when the database errors', async () => {
    state.failure = new Error('connection refused');
    await expect(checkEmailChangeAbuse({ event: event(), env: {}, userId: USER })).resolves.toBe('unavailable');
  });
  it('fails closed when the bump returns no row', async () => {
    state.bumpRows = [[]];
    await expect(checkEmailChangeAbuse({ event: event(), env: {}, userId: USER })).resolves.toBe('unavailable');
  });
  it('fails closed on a malformed or out-of-range counter', async () => {
    const invalid = [
      { hits: null },
      { hits: 'not-a-number' },
      { hits: 0 },
      { hits: -1 },
      { hits: 1.5 },
      { hits: NaN },
      { hits: Infinity },
      { hits: Number.MAX_SAFE_INTEGER + 1 }
    ];
    for (const row of invalid) {
      state.bumpRows = [[row]];
      await expect(checkEmailChangeAbuse({ event: event(), env: {}, userId: USER })).resolves.toBe('unavailable');
    }
    state.bumpRows = [[{ hits: 1 }, { hits: 2 }]];
    await expect(checkEmailChangeAbuse({ event: event(), env: {}, userId: USER })).resolves.toBe('unavailable');
  });

  it('fails closed without a configured secret and never touches the database', async () => {
    state.secret = '';
    await expect(checkEmailChangeAbuse({ event: event(), env: {}, userId: USER })).resolves.toBe('unavailable');
    expect(state.calls).toHaveLength(0);
  });

  it('retries a serialization conflict before failing closed', async () => {
    state.failOnce = Object.assign(new Error('could not serialize access'), { code: '40001' });
    state.hits = [1];
    await expect(checkEmailChangeAbuse({ event: event(), env: {}, userId: USER })).resolves.toBe('allowed');
    expect(bumpCalls()).toHaveLength(1);
  });

  it('does not retry a non-retryable failure', async () => {
    state.failure = Object.assign(new Error('relation does not exist'), { code: '42P01' });
    await expect(checkEmailChangeAbuse({ event: event(), env: {}, userId: USER })).resolves.toBe('unavailable');
    expect(state.calls).toHaveLength(0);
  });
});

describe('auth attempt fallback (Node/VPS behind cloudflared + nginx)', () => {
  it('reads cf-connecting-ip only when the socket peer is loopback', () => {
    expect(trustedClientIp(event('127.0.0.1', { 'cf-connecting-ip': '198.51.100.9' }))).toBe('198.51.100.9');
    expect(trustedClientIp(event('::1', { 'cf-connecting-ip': '198.51.100.9' }))).toBe('198.51.100.9');
    expect(trustedClientIp(event('127.0.0.1'))).toBeNull();
    expect(trustedClientIp(event('127.0.0.1', { 'cf-connecting-ip': '1.1.1.1, 2.2.2.2' }))).toBeNull();
    expect(trustedClientIp(event('203.0.113.7', { 'cf-connecting-ip': '198.51.100.9' }))).toBe('203.0.113.7');
  });

  it('limits per origin+account, keys only digests, fails closed on database error', async () => {
    const { checkAuthAttemptAbuse, AUTH_ATTEMPT_LIMITS } = await import('../src/lib/server/auth-abuse-limit');
    const ev = event('127.0.0.1', { 'cf-connecting-ip': '198.51.100.9' });
    const call = (subject = 'Reader@Example.invalid') => checkAuthAttemptAbuse({ event: ev, env: {}, mode: 'entrar', subject, now: 1_000 });
    state.hits = [1, 1, AUTH_ATTEMPT_LIMITS.subject];
    expect(await call()).toBe('allowed');
    expect(bumpCalls().map((c) => c.params[0])).toEqual(['auth:entrar:account', 'auth:origin', 'auth:entrar:subject']);
    expect(JSON.stringify(state.calls)).not.toMatch(/198\.51|example/i);
    state.hits = [1, 1, AUTH_ATTEMPT_LIMITS.subject + 1];
    expect(await call()).toBe('limited');
    state.hits = [AUTH_ATTEMPT_LIMITS.account + 1, 1, 1];
    expect(await call()).toBe('limited');
    state.calls = [];
    state.hits = [1];
    expect(await checkAuthAttemptAbuse({ event: event('127.0.0.1'), env: {}, mode: 'entrar', subject: '', now: 1_000 })).toBe('allowed');
    expect(bumpCalls()).toHaveLength(0);
    state.failure = new Error('db down');
    expect(await call()).toBe('unavailable');
  });
});
