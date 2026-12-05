// In-memory real PostgreSQL (PGlite) proof of the scan e-mail outbox retention (B-047).
//
// SENT rows older than 7 days are purged; FAILED rows are kept as evidence; a
// PROCESSING row whose lease expired more than 24h ago is reconciled to FAILED
// without being deleted or re-sent. The migration is applied twice to prove it
// is idempotent.
import { describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const MIGRATION = readFileSync(
  fileURLToPath(new URL('../supabase/migrations/20261205190000_scan_email_outbox_retention.sql', import.meta.url)),
  'utf8'
);

// Minimal copy of public.scan_email_outbox_ysql (no FKs, no external dependencies).
const TABLE = `
CREATE TABLE public.scan_email_outbox_ysql (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scan_id uuid,
  recipient_user_id uuid NOT NULL,
  recipient_email text NOT NULL,
  subject text NOT NULL,
  html_body text NOT NULL,
  status text NOT NULL DEFAULT 'PENDING',
  delivery_status text NOT NULL DEFAULT 'QUEUED',
  priority text NOT NULL DEFAULT 'NORMAL',
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  idempotency_key text NOT NULL UNIQUE,
  scheduled_at timestamptz NOT NULL DEFAULT now(),
  send_started_at timestamptz,
  provider_request_key text,
  provider_message_id text,
  lease_expires_at timestamptz,
  worker_id text,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);`;

const U1 = '11111111-1111-4111-8111-111111111111';

describe('scan email outbox retention on PGlite', () => {
  it('purges old SENT, keeps FAILED, reconciles expired PROCESSING without deleting it', async () => {
    const db = new PGlite();
    try {
      await db.exec(TABLE);
      await db.exec(MIGRATION);
      await db.exec(MIGRATION); // idempotency

      const insertSent = (key: string, status: string, sentAt: string) =>
        db.query(
          `INSERT INTO public.scan_email_outbox_ysql
             (recipient_user_id, recipient_email, subject, html_body, idempotency_key, status, sent_at)
           VALUES ($1, 'x@example.com', 's', '<p>x</p>', $2, $3, now() - $4::interval)`,
          [U1, key, status, sentAt]
        );

      await insertSent('sent-old', 'SENT', '8 days');
      await insertSent('sent-recent', 'SENT', '1 day');
      await insertSent('failed-old', 'FAILED', '60 days');
      await db.query(
        `INSERT INTO public.scan_email_outbox_ysql
           (recipient_user_id, recipient_email, subject, html_body, idempotency_key, status, lease_expires_at, worker_id)
         VALUES ($1, 'x@example.com', 's', '<p>x</p>', 'stale-lease', 'PROCESSING', now() - interval '2 days', 'w-old')`,
        [U1]
      );
      await db.query(
        `INSERT INTO public.scan_email_outbox_ysql
           (recipient_user_id, recipient_email, subject, html_body, idempotency_key, status, lease_expires_at)
         VALUES ($1, 'x@example.com', 's', '<p>x</p>', 'fresh-lease', 'PROCESSING', now() - interval '1 hour')`,
        [U1]
      );
      await db.query(
        `INSERT INTO public.scan_email_outbox_ysql
           (recipient_user_id, recipient_email, subject, html_body, idempotency_key, status, scheduled_at, created_at)
         VALUES ($1, 'x@example.com', 's', '<p>x</p>', 'pending-old', 'PENDING', now() - interval '30 days', now() - interval '30 days')`,
        [U1]
      );

      const res = await db.query<{ removed: number }>('SELECT public.purge_scan_email_outbox_ysql(200) AS removed');
      expect(Number(res.rows[0].removed)).toBe(1);

      const rows = await db.query<{ idempotency_key: string; status: string; delivery_status: string; last_error: string | null; lease_expires_at: unknown; worker_id: string | null }>(
        'SELECT idempotency_key, status, delivery_status, last_error, lease_expires_at, worker_id FROM public.scan_email_outbox_ysql ORDER BY idempotency_key'
      );
      const byKey = Object.fromEntries(rows.rows.map((r) => [r.idempotency_key, r]));

      expect(byKey['sent-old']).toBeUndefined();
      expect(byKey['sent-recent']?.status).toBe('SENT');
      expect(byKey['failed-old']?.status).toBe('FAILED');
      expect(byKey['pending-old']?.status).toBe('PENDING');
      expect(byKey['fresh-lease']?.status).toBe('PROCESSING');

      expect(byKey['stale-lease']?.status).toBe('FAILED');
      expect(byKey['stale-lease']?.last_error).toContain('B-047');
      expect(byKey['stale-lease']?.delivery_status).toBe('FAILED');
      expect(byKey['stale-lease']?.lease_expires_at).toBeNull();
      expect(byKey['stale-lease']?.worker_id).toBeNull();
    } finally {
      await db.close();
    }
  }, 30_000);
});
