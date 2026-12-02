import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import {
  claimHandleForChange,
  claimHandleForSignup,
  USERNAME_WRITE_LOCK_KEY
} from '../src/lib/server/username-window';

const DATABASE_URL = process.env.USERNAME_WINDOW_TEST_DATABASE_URL || '';
const REQUIRED = process.env.USERNAME_WINDOW_TEST_REQUIRE === '1';
if (!DATABASE_URL && REQUIRED) {
  describe('username window database suite', () => {
    it('requires an isolated PostgreSQL connection', () => {
      throw new Error('USERNAME_WINDOW_TEST_DATABASE_URL is required: run npm run test:username-window');
    });
  });
}
const suite = DATABASE_URL ? describe : describe.skip;
const MIGRATION = fileURLToPath(
  new URL('../supabase/migrations/20261130130000_member_username_release_window.sql', import.meta.url)
);

// Disposable schema authored by this test. No TRUNCATE/DROP: every case uses its
// own random members and handles and only asserts its own ids.
const SCHEMA_SQL = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE SCHEMA IF NOT EXISTS auth;
CREATE TABLE IF NOT EXISTS public.members (
  id uuid PRIMARY KEY,
  username text NOT NULL,
  display_name text NOT NULL DEFAULT 'Leitor Nox'
);
CREATE UNIQUE INDEX IF NOT EXISTS members_username_lower_unique ON public.members (lower(username));
CREATE TABLE IF NOT EXISTS public.access_roles (
  user_id uuid PRIMARY KEY,
  role text NOT NULL DEFAULT 'USER',
  suspended boolean NOT NULL DEFAULT false
);
CREATE TABLE IF NOT EXISTS auth.users (
  id uuid PRIMARY KEY,
  email text NOT NULL,
  encrypted_password text,
  email_confirmed_at timestamptz,
  raw_user_meta_data jsonb,
  raw_app_meta_data jsonb
);
CREATE UNIQUE INDEX IF NOT EXISTS auth_users_email_lower_unique ON auth.users (lower(email));
CREATE TABLE IF NOT EXISTS public.member_username_history (
  old_username text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
  changed_at timestamptz NOT NULL DEFAULT now()
);
`;

const handle = () => `h${randomUUID().replace(/-/g, '').slice(0, 12)}`;

suite('username release window on disposable PG18', () => {
  let pool: pg.Pool;
  let appRoleReady = false;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 8 });
    await pool.query(SCHEMA_SQL);
    try {
      await pool.query(
        `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='nox_app') THEN CREATE ROLE nox_app NOLOGIN; END IF; END $$;`
      );
      appRoleReady = true;
    } catch {
      // Non-superuser fixture: the app-role case below skips itself.
    }
    const migration = readFileSync(MIGRATION, 'utf8');
    await pool.query(migration);
    // Additive migration must be safe to re-apply.
    await pool.query(migration);
    await pool.query('DROP TRIGGER IF EXISTS new_auth_member ON auth.users');
    await pool.query(
      'CREATE TRIGGER new_auth_member AFTER INSERT ON auth.users FOR EACH ROW EXECUTE FUNCTION public.new_member()'
    );
    if (appRoleReady) {
      // Legacy migrations are not applied in this fixture: mirror their grants so
      // the app-role case exercises the new ledger grants/policies only.
      await pool.query('GRANT USAGE ON SCHEMA public, auth TO nox_app');
      await pool.query('GRANT SELECT, INSERT, UPDATE ON public.members TO nox_app');
      await pool.query('GRANT SELECT, INSERT, UPDATE ON public.member_username_history TO nox_app');
      await pool.query('GRANT SELECT, INSERT ON auth.users TO nox_app');
      await pool.query('ALTER TABLE public.member_username_history ENABLE ROW LEVEL SECURITY');
      await pool
        .query(`CREATE POLICY nox_app_all ON public.member_username_history FOR ALL TO nox_app USING (true) WITH CHECK (true)`)
        .catch(() => {});
    }
  });

  afterAll(async () => {
    await pool?.end();
  });

  async function seedMember(username = handle()) {
    const id = randomUUID();
    await pool.query('INSERT INTO public.members (id, username, display_name) VALUES ($1,$2,$3)', [
      id,
      username,
      username
    ]);
    return { id, username };
  }

  async function runClaim<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  it('D1 serializes two concurrent changes to one free handle', async () => {
    const a = await seedMember();
    const b = await seedMember();
    const target = handle();

    const results = await Promise.allSettled([
      runClaim((client) => claimHandleForChange(client, { userId: a.id, newHandle: target })),
      runClaim((client) => claimHandleForChange(client, { userId: b.id, newHandle: target }))
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected') as PromiseRejectedResult;
    expect((rejected.reason as any).code).toBe('TAKEN');

    const { rows } = await pool.query('SELECT count(*)::int AS n FROM public.members WHERE lower(username)=$1', [target]);
    expect(rows[0].n).toBe(1);
  });

  it('D2/D3 allows one recovery, keeps third parties out, then denies ping-pong and reopens', async () => {
    const a = await seedMember();
    const c = await seedMember();
    const bName = handle();

    await runClaim((client) => claimHandleForChange(client, { userId: a.id, newHandle: bName }));
    const originalAnchor = await pool.query(
      `SELECT max(changed_at) AS at FROM public.member_username_changes WHERE user_id=$1 AND recovery = false`,
      [a.id]
    );
    await runClaim((client) => claimHandleForChange(client, { userId: a.id, newHandle: a.username }));

    // The reversal is recorded but must not move the original 30-day anchor.
    const recovery = await pool.query(
      `SELECT recovery FROM public.member_username_changes WHERE user_id=$1 AND new_username=$2`,
      [a.id, a.username]
    );
    expect(recovery.rows[0].recovery).toBe(true);
    const afterAnchor = await pool.query(
      `SELECT max(changed_at) AS at FROM public.member_username_changes WHERE user_id=$1 AND recovery = false`,
      [a.id]
    );
    expect(afterAnchor.rows[0].at).toEqual(originalAnchor.rows[0].at);

    const consumed = await pool.query(
      'SELECT reclaimed_at, reserved_until FROM public.member_username_history WHERE old_username=$1',
      [a.username]
    );
    expect(consumed.rows[0].reclaimed_at).not.toBeNull();
    expect(new Date(consumed.rows[0].reserved_until).getTime()).toBeGreaterThan(Date.now());

    await expect(
      runClaim((client) => claimHandleForChange(client, { userId: c.id, newHandle: a.username }))
    ).rejects.toMatchObject({ code: 'RESERVED' });

    // A->B->A returned the owner to A; going straight back to B would be ping-pong.
    await expect(
      runClaim((client) => claimHandleForChange(client, { userId: a.id, newHandle: bName }))
    ).rejects.toMatchObject({ code: 'COOLDOWN' });

    // After the 30-day cooldown the normal path reopens.
    await pool.query(
      `UPDATE public.member_username_changes SET changed_at = now() - interval '31 days' WHERE user_id=$1`,
      [a.id]
    );
    await runClaim((client) => claimHandleForChange(client, { userId: a.id, newHandle: bName }));

    // A released A again: after 72h a third party can claim it and supersedes the row.
    await pool.query(
      `UPDATE public.member_username_history SET reserved_until = now() - interval '1 second' WHERE old_username=$1`,
      [a.username]
    );
    await expect(
      runClaim((client) => claimHandleForChange(client, { userId: c.id, newHandle: a.username }))
    ).resolves.toEqual({ username: a.username });

    const superseded = await pool.query(
      'SELECT superseded_at FROM public.member_username_history WHERE old_username=$1',
      [a.username]
    );
    expect(superseded.rows[0].superseded_at).not.toBeNull();
  });

  it('D4 keeps a per-user cooldown intact when another user releases the same name', async () => {
    const x = await seedMember();
    const y = await seedMember();
    const z = await seedMember();
    const xNew = handle();

    await runClaim((client) => claimHandleForChange(client, { userId: x.id, newHandle: xNew }));
    const before = await pool.query(
      'SELECT max(changed_at) AS at, count(*)::int AS n FROM public.member_username_changes WHERE user_id=$1',
      [x.id]
    );

    await pool.query(
      `UPDATE public.member_username_history SET reserved_until = now() - interval '1 second' WHERE old_username=$1`,
      [x.username]
    );
    await runClaim((client) => claimHandleForChange(client, { userId: y.id, newHandle: x.username }));

    const after = await pool.query(
      'SELECT max(changed_at) AS at, count(*)::int AS n FROM public.member_username_changes WHERE user_id=$1',
      [x.id]
    );
    expect(after.rows[0]).toEqual(before.rows[0]);
    await expect(
      runClaim((client) => claimHandleForChange(client, { userId: x.id, newHandle: z.username }))
    ).rejects.toMatchObject({ code: 'COOLDOWN' });
  });

  it('D5 leaves one account when two signups race for the same handle', async () => {
    const target = handle();
    const one = randomUUID();
    const two = randomUUID();

    const results = await Promise.allSettled([
      runClaim((client) =>
        claimHandleForSignup(client, {
          userId: one,
          handle: target,
          email: `${one}@example.com`,
          password: 'secret',
          displayName: 'One'
        })
      ),
      runClaim((client) =>
        claimHandleForSignup(client, {
          userId: two,
          handle: target,
          email: `${two}@example.com`,
          password: 'secret',
          displayName: 'Two'
        })
      )
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected') as PromiseRejectedResult;
    expect((rejected.reason as any).code).toBe('TAKEN');

    const auth = await pool.query(
      `SELECT count(*)::int AS n FROM auth.users WHERE lower(raw_user_meta_data->>'username')=$1`,
      [target]
    );
    const members = await pool.query('SELECT count(*)::int AS n FROM public.members WHERE lower(username)=$1', [target]);
    const roles = await pool.query(
      'SELECT count(*)::int AS n FROM public.access_roles WHERE user_id IN ($1,$2)',
      [one, two]
    );
    expect(auth.rows[0].n).toBe(1);
    expect(members.rows[0].n).toBe(1);
    expect(roles.rows[0].n).toBe(1);
  });

  it('D6 decides with the clock read after waiting on the global lock', async () => {
    const owner = await seedMember();
    const claimer = await seedMember();
    const target = handle();

    const blocker = await pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT pg_advisory_xact_lock($1)', [USERNAME_WRITE_LOCK_KEY]);
      await blocker.query(
        `INSERT INTO public.member_username_history (old_username, user_id, changed_at, reserved_until)
         VALUES ($1,$2,clock_timestamp(),clock_timestamp() + interval '1 second')`,
        [target, owner.id]
      );

      const pending = runClaim((client) => claimHandleForChange(client, { userId: claimer.id, newHandle: target }));
      await blocker.query('SELECT pg_sleep(2)');
      await blocker.query('COMMIT');

      // A transaction-start now() would still see an open reservation here.
      await expect(pending).resolves.toEqual({ username: target });
    } finally {
      await blocker.query('ROLLBACK').catch(() => {});
      blocker.release();
    }
  });

  it('D7 makes the identity trigger honor an open reservation', async () => {
    const owner = await seedMember();
    const target = handle();
    await pool.query(
      `INSERT INTO public.member_username_history (old_username, user_id, changed_at, reserved_until)
       VALUES ($1,$2,clock_timestamp(),clock_timestamp() + interval '1 hour')`,
      [target, owner.id]
    );

    await expect(
      pool.query(`INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES ($1,$2,$3::jsonb)`, [
        randomUUID(),
        `${randomUUID()}@example.com`,
        JSON.stringify({ username: target })
      ])
    ).rejects.toMatchObject({ message: expect.stringContaining('AUTH_HANDLE_RESERVED_WINDOW') });

    await pool.query(
      `UPDATE public.member_username_history SET reserved_until = now() - interval '1 second' WHERE old_username=$1`,
      [target]
    );
    const id = randomUUID();
    await pool.query(`INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES ($1,$2,$3::jsonb)`, [
      id,
      `${randomUUID()}@example.com`,
      JSON.stringify({ username: target })
    ]);
    const { rows } = await pool.query('SELECT username FROM public.members WHERE id=$1', [id]);
    expect(rows[0].username).toBe(target);
  });

  it('D8 rolls a losing change back without touching members, history or ledger', async () => {
    const user = await seedMember();
    const other = await seedMember();

    await expect(
      runClaim((client) => claimHandleForChange(client, { userId: user.id, newHandle: other.username }))
    ).rejects.toMatchObject({ code: 'TAKEN' });

    const member = await pool.query('SELECT username FROM public.members WHERE id=$1', [user.id]);
    const history = await pool.query('SELECT count(*)::int AS n FROM public.member_username_history WHERE user_id=$1', [user.id]);
    const ledger = await pool.query('SELECT count(*)::int AS n FROM public.member_username_changes WHERE user_id=$1', [user.id]);

    expect(member.rows[0].username).toBe(user.username);
    expect(history.rows[0].n).toBe(0);
    expect(ledger.rows[0].n).toBe(0);
  });

  it('D9 lets a fresh signup change the handle immediately', async () => {
    const userId = randomUUID();
    const first = handle();
    const second = handle();

    await runClaim((client) =>
      claimHandleForSignup(client, {
        userId,
        handle: first,
        email: `${userId}@example.com`,
        password: 'secret',
        displayName: 'New'
      })
    );

    const ledger = await pool.query('SELECT count(*)::int AS n FROM public.member_username_changes WHERE user_id=$1', [userId]);
    expect(ledger.rows[0].n).toBe(0);
    await expect(
      runClaim((client) => claimHandleForChange(client, { userId, newHandle: second }))
    ).resolves.toEqual({ username: second });
  });

  it('D10 does not rewrite an existing member username when auth.users is re-created', async () => {
    const existing = await seedMember();
    const other = handle();

    await pool.query(`INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES ($1,$2,$3::jsonb)`, [
      existing.id,
      `${randomUUID()}@example.com`,
      JSON.stringify({ username: other })
    ]);

    const { rows } = await pool.query('SELECT username FROM public.members WHERE id=$1', [existing.id]);
    expect(rows[0].username).toBe(existing.username);
  });

  it('D11 lets the app role complete a first change under the new RLS and grants', async (ctx) => {
    if (!appRoleReady) ctx.skip();

    const member = await seedMember();
    const target = handle();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE nox_app');
      const result = await claimHandleForChange(client, { userId: member.id, newHandle: target });
      await client.query('COMMIT');
      expect(result.username).toBe(target);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  });
});
