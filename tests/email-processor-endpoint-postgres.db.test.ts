// Real-PostgreSQL test for the composed internal email processor endpoint.
//
// Gated like the other *.db.test.ts suites: skipped unless an isolated database
// is given. It imports the REAL route handler (no vi.mock of notifications), so
// POST/GET exercise the same Promise.all the Worker cron hits.
//
//   EMAIL_PROCESSOR_TEST_DATABASE_URL=postgres://... npm test -- email-processor-endpoint-postgres
//
// The database must be disposable: the suite creates auth.users, the account
// outbox and (for the second block) the scan outbox tables. Brevo is stubbed at
// the global fetch boundary, never by mocking the outbox module, so the whole
// scan/account -> brevo.ts -> HTTP cycle runs.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const DATABASE_URL = process.env.EMAIL_PROCESSOR_TEST_DATABASE_URL || '';
const ACCOUNT_MIGRATIONS = [
  fileURLToPath(new URL('../supabase/migrations/20261130120000_account_email_outbox.sql', import.meta.url)),
  fileURLToPath(new URL('../supabase/migrations/20261130140000_account_email_outbox_text_body.sql', import.meta.url)),
  fileURLToPath(new URL('../supabase/migrations/20261130150000_account_email_outbox_purge_sent_only.sql', import.meta.url))
];
const SCAN_MIGRATION = fileURLToPath(
  new URL('../yugabyte/migrations/20261003030000_scan_notifications_mentions_ysql.sql', import.meta.url)
);
const RELAY_MIGRATION = fileURLToPath(
  new URL('../supabase/migrations/20261201090000_chapter_email_relay.sql', import.meta.url)
);
const U1 = '11111111-1111-4111-8111-111111111111';
const env = { HYPERDRIVE: { connectionString: DATABASE_URL } };
const platform = { env };
const adminLocals = { user: { id: 'admin-1' }, role: 'ADMIN' } as any;
const suite = DATABASE_URL ? describe : describe.skip;

const event = (method: 'GET' | 'POST', search = '?limit=7', locals: any = adminLocals, platformOverride: any = platform) => ({
  request: new Request('https://nox.example/api/internal/email-processor' + search, { method }),
  url: new URL('https://nox.example/api/internal/email-processor' + search),
  locals,
  platform: platformOverride
});

let POST: any;
let GET: any;
let pool: pg.Pool;
let fetchMock: any;

beforeAll(async () => {
  process.env.BREVO_API_KEY = process.env.BREVO_API_KEY || 'test-brevo-key';
  process.env.BREVO_FROM_EMAIL = process.env.BREVO_FROM_EMAIL || 'noreply@example.test';
  // Stub only the network boundary; the real sendBrevoEmail() builds the request.
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ messageId: 'fake-msg' }), { status: 201 }));
  vi.stubGlobal('fetch', fetchMock);

  ({ POST, GET } = await import('../src/routes/api/internal/email-processor/+server'));

  pool = new pg.Pool({ connectionString: DATABASE_URL });
  await pool.query('CREATE SCHEMA IF NOT EXISTS auth');
  await pool.query('CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY, email text)');
  for (const migration of ACCOUNT_MIGRATIONS) await pool.query(readFileSync(migration, 'utf8'));
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await pool?.end();
});

beforeEach(async () => {
  await pool.query('DELETE FROM public.account_email_outbox');
  await pool.query(`INSERT INTO auth.users (id, email) VALUES ($1, 'old@example.com') ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email`, [U1]);
  await pool.query(
    `INSERT INTO public.account_email_outbox (user_id, recipient_email, subject, html_body, text_body, idempotency_key)
     VALUES ($1, 'old@example.com', 'Aviso', '<p>aviso</p>', 'aviso', 'acct-1')`,
    [U1]
  );
});

suite('email processor endpoint against isolated real PostgreSQL', () => {
  describe('deployment without the scan outbox schema (the reproduced 500)', () => {
    it('POST returns a non-2xx degraded status and still drains the account queue when the scan queue is absent', async () => {
      const before = await pool.query(`SELECT status FROM public.account_email_outbox WHERE idempotency_key = 'acct-1'`);
      expect(before.rows[0].status).toBe('PENDING');

      const res = await POST(event('POST') as any);
      const body = await res.json();

      expect(res.status).toBe(503);
      expect(body.ok).toBe(false);
      expect(body.scanOutbox.available).toBe(false);
      expect(body.scanOutbox.error).toBe('42883');
      expect(body.accountOutbox.sent).toBe(1);

      const after = await pool.query(`SELECT status, sent_at FROM public.account_email_outbox WHERE idempotency_key = 'acct-1'`);
      expect(after.rows[0].status).toBe('SENT');
      expect(after.rows[0].sent_at).not.toBeNull();
    });

    it('GET degrades the same way instead of 500', async () => {
      const res = await GET(event('GET') as any);
      const body = await res.json();
      expect(res.status).toBe(503);
      expect(body.ok).toBe(false);
      expect(body.scanOutbox.available).toBe(false);
      expect(body.accountOutbox.sent).toBe(1);
    });
  });

  describe('deployment with both outbox schemas', () => {
    beforeAll(async () => {
      await pool.query('CREATE TABLE IF NOT EXISTS public.members (id uuid PRIMARY KEY)');
      await pool.query('CREATE TABLE IF NOT EXISTS public.scans (id uuid PRIMARY KEY)');
      await pool.query(readFileSync(SCAN_MIGRATION, 'utf8'));
      // The endpoint now reads the chapter relay counts/health. Apply the
      // additive migration plus the minimal notifications table it extends.
      await pool.query(`CREATE TABLE IF NOT EXISTS public.notifications (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL,
        kind text NOT NULL DEFAULT 'system',
        body text NOT NULL DEFAULT '',
        href text NOT NULL DEFAULT '/',
        dedupe_key text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        title text,
        type text NOT NULL DEFAULT 'SYSTEM',
        entity_type text,
        entity_id text,
        priority text NOT NULL DEFAULT 'NORMAL',
        scan_id uuid,
        context text,
        actor_user_id uuid,
        read_at timestamptz,
        UNIQUE(user_id, dedupe_key)
      )`);
      await pool.query(readFileSync(RELAY_MIGRATION, 'utf8'));
    });

    beforeEach(async () => {
      await pool.query('DELETE FROM public.scan_email_outbox_ysql');
      await pool.query('INSERT INTO public.members (id) VALUES ($1) ON CONFLICT (id) DO NOTHING', [U1]);
      await pool.query(
        `INSERT INTO public.scan_email_outbox_ysql (recipient_user_id, recipient_email, subject, html_body, idempotency_key)
         VALUES ($1, 'scan@example.com', 'Scan', '<p>scan</p>', 'scan-1')`,
        [U1]
      );
    });

    it('POST drains both queues and reports the scan queue as available', async () => {
      const res = await POST(event('POST') as any);
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.scanOutbox.available).toBe(true);
      expect(body.processed).toBe(1);
      expect(body.sent).toBe(1);
      expect(body.accountOutbox.sent).toBe(1);

      const scan = await pool.query(`SELECT status, provider_message_id FROM public.scan_email_outbox_ysql WHERE idempotency_key = 'scan-1'`);
      expect(scan.rows[0].status).toBe('SENT');
      expect(scan.rows[0].provider_message_id).toBe('fake-msg');
    });

    it('is idempotent for a replay: a second POST claims nothing new', async () => {
      await POST(event('POST') as any);
      const body = await (await POST(event('POST') as any)).json();
      expect(body.processed).toBe(0);
      expect(body.accountOutbox.claimed).toBe(0);
    });

    it('never requeues an uncertain scan row: it stays untouched and is only counted as waiting', async () => {
      await pool.query(
        `INSERT INTO public.scan_email_outbox_ysql
           (recipient_user_id, recipient_email, subject, html_body, idempotency_key, status, delivery_status, send_started_at, lease_expires_at)
         VALUES ($1, 'uncertain@example.com', 'S', '<p>x</p>', 'uncertain-1', 'PROCESSING', 'DELIVERY_UNCERTAIN', now() - interval '6 minutes', now() - interval '1 minute')`,
        [U1]
      );

      const res = await POST(event('POST') as any);
      const body = await res.json();

      expect(res.status).toBe(503);
      expect(body.ok).toBe(false);
      expect(body.reconciliation).toMatchObject({ reconciled: 0, retried: 0, waiting: 1 });

      const row = await pool.query(`SELECT status, delivery_status, send_started_at FROM public.scan_email_outbox_ysql WHERE idempotency_key = 'uncertain-1'`);
      expect(row.rows[0].status).toBe('PROCESSING');
      expect(row.rows[0].delivery_status).toBe('DELIVERY_UNCERTAIN');
      expect(row.rows[0].send_started_at).not.toBeNull();
    });

    it('does not re-send a PROCESSING row requested by id', async () => {
      await pool.query(`DELETE FROM public.account_email_outbox`);
      const { rows } = await pool.query(
        `INSERT INTO public.scan_email_outbox_ysql
           (recipient_user_id, recipient_email, subject, html_body, idempotency_key, status, send_started_at, lease_expires_at)
         VALUES ($1, 'inflight@example.com', 'S', '<p>x</p>', 'inflight-1', 'PROCESSING', now(), now() + interval '5 minutes')
         RETURNING id`,
        [U1]
      );
      const id = rows[0].id;
      fetchMock.mockClear();

      const res = await POST(event('POST', `?limit=7&id=${id}`) as any);
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.processed).toBe(0);
      expect(body.sent).toBe(0);
      // The provider was never called for the in-flight row.
      expect(fetchMock).not.toHaveBeenCalled();
      const after = await pool.query(`SELECT status FROM public.scan_email_outbox_ysql WHERE id = $1`, [id]);
      expect(after.rows[0].status).toBe('PROCESSING');
    });

    it('keeps a FAILED account row past retention and stays degraded on rounds N and N+1', async () => {
      await pool.query(
        `INSERT INTO public.account_email_outbox
           (user_id, recipient_email, subject, html_body, idempotency_key, status, terminal_at)
         VALUES ($1, 'old@example.com', 'S', '<p>x</p>', 'failed-old', 'FAILED', now() - interval '8 days')`,
        [U1]
      );

      const first = await POST(event('POST') as any);
      const firstBody = await first.json();
      expect(first.status).toBe(503);
      expect(firstBody.outstandingFailures.account).toBeGreaterThanOrEqual(1);

      const second = await POST(event('POST') as any);
      const secondBody = await second.json();
      expect(second.status).toBe(503);
      expect(secondBody.outstandingFailures.account).toBeGreaterThanOrEqual(1);

      const kept = await pool.query(`SELECT status FROM public.account_email_outbox WHERE idempotency_key = 'failed-old'`);
      expect(kept.rows).toHaveLength(1);
      expect(kept.rows[0].status).toBe('FAILED');
    });

    it('signals terminal scan failures as a count only', async () => {
      await pool.query(`DELETE FROM public.account_email_outbox`);
      await pool.query(
        `INSERT INTO public.scan_email_outbox_ysql
           (recipient_user_id, recipient_email, subject, html_body, idempotency_key, status)
         VALUES ($1, 'scanfail@example.com', 'S', '<p>x</p>', 'scan-failed-1', 'FAILED')`,
        [U1]
      );

      const res = await POST(event('POST') as any);
      const body = await res.json();

      expect(res.status).toBe(503);
      expect(body.outstandingFailures.scan).toBe(1);
      // Counts only: no recipient address is exposed.
      expect(JSON.stringify(body)).not.toContain('@');
    });

    it('returns 503 in the SAME POST when the scan drain creates a terminal FAILED row (Brevo 400)', async () => {
      await pool.query(`DELETE FROM public.account_email_outbox`);
      await pool.query(`DELETE FROM public.scan_email_outbox_ysql`);
      await pool.query(
        `INSERT INTO public.scan_email_outbox_ysql
           (recipient_user_id, recipient_email, subject, html_body, idempotency_key)
         VALUES ($1, 'reject@example.com', 'S', '<p>x</p>', 'scan-400')`,
        [U1]
      );
      // 400 is a permanent rejection in brevo.ts (isPermanentFailure → FAILED).
      fetchMock.mockImplementationOnce(async () => new Response('{}', { status: 400 }));

      const res = await POST(event('POST') as any);
      const body = await res.json();

      expect(res.status).toBe(503);
      expect(body.outstandingFailures.scan).toBe(1);
      expect(body.details).toEqual([expect.objectContaining({ status: 'FAILED' })]);
      const row = await pool.query(`SELECT status FROM public.scan_email_outbox_ysql WHERE idempotency_key = 'scan-400'`);
      expect(row.rows[0].status).toBe('FAILED');
    });

    it('does not treat a transient scan retry as terminal (Brevo 500 → PENDING → 200)', async () => {
      await pool.query(`DELETE FROM public.account_email_outbox`);
      await pool.query(`DELETE FROM public.scan_email_outbox_ysql`);
      await pool.query(
        `INSERT INTO public.scan_email_outbox_ysql
           (recipient_user_id, recipient_email, subject, html_body, idempotency_key)
         VALUES ($1, 'retry@example.com', 'S', '<p>x</p>', 'scan-500')`,
        [U1]
      );
      fetchMock.mockImplementationOnce(async () => new Response('{}', { status: 500 }));

      const res = await POST(event('POST') as any);
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.outstandingFailures.scan).toBe(0);
      expect(body.details).toEqual([expect.objectContaining({ status: 'RETRYING' })]);
      const row = await pool.query(`SELECT status FROM public.scan_email_outbox_ysql WHERE idempotency_key = 'scan-500'`);
      expect(row.rows[0].status).toBe('PENDING');
    });
  });

  describe('authorization (fail closed)', () => {
    it('rejects an unauthenticated caller with 401 and touches no queue', async () => {
      await expect(POST(event('POST', '?limit=7', {} as any) as any)).rejects.toMatchObject({ status: 401 });
      const row = await pool.query(`SELECT status FROM public.account_email_outbox WHERE idempotency_key = 'acct-1'`);
      expect(row.rows[0].status).toBe('PENDING');
    });
  });
});
