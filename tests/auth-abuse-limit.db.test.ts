import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';

const DB_URL = process.env.AUTH_ABUSE_DB_TEST_URL;
const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const USER_C = '33333333-3333-4333-8333-333333333333';
const UNREACHABLE = 'postgres://postgres@127.0.0.1:1/nox?connect_timeout=1';

process.env.AUTH_SECRET = process.env.AUTH_SECRET || 'auth-abuse-db-test-secret-32-characters';

const { checkEmailChangeAbuse, EMAIL_CHANGE_LIMITS } = await import('../src/lib/server/auth-abuse-limit');

let client: pg.Client;

beforeAll(async () => {
  if (!DB_URL) return;
  client = new pg.Client({ connectionString: DB_URL });
  await client.connect();
  await client.query('TRUNCATE public.auth_abuse_buckets');
});

afterAll(async () => {
  await client?.end();
});

function event(ip?: string) {
  return { request: new Request('https://nox.example/me'), getClientAddress: () => ip ?? '' };
}

const call = (userId: string, ip?: string, now?: number, env: any = undefined) =>
  checkEmailChangeAbuse({ event: event(ip), env, userId, now });

describe.skipIf(!DB_URL)('email-change abuse limits on real PostgreSQL', () => {
  it('enforces the account limit exactly and counts every attempt', async () => {
    const now = Date.UTC(2026, 1, 2, 10, 15, 0);
    const decisions: string[] = [];
    for (let i = 0; i < EMAIL_CHANGE_LIMITS.account + 2; i++) {
      decisions.push(await call(USER_A, undefined, now));
    }
    const allowed = decisions.filter((decision) => decision === 'allowed').length;
    expect(allowed).toBe(EMAIL_CHANGE_LIMITS.account);
    expect(decisions.at(-1)).toBe('limited');

    const { rows } = await client.query('SELECT hits FROM public.auth_abuse_buckets WHERE scope = $1', [
      'email-change:account'
    ]);
    expect(rows[0].hits).toBe(EMAIL_CHANGE_LIMITS.account + 2);
  });

  it('admits exactly the limit under 30 concurrent requests', async () => {
    const now = Date.UTC(2026, 1, 2, 11, 0, 0);
    const decisions = await Promise.all(
      Array.from({ length: 30 }, () => call(USER_B, undefined, now))
    );
    expect(decisions.filter((decision) => decision === 'allowed')).toHaveLength(EMAIL_CHANGE_LIMITS.account);
    expect(decisions.filter((decision) => decision === 'unavailable')).toHaveLength(0);
  });

  it('enforces the origin limit separately from the account', async () => {
    const now = Date.UTC(2026, 1, 2, 12, 0, 0);
    const ip = '203.0.113.77';
    const decisions: string[] = [];
    for (let i = 0; i < EMAIL_CHANGE_LIMITS.origin + 1; i++) {
      // A different account each time: only the origin bucket can stop it.
      const userId = `4444444${Math.floor(i / 10)}-4444-4444-8444-44444444444${i % 10}`;
      decisions.push(await call(userId, ip, now));
    }
    expect(decisions.filter((decision) => decision === 'allowed')).toHaveLength(EMAIL_CHANGE_LIMITS.origin);
    expect(decisions.at(-1)).toBe('limited');
  });

  it('stores no raw address, account id or e-mail', async () => {
    const { rows } = await client.query('SELECT scope, subject_hash FROM public.auth_abuse_buckets');
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.subject_hash).toMatch(/^[0-9a-f]{64}$/);
    }
    const dump = JSON.stringify(rows);
    expect(dump).not.toContain('203.0.113.77');
    expect(dump).not.toContain(USER_A);
    expect(dump).not.toContain('@');
  });

  it('isolates windows instead of sharing one counter', async () => {
    const now = Date.UTC(2026, 1, 2, 13, 0, 0);
    await call(USER_C, undefined, now);
    const { rows } = await client.query(
      'SELECT count(*)::int AS rows FROM public.auth_abuse_buckets WHERE scope = $1',
      ['email-change:account']
    );
    const before = rows[0].rows;
    await call(USER_C, undefined, now + EMAIL_CHANGE_LIMITS.windowMs);
    const after = await client.query(
      'SELECT count(*)::int AS rows FROM public.auth_abuse_buckets WHERE scope = $1',
      ['email-change:account']
    );
    expect(after.rows[0].rows).toBe(before + 1);
  });

  it('fails closed when the database is unreachable', async () => {
    const decision = await call(USER_A, undefined, undefined, { HYPERDRIVE: { connectionString: UNREACHABLE } });
    expect(decision).toBe('unavailable');
  });

  it('fails closed when the counters table is missing', async () => {
    await client.query('ALTER TABLE public.auth_abuse_buckets RENAME TO auth_abuse_buckets_hidden');
    try {
      await expect(call(USER_A)).resolves.toBe('unavailable');
    } finally {
      await client.query('ALTER TABLE public.auth_abuse_buckets_hidden RENAME TO auth_abuse_buckets');
    }
  });
});
