import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { RECOVERY_FP_SQL, recoveryFingerprint } from '../src/lib/server/account-security';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const UPDATED_AT = '2026-11-29T12:34:56.789Z';
const HASH = '$2b$10$abcdefghijKLMNOPQRST';

let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE SCHEMA auth;
    CREATE TABLE auth.users (
      id uuid PRIMARY KEY,
      encrypted_password text,
      updated_at timestamptz
    );
    INSERT INTO auth.users (id, encrypted_password, updated_at) VALUES
      ('11111111-1111-4111-8111-111111111111', NULL, '${UPDATED_AT}'),
      ('22222222-2222-4222-8222-222222222222', '', '${UPDATED_AT}'),
      ('33333333-3333-4333-8333-333333333333', NULL, NULL),
      ('44444444-4444-4444-8444-444444444444', '${HASH}', NULL);
  `);
});

afterAll(async () => {
  await db.close();
});

async function sqlFingerprint(id: string): Promise<string> {
  const res = await db.query<{ fp: string }>(
    `SELECT ${RECOVERY_FP_SQL} AS fp FROM auth.users WHERE id = $1`,
    [id]
  );
  return res.rows[0].fp;
}

describe('recovery fingerprint parity between SQL and JS', () => {
  it('matches for an account without a password', async () => {
    expect(await sqlFingerprint(USER_ID)).toBe(UPDATED_AT);
    expect(recoveryFingerprint({ encrypted_password: null, updated_at: new Date(UPDATED_AT) })).toBe(
      UPDATED_AT
    );
  });

  it('matches for an empty password string instead of treating it as a hash', async () => {
    expect(await sqlFingerprint('22222222-2222-4222-8222-222222222222')).toBe(UPDATED_AT);
    expect(recoveryFingerprint({ encrypted_password: '', updated_at: UPDATED_AT })).toBe(UPDATED_AT);
  });

  it('matches for a null updated_at', async () => {
    expect(await sqlFingerprint('33333333-3333-4333-8333-333333333333')).toBe('initial');
    expect(recoveryFingerprint({ encrypted_password: null, updated_at: null })).toBe('initial');
  });

  it('matches for a bcrypt hash', async () => {
    expect(await sqlFingerprint('44444444-4444-4444-8444-444444444444')).toBe('KLMNOPQRST');
    expect(recoveryFingerprint({ encrypted_password: HASH, updated_at: null })).toBe('KLMNOPQRST');
  });

  it('uses the same predicate to reset a password for passwordless and empty-password accounts', async () => {
    for (const id of [USER_ID, '22222222-2222-4222-8222-222222222222']) {
      const fp = await sqlFingerprint(id);
      const ok = await db.query<{ id: string }>(
        `UPDATE auth.users SET encrypted_password = 'reset-hash', updated_at = now()
         WHERE id = $1 AND ${RECOVERY_FP_SQL} = $2
         RETURNING id`,
        [id, fp]
      );
      expect(ok.rows, id).toHaveLength(1);
    }

    const stale = await db.query<{ id: string }>(
      `UPDATE auth.users SET encrypted_password = 'other-hash'
       WHERE id = $1 AND ${RECOVERY_FP_SQL} = $2
       RETURNING id`,
      ['33333333-3333-4333-8333-333333333333', 'not-the-current-fingerprint']
    );
    expect(stale.rows).toHaveLength(0);
  });
});
