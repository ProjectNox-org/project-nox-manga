// Runs with no external database: PGlite is the same PostgreSQL engine the repo
// already uses in tests/recovery-fingerprint-pglite.test.ts.
//
// Honest limitation: PGlite is a single connection, so real row-level
// concurrency (two workers racing on SKIP LOCKED) cannot be exercised here. The
// index shape and the claim ordering are asserted; the two-connection race is
// covered by tests/account-email-outbox-pipeline.db.test.ts against real
// PostgreSQL.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

const MIGRATIONS = [
  fileURLToPath(new URL('../supabase/migrations/20261130120000_account_email_outbox.sql', import.meta.url)),
  fileURLToPath(new URL('../yugabyte/migrations/20261130120000_account_email_outbox.sql', import.meta.url))
];

const TEXT_MIGRATIONS = [
  fileURLToPath(new URL('../supabase/migrations/20261130140000_account_email_outbox_text_body.sql', import.meta.url)),
  fileURLToPath(new URL('../yugabyte/migrations/20261130140000_account_email_outbox_text_body.sql', import.meta.url))
];

const U1 = '11111111-1111-4111-8111-111111111111';

type ClaimRow = { id: string; attempts: number; lease_version: number; text_body: string | null };

const bootstrap = async () => {
  const db = new PGlite();
  await db.exec(`CREATE SCHEMA auth;
    CREATE TABLE auth.users (id uuid PRIMARY KEY, email text, updated_at timestamptz DEFAULT now());
    INSERT INTO auth.users (id, email) VALUES ('${U1}', 'old@example.com');`);
  return db;
};

const insertPending = (
  db: PGlite,
  key: string,
  opts: { status?: string; attempts?: number; scheduledAt?: string; createdAt?: string } = {}
) =>
  db.query(
    `INSERT INTO public.account_email_outbox
       (user_id, recipient_email, subject, html_body, idempotency_key, status, attempts, scheduled_at, created_at)
     VALUES ($1,'old@example.com','s','<p>x</p>',$2,$3,$4,$5,$6)`,
    [
      U1,
      key,
      opts.status ?? 'PENDING',
      opts.attempts ?? 0,
      opts.scheduledAt ?? new Date().toISOString(),
      opts.createdAt ?? new Date().toISOString()
    ]
  );

describe.each(MIGRATIONS)('account_email_outbox migration: %s', (migrationPath) => {
  let db: PGlite;
  beforeAll(async () => {
    db = await bootstrap();
    await db.exec(readFileSync(migrationPath, 'utf8'));
  });
  afterAll(async () => {
    await db.close();
  });
  // Order independence: every case starts from an empty table, so the suite
  // cannot depend on the order vitest happens to run it in.
  beforeEach(async () => {
    if (!db) return;
    await db.query('DELETE FROM public.account_email_outbox');
  });

  it('is idempotent: re-applying the migration keeps the table and its data', async () => {
    await insertPending(db, 'kept');
    await db.exec(readFileSync(migrationPath, 'utf8'));
    const { rows } = await db.query<{ c: number }>(`SELECT count(*)::int AS c FROM public.account_email_outbox`);
    expect(rows[0].c).toBe(1);
  });

  it('creates the two claim indexes plus the purge index', async () => {
    const { rows } = await db.query(
      `SELECT indexname FROM pg_indexes WHERE schemaname='public' AND tablename='account_email_outbox' ORDER BY indexname`
    );
    const names = rows.map((r: any) => r.indexname);
    expect(names).toEqual(
      expect.arrayContaining(['account_email_outbox_due_idx', 'account_email_outbox_lease_idx', 'account_email_outbox_terminal_idx'])
    );
  });

  it('claims in scheduled_at order and honours the limit', async () => {
    await insertPending(db, 'third', { scheduledAt: '2026-01-03T00:00:00Z', createdAt: '2026-01-03T00:00:00Z' });
    await insertPending(db, 'first', { scheduledAt: '2026-01-01T00:00:00Z', createdAt: '2026-01-01T00:00:00Z' });
    await insertPending(db, 'second', { scheduledAt: '2026-01-02T00:00:00Z', createdAt: '2026-01-02T00:00:00Z' });

    const claimed = (await db.query<{ id: string }>(`SELECT id FROM public.claim_account_email_outbox(2,'w0',60)`)).rows;
    expect(claimed).toHaveLength(2);
    const { rows } = await db.query(
      `SELECT idempotency_key FROM public.account_email_outbox WHERE status='PROCESSING' ORDER BY scheduled_at`
    );
    expect(rows.map((r: any) => r.idempotency_key)).toEqual(['first', 'second']);
  });

  it('increments attempts on claim and not on completion', async () => {
    await insertPending(db, 'claim-once');

    const claimed = (await db.query<ClaimRow>(`SELECT * FROM public.claim_account_email_outbox(10,'w1',60)`)).rows;
    expect(claimed).toHaveLength(1);
    expect(Number(claimed[0].attempts)).toBe(1);
    expect(Number(claimed[0].lease_version)).toBe(1);

    const again = (await db.query<ClaimRow>(`SELECT * FROM public.claim_account_email_outbox(10,'w2',60)`)).rows;
    expect(again).toHaveLength(0); // live lease is not stealable

    await db.query(
      `UPDATE public.account_email_outbox SET status='PENDING', scheduled_at=now()+(($2::int || ' seconds')::interval), lease_expires_at=NULL WHERE id=$1`,
      [claimed[0].id, 60]
    );
    const { rows } = await db.query<{ status: string; attempts: number }>(`SELECT status, attempts FROM public.account_email_outbox WHERE id=$1`, [claimed[0].id]);
    expect(rows[0].status).toBe('PENDING');
    expect(Number(rows[0].attempts)).toBe(1); // a failed round does not consume budget twice
  });

  it('discards a completion whose lease was superseded', async () => {
    await insertPending(db, 'fence');
    const row = (await db.query<ClaimRow>(`SELECT * FROM public.claim_account_email_outbox(10,'w1',60)`)).rows[0];

    const stale = await db.query(
      `UPDATE public.account_email_outbox SET status='SENT', terminal_at=now(), lease_expires_at=NULL
        WHERE id=$1 AND lease_version=$2 AND status='PROCESSING'`,
      [row.id, Number(row.lease_version) - 1]
    );
    expect(stale.rows).toHaveLength(0);
    expect((await db.query<{ status: string }>(`SELECT status FROM public.account_email_outbox WHERE id=$1`, [row.id])).rows[0].status).toBe('PROCESSING');

    const current = await db.query(
      `UPDATE public.account_email_outbox SET status='SENT', terminal_at=now(), lease_expires_at=NULL
        WHERE id=$1 AND lease_version=$2 AND status='PROCESSING' RETURNING id`,
      [row.id, row.lease_version]
    );
    expect(current.rows).toHaveLength(1);
  });

  it('reclaims an expired lease and fails an expired lease at the ceiling', async () => {
    await insertPending(db, 'expired', { status: 'PROCESSING', attempts: 2 });
    await db.query(`UPDATE public.account_email_outbox SET lease_expires_at = now() - interval '5 minutes', lease_version = 7 WHERE idempotency_key='expired'`);
    const reclaimed = (await db.query<ClaimRow>(`SELECT * FROM public.claim_account_email_outbox(10,'w3',60)`)).rows;
    expect(reclaimed).toHaveLength(1);
    expect(Number(reclaimed[0].lease_version)).toBe(8);
    expect(Number(reclaimed[0].attempts)).toBe(3);

    await db.query(`DELETE FROM public.account_email_outbox`);
    await insertPending(db, 'maxed', { status: 'PROCESSING', attempts: 5 });
    await db.query(`UPDATE public.account_email_outbox SET lease_expires_at = now() - interval '5 minutes' WHERE idempotency_key='maxed'`);
    const none = (await db.query<ClaimRow>(`SELECT * FROM public.claim_account_email_outbox(10,'w4',60)`)).rows;
    expect(none).toHaveLength(0);
    const maxed = (await db.query<{ status: string; t: boolean }>(`SELECT status, terminal_at IS NOT NULL AS t FROM public.account_email_outbox WHERE idempotency_key='maxed'`)).rows[0];
    expect(maxed.status).toBe('FAILED');
    expect(maxed.t).toBe(true);
  });

  it('purges terminal rows after 7 days and never purges non-terminal ones', async () => {
    await insertPending(db, 'old_terminal', { status: 'SENT' });
    await insertPending(db, 'recent_terminal', { status: 'FAILED' });
    await insertPending(db, 'old_pending', { scheduledAt: '2026-01-01T00:00:00Z' });
    await db.query(`UPDATE public.account_email_outbox SET created_at = now() - interval '90 days' WHERE idempotency_key IN ('old_pending','old_terminal')`);
    await db.query(`UPDATE public.account_email_outbox SET terminal_at = now() - interval '8 days' WHERE idempotency_key='old_terminal'`);
    await db.query(`UPDATE public.account_email_outbox SET terminal_at = now() - interval '1 day' WHERE idempotency_key='recent_terminal'`);

    const removed = Number((await db.query<{ removed: number }>(`SELECT public.purge_account_email_outbox(500) AS removed`)).rows[0].removed);
    expect(removed).toBe(1);
    const left = (await db.query(`SELECT idempotency_key FROM public.account_email_outbox ORDER BY idempotency_key`)).rows.map((r: any) => r.idempotency_key);
    expect(left).toEqual(['old_pending', 'recent_terminal']);
  });

  it('rejects an oversized html_body and an oversized last_error', async () => {
    await expect(
      db.query(`INSERT INTO public.account_email_outbox (user_id,recipient_email,subject,html_body,idempotency_key) VALUES ($1,'a@b','s',$2,'big')`, [U1, 'x'.repeat(2100)])
    ).rejects.toThrow();
    await expect(
      db.query(`INSERT INTO public.account_email_outbox (user_id,recipient_email,subject,html_body,idempotency_key,last_error) VALUES ($1,'a@b','s','<p>x</p>','err',$2)`, [U1, 'x'.repeat(400)])
    ).rejects.toThrow();
    await expect(insertPending(db, 'k')).resolves.toBeDefined();
  });

  it('rejects a duplicate idempotency_key', async () => {
    await insertPending(db, 'dupe');
    await expect(insertPending(db, 'dupe')).rejects.toThrow();
    const { rows } = await db.query<{ c: number }>(`SELECT count(*)::int AS c FROM public.account_email_outbox`);
    expect(rows[0].c).toBe(1);
  });

  it('drops the notice when the account is deleted (FK cascade)', async () => {
    await insertPending(db, 'cascade');
    await db.query(`DELETE FROM auth.users WHERE id=$1`, [U1]);
    expect((await db.query<{ c: number }>(`SELECT count(*)::int AS c FROM public.account_email_outbox`)).rows[0].c).toBe(0);
    await db.query(`INSERT INTO auth.users (id,email) VALUES ($1,'old@example.com')`, [U1]);
  });
});

// The text_body migration is additive and depends on the base table, so each
// case applies base then text. Only the text migration is re-applied for the
// idempotency case: re-running the base file after this one would try to
// restore the old claim signature and is not how migrations are ordered.
describe.each(
  MIGRATIONS.map((basePath, index) => ({ basePath, textPath: TEXT_MIGRATIONS[index] }))
)('account_email_outbox text_body migration: $textPath', ({ basePath, textPath }) => {
  let db: PGlite;
  beforeAll(async () => {
    db = await bootstrap();
    await db.exec(readFileSync(basePath, 'utf8'));
    await db.exec(readFileSync(textPath, 'utf8'));
  });
  afterAll(async () => {
    await db.close();
  });
  beforeEach(async () => {
    if (!db) return;
    await db.query('DELETE FROM public.account_email_outbox');
  });

  it('adds a nullable text_body column for pre-existing rows', async () => {
    const { rows } = await db.query<{ is_nullable: string; data_type: string }>(
      `SELECT is_nullable, data_type FROM information_schema.columns
        WHERE table_schema='public' AND table_name='account_email_outbox' AND column_name='text_body'`
    );
    expect(rows).toEqual([{ is_nullable: 'YES', data_type: 'text' }]);
  });

  it('keeps legacy NULL text_body rows claimable and returns NULL', async () => {
    await insertPending(db, 'legacy');
    const claimed = (await db.query<ClaimRow>(`SELECT * FROM public.claim_account_email_outbox(10,'w0',60)`)).rows;
    expect(claimed).toHaveLength(1);
    expect(claimed[0].text_body).toBeNull();
    expect((await db.query<{ html_body: string }>(`SELECT html_body FROM public.account_email_outbox`)).rows[0].html_body).toBe('<p>x</p>');
  });

  it('stores and returns the text part', async () => {
    await db.query(
      `INSERT INTO public.account_email_outbox (user_id, recipient_email, subject, html_body, text_body, idempotency_key)
       VALUES ($1,'old@example.com','s','<p>x</p>','plain text','with-text')`,
      [U1]
    );
    const claimed = (await db.query<ClaimRow>(`SELECT * FROM public.claim_account_email_outbox(10,'w0',60)`)).rows;
    expect(claimed).toHaveLength(1);
    expect(claimed[0].text_body).toBe('plain text');
  });

  it('rejects an oversized text_body', async () => {
    await expect(
      db.query(
        `INSERT INTO public.account_email_outbox (user_id,recipient_email,subject,html_body,text_body,idempotency_key)
         VALUES ($1,'a@b','s','<p>x</p>',$2,'big-text')`,
        [U1, 'x'.repeat(2100)]
      )
    ).rejects.toThrow();
  });

  it('is idempotent: re-applying keeps the column and the data', async () => {
    await db.query(
      `INSERT INTO public.account_email_outbox (user_id, recipient_email, subject, html_body, text_body, idempotency_key)
       VALUES ($1,'old@example.com','s','<p>x</p>','plain text','kept-text')`,
      [U1]
    );
    await db.exec(readFileSync(textPath, 'utf8'));
    const { rows } = await db.query<{ c: number; text_body: string }>(
      `SELECT count(*)::int AS c, min(text_body) AS text_body FROM public.account_email_outbox`
    );
    expect(rows[0]).toEqual({ c: 1, text_body: 'plain text' });
  });
});
