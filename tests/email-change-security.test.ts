import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import {
  EMAIL_CHANGE_STATE_SQL,
  EMAIL_CHANGE_UPDATE_SQL,
  verifyEmailChangeToken
} from '../src/lib/server/account-security';
import { signSessionJwt } from '../src/lib/server/yugabyte-auth';

const SECRET = 'email-change-test-secret-at-least-32-chars';
process.env.AUTH_SECRET = SECRET;

const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';
const U3 = '33333333-3333-4333-8333-333333333333';
const HASH_1 = '$2b$10$abcdefghijAAAAHASH001';
const HASH_2 = '$2b$10$abcdefghijBBBBHASH002';
const HASH_3 = '$2b$10$abcdefghijCCCCNEWHASH3';

let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE SCHEMA auth;
    CREATE TABLE auth.users (
      id uuid PRIMARY KEY,
      email text UNIQUE,
      encrypted_password text,
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE public.member_sessions (
      id uuid PRIMARY KEY,
      user_id uuid NOT NULL,
      revoked_at timestamptz
    );
    INSERT INTO auth.users (id, email, encrypted_password) VALUES
      ('${U1}', 'old1@example.invalid', '${HASH_1}'),
      ('${U2}', 'old2@example.invalid', '${HASH_2}'),
      ('${U3}', 'old3@example.invalid', '${HASH_1}');
  `);
});

afterAll(async () => {
  await db.close();
});

async function fingerprint(id: string): Promise<string> {
  const res = await db.query<{ fp: string }>(`SELECT ${EMAIL_CHANGE_STATE_SQL} AS fp FROM auth.users WHERE id=$1`, [id]);
  return res.rows[0].fp;
}

async function update(state: { userId: string; newEmail: string; oldEmail: string; fingerprint: string }) {
  return db.query(EMAIL_CHANGE_UPDATE_SQL, [state.userId, state.newEmail, state.oldEmail, state.fingerprint]);
}

async function stateFor(userId: string, newEmail: string): Promise<{ userId: string; newEmail: string; oldEmail: string; fingerprint: string }> {
  const res = await db.query<{ email: string }>(`SELECT email FROM auth.users WHERE id=$1`, [userId]);
  return { userId, newEmail, oldEmail: res.rows[0].email, fingerprint: await fingerprint(userId) };
}

describe('email-change atomic consumption (Postgres semantics)', () => {
  it('expires tokens and rejects tokens without the bound state', async () => {
    const past = Math.floor(Date.now() / 1000) - 1;
    const expired = await signSessionJwt(
      { sub: U1, email: 'new@example.invalid', old_email: 'old1@example.invalid', fp: 'x', type: 'email_change', exp: past },
      SECRET
    );
    expect(await verifyEmailChangeToken(expired, undefined)).toBeNull();
    const unbound = await signSessionJwt(
      { sub: U1, email: 'new@example.invalid', type: 'email_change', exp: past + 3600 },
      SECRET
    );
    expect(await verifyEmailChangeToken(unbound, undefined)).toBeNull();
  });

  it('consumes the token once; a replay updates zero rows', async () => {
    const state = await stateFor(U1, 'once@example.invalid');
    expect((await update(state)).rowCount).toBe(1);
    expect((await update(state)).rowCount).toBe(0);
    const row = await db.query<{ email: string }>(`SELECT email FROM auth.users WHERE id=$1`, [U1]);
    expect(row.rows[0].email).toBe('once@example.invalid');
  });

  it('lets only the first of T1/T2 win, so an older token cannot revert a newer change', async () => {
    const t1 = await stateFor(U3, 'first@example.invalid');
    const t2 = await stateFor(U3, 'second@example.invalid');
    expect((await update(t1)).rowCount).toBe(1);
    expect((await update(t2)).rowCount).toBe(0);
    const row = await db.query<{ email: string }>(`SELECT email FROM auth.users WHERE id=$1`, [U3]);
    expect(row.rows[0].email).toBe('first@example.invalid');
  });

  it('invalidates a pending token after a password change', async () => {
    const state = await stateFor(U1, 'after-password@example.invalid');
    await db.query(`UPDATE auth.users SET encrypted_password=$2, updated_at=now() WHERE id=$1`, [U1, HASH_3]);
    expect((await update(state)).rowCount).toBe(0);
  });

  it('rejects an ABA replay after the address changes back to its old value', async () => {
    const t1 = await stateFor(U3, 'aba-a@example.invalid');
    expect((await update(t1)).rowCount).toBe(1);
    const t2 = await stateFor(U3, t1.oldEmail);
    expect((await update(t2)).rowCount).toBe(1);
    // t1 is bound to the pre-change updated_at, so it can no longer resurrect A.
    expect((await update(t1)).rowCount).toBe(0);
    const row = await db.query<{ email: string }>(`SELECT email FROM auth.users WHERE id=$1`, [U3]);
    expect(row.rows[0].email).toBe(t1.oldEmail);
  });

  it('rejects a token for a missing account instead of reporting success', async () => {
    const state = await stateFor(U1, 'missing@example.invalid');
    expect((await update({ ...state, userId: '99999999-9999-4999-8999-999999999999' })).rowCount).toBe(0);
  });

  it('enforces case-normalized duplicate email via the DB unique constraint, not NOT EXISTS', async () => {
    const first = await stateFor(U1, 'same@example.invalid');
    const second = await stateFor(U2, 'same@example.invalid');
    expect((await update(first)).rowCount).toBe(1);
    await expect(update(second)).rejects.toMatchObject({ code: '23505' });
    const rows = await db.query<{ id: string }>(`SELECT id FROM auth.users WHERE email=$1`, ['same@example.invalid']);
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].id).toBe(U1);
  });
});
