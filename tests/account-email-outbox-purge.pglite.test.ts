// In-memory real PostgreSQL (PGlite) proof of the account-outbox purge policy.
//
// The original 20261130120000 predicate purged every terminal row. The additive
// 20261130150000 migration must fix a database where the base migration is
// already applied: an old FAILED row (the only evidence a security notice was
// never delivered) must survive, while an old SENT row is still purged.
import { describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const BASE = readFileSync(
  fileURLToPath(new URL('../supabase/migrations/20261130120000_account_email_outbox.sql', import.meta.url)),
  'utf8'
);
const ADDITIVE = readFileSync(
  fileURLToPath(new URL('../supabase/migrations/20261130150000_account_email_outbox_purge_sent_only.sql', import.meta.url)),
  'utf8'
);

const U1 = '11111111-1111-4111-8111-111111111111';

describe('account outbox purge on PGlite', () => {
  it('keeps an old FAILED row after the additive migration upgrades an already-applied base', async () => {
    const db = new PGlite();
    try {
      await db.exec('CREATE SCHEMA IF NOT EXISTS auth');
      await db.exec('CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY, email text)');
      await db.exec(`INSERT INTO auth.users (id, email) VALUES ('${U1}', 'old@example.com')`);

      // Base migration alone: the original predicate deletes every terminal row.
      await db.exec(BASE);
      const insertOld = (key: string, status: string) =>
        db.query(
          `INSERT INTO public.account_email_outbox
             (user_id, recipient_email, subject, html_body, idempotency_key, status, terminal_at)
           VALUES ($1, 'old@example.com', 's', '<p>x</p>', $2, $3, now() - interval '30 days')`,
          [U1, key, status]
        );
      await insertOld('base-sent', 'SENT');
      await insertOld('base-failed', 'FAILED');
      const basePurge = await db.query<{ removed: number }>('SELECT public.purge_account_email_outbox(200) AS removed');
      expect(Number(basePurge.rows[0].removed)).toBe(2);

      // Upgrade an already-migrated database with the additive migration.
      await db.exec(ADDITIVE);
      await insertOld('keep-sent', 'SENT');
      await insertOld('keep-failed', 'FAILED');
      const upgradedPurge = await db.query<{ removed: number }>('SELECT public.purge_account_email_outbox(200) AS removed');
      expect(Number(upgradedPurge.rows[0].removed)).toBe(1);

      const left = await db.query<{ idempotency_key: string }>(
        'SELECT idempotency_key FROM public.account_email_outbox ORDER BY idempotency_key'
      );
      expect(left.rows.map((r) => r.idempotency_key)).toEqual(['keep-failed']);
    } finally {
      await db.close();
    }
  }, 30_000);
});
