import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

// Only the auth token helpers are replaced; the module under test and its real
// transaction helper (src/lib/server/yugabyte.ts) run unchanged against PostgreSQL.
vi.mock('$lib/server/yugabyte-auth', () => ({
  getAuthSecret: () => 'test-secret-not-used-here',
  signSessionJwt: async () => '',
  verifySessionJwt: async () => null
}));

import { applyEmailChange, EMAIL_CHANGE_STATE_SQL } from '../src/lib/server/account-security';

const DATABASE_URL = process.env.EMAIL_CHANGE_TEST_DATABASE_URL || '';
const MIGRATION = fileURLToPath(new URL('../yugabyte/migrations/20261129234500_auth_users_email_lower_unique.sql', import.meta.url));
// The security-notice outbox is now enqueued by applyEmailChange itself, so the
// same disposable database must carry its table for these cases to exercise the
// real transaction.
const OUTBOX_MIGRATIONS = [
  fileURLToPath(new URL('../supabase/migrations/20261130120000_account_email_outbox.sql', import.meta.url)),
  fileURLToPath(new URL('../supabase/migrations/20261130140000_account_email_outbox_text_body.sql', import.meta.url))
];

const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';
const U3 = '33333333-3333-4333-8333-333333333333';
const FIXED_AT = "'2026-01-01 00:00:00.123456+00'";

const suite = DATABASE_URL ? describe : describe.skip;

suite('applyEmailChange against isolated real PostgreSQL', () => {
  let pool: pg.Pool;

  const seed = async () => {
    await pool.query('TRUNCATE public.account_email_outbox, auth.users, public.member_sessions');
    await pool.query(
      `INSERT INTO auth.users (id, email, encrypted_password, updated_at) VALUES
         ($1, 'old1@example.com', 'KDFHASHAAA11', ${FIXED_AT}),
         ($2, 'holder@example.com', 'KDFHASHBBB22', ${FIXED_AT}),
         ($3, 'old3@example.com', 'KDFHASHCCC33', ${FIXED_AT})`,
      [U1, U2, U3]
    );
    await pool.query(
      `INSERT INTO public.member_sessions (user_id, revoked_at) VALUES
         ($1, NULL), ($1, NULL), ($2, NULL), ($3, NULL)`,
      [U1, U2, U3]
    );
  };

  const fingerprint = async (userId: string): Promise<string> => {
    const { rows } = await pool.query(`SELECT ${EMAIL_CHANGE_STATE_SQL} AS fp FROM auth.users WHERE id = $1`, [userId]);
    return rows[0].fp;
  };

  const emailOf = async (userId: string): Promise<string> => {
    const { rows } = await pool.query('SELECT email FROM auth.users WHERE id = $1', [userId]);
    return rows[0].email;
  };

  const sessionState = async (userId: string) => {
    const { rows } = await pool.query(
      'SELECT count(*)::int AS total, count(revoked_at)::int AS revoked FROM public.member_sessions WHERE user_id = $1',
      [userId]
    );
    return rows[0];
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = DATABASE_URL;
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 4 });
    await pool.query('CREATE SCHEMA IF NOT EXISTS auth');
    await pool.query(
      `CREATE TABLE auth.users (
         id uuid PRIMARY KEY,
         email text,
         encrypted_password text,
         updated_at timestamptz NOT NULL DEFAULT now()
       )`
    );
    await pool.query('CREATE TABLE public.member_sessions (user_id uuid NOT NULL, revoked_at timestamptz)');
    // Real migration: the 23505 below must come from the shipped index, not a fake one.
    await pool.query(readFileSync(MIGRATION, 'utf8'));
    for (const migration of OUTBOX_MIGRATIONS) await pool.query(readFileSync(migration, 'utf8'));
  });

  afterAll(async () => {
    await pool?.end();
  });

  beforeEach(seed);

  it('applies the change and revokes sessions in the same transaction', async () => {
    const applied = await applyEmailChange(
      { userId: U1, newEmail: 'fresh@example.com', oldEmail: 'old1@example.com', fingerprint: await fingerprint(U1) },
      {}
    );

    expect(applied).toBe(true);
    expect(await emailOf(U1)).toBe('fresh@example.com');
    expect(await sessionState(U1)).toEqual({ total: 2, revoked: 2 });
    expect(await sessionState(U2)).toEqual({ total: 1, revoked: 0 });
  });

  it('refuses a replayed token and leaves the account untouched', async () => {
    const args = { userId: U1, newEmail: 'fresh@example.com', oldEmail: 'old1@example.com', fingerprint: await fingerprint(U1) };
    expect(await applyEmailChange(args, {})).toBe(true);
    const afterFirst = await emailOf(U1);

    expect(await applyEmailChange(args, {})).toBe(false);
    expect(await emailOf(U1)).toBe(afterFirst);
    expect(await sessionState(U1)).toEqual({ total: 2, revoked: 2 });
  });

  it('refuses a token whose fingerprint is stale', async () => {
    const stale = await fingerprint(U1);
    await pool.query(`UPDATE auth.users SET encrypted_password = 'KDFHASHROTATED' WHERE id = $1`, [U1]);

    expect(await applyEmailChange({ userId: U1, newEmail: 'fresh@example.com', oldEmail: 'old1@example.com', fingerprint: stale }, {})).toBe(false);
    expect(await emailOf(U1)).toBe('old1@example.com');
    expect(await sessionState(U1)).toEqual({ total: 2, revoked: 0 });
  });

  it('turns a concurrent address collision into "not applied", not an exception', async () => {
    const applied = await applyEmailChange(
      { userId: U1, newEmail: 'Holder@Example.COM', oldEmail: 'old1@example.com', fingerprint: await fingerprint(U1) },
      {}
    );

    expect(applied).toBe(false);
    expect(await emailOf(U1)).toBe('old1@example.com');
    expect(await sessionState(U1)).toEqual({ total: 2, revoked: 0 });
  });

  it('rolls the e-mail change back when the session revocation fails', async () => {
    await pool.query(`CREATE FUNCTION public.fail_session_revoke() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'forced_session_revoke_failure'; END $$`);
    await pool.query(`CREATE TRIGGER fail_session_revoke BEFORE UPDATE ON public.member_sessions
      FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL)
      EXECUTE FUNCTION public.fail_session_revoke()`);
    try {
      await expect(
        applyEmailChange({ userId: U1, newEmail: 'atomic@example.com', oldEmail: 'old1@example.com', fingerprint: await fingerprint(U1) }, {})
      ).rejects.toThrow(/forced_session_revoke_failure/);
    } finally {
      await pool.query('DROP TRIGGER fail_session_revoke ON public.member_sessions');
      await pool.query('DROP FUNCTION public.fail_session_revoke()');
    }

    expect(await emailOf(U1)).toBe('old1@example.com');
    expect(await sessionState(U1)).toEqual({ total: 2, revoked: 0 });
  });

  it('lets exactly one of two concurrent claims win the address', async () => {
    const [a, b] = await Promise.all([
      applyEmailChange({ userId: U1, newEmail: 'race@example.com', oldEmail: 'old1@example.com', fingerprint: await fingerprint(U1) }, {}),
      applyEmailChange({ userId: U3, newEmail: 'race@example.com', oldEmail: 'old3@example.com', fingerprint: await fingerprint(U3) }, {})
    ]);

    expect([a, b].filter(Boolean)).toHaveLength(1);
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM auth.users WHERE lower(email) = 'race@example.com'`);
    expect(rows[0].n).toBe(1);
    // Which promise wins is decided by commit order, so derive both sides from
    // the outcome instead of assuming one fixed user loses. U1 seeds 2 sessions,
    // U3 seeds 1: the winner's are all revoked, the loser's stay untouched.
    const sessionsFor = (userId: string) => (userId === U1 ? 2 : 1);
    const loser = a ? U3 : U1;
    const winner = a ? U1 : U3;
    expect(await emailOf(winner)).toBe('race@example.com');
    expect(await sessionState(winner)).toEqual({ total: sessionsFor(winner), revoked: sessionsFor(winner) });
    expect(await sessionState(loser)).toEqual({ total: sessionsFor(loser), revoked: 0 });
  });

  it('enqueues the security notice in the same transaction as the change', async () => {
    expect(
      await applyEmailChange({ userId: U1, newEmail: 'fresh@example.com', oldEmail: 'old1@example.com', fingerprint: await fingerprint(U1) }, {})
    ).toBe(true);

    const { rows } = await pool.query('SELECT user_id, recipient_email, html_body, status FROM public.account_email_outbox');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ user_id: U1, recipient_email: 'old1@example.com', status: 'PENDING' });
    // Only the masked NEW address reaches the row; the raw new address never does.
    expect(rows[0].html_body).not.toContain('fresh@example.com');
    expect(rows[0].html_body).toContain('f***@example.com');
  });

  it('does not enqueue a second notice when the token is replayed', async () => {
    const args = { userId: U1, newEmail: 'fresh@example.com', oldEmail: 'old1@example.com', fingerprint: await fingerprint(U1) };
    expect(await applyEmailChange(args, {})).toBe(true);
    expect(await applyEmailChange(args, {})).toBe(false);

    const { rows } = await pool.query('SELECT count(*)::int AS n FROM public.account_email_outbox');
    expect(rows[0].n).toBe(1);
  });

  it('rolls the e-mail change back when the notice cannot be enqueued', async () => {
    await pool.query(`CREATE FUNCTION public.fail_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'forced_outbox_failure'; END $$`);
    await pool.query(`CREATE TRIGGER fail_outbox BEFORE INSERT ON public.account_email_outbox
      FOR EACH ROW EXECUTE FUNCTION public.fail_outbox()`);
    try {
      await expect(
        applyEmailChange({ userId: U1, newEmail: 'atomic2@example.com', oldEmail: 'old1@example.com', fingerprint: await fingerprint(U1) }, {})
      ).rejects.toThrow(/forced_outbox_failure/);
    } finally {
      await pool.query('DROP TRIGGER fail_outbox ON public.account_email_outbox');
      await pool.query('DROP FUNCTION public.fail_outbox()');
    }

    expect(await emailOf(U1)).toBe('old1@example.com');
    expect(await sessionState(U1)).toEqual({ total: 2, revoked: 0 });
  });
});
