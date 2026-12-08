// Real-PostgreSQL pipeline test, same gating convention as
// tests/email-change-atomicity.db.test.ts: skipped unless a database is given.
//   EMAIL_CHANGE_TEST_DATABASE_URL=postgres://... npm test -- account-email-outbox-pipeline
//
// NOT WIRED TO PRODUCTION: this exercises the module in isolation; no route and
// no service imports it yet. The database must be disposable - the suite
// creates public.account_email_outbox and truncates it between cases.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const sent: any[] = [];
vi.mock('../src/lib/server/brevo', () => ({
  sendBrevoEmail: async (params: any) => {
    sent.push(params);
    return { success: true, status: 201, provider: 'brevo', messageId: 'mock-brevo-id' };
  },
  getBrevoAccountQuota: async () => ({
    ok: true,
    credits: null,
    planType: 'mock',
    resetWindowUtc: '00:00 UTC (21:00 BRT)',
    checkedAt: new Date().toISOString()
  }),
  clearBrevoQuotaCache: () => {}
}));
vi.mock('../src/lib/server/providers/resend', () => ({
  sendResendEmail: async (params: any) => {
    sent.push(params);
    return { success: true, status: 200, provider: 'resend', messageId: 'mock-resend-id' };
  },
  getResendAccountHealth: async () => ({
    ok: true,
    configured: true,
    domainVerified: true,
    region: 'sa-east-1',
    dailyQuotaUsed: null,
    monthlyQuotaUsed: null,
    rateLimitRemaining: null,
    checkedAt: new Date().toISOString()
  }),
  clearResendHealthCache: () => {}
}));

import { withPostgresTransaction } from '../src/lib/server/postgres';
import {
  claimAccountEmailOutbox,
  completeAccountEmailOutbox,
  enqueueAccountEmailNotice,
  processAccountEmailOutbox,
  purgeAccountEmailOutbox
} from '../src/lib/server/account-email-outbox';

const DATABASE_URL = process.env.EMAIL_CHANGE_TEST_DATABASE_URL || '';
const BASE_MIGRATION = fileURLToPath(new URL('../supabase/migrations/20261130120000_account_email_outbox.sql', import.meta.url));
const ADDITIVE_PURGE_MIGRATION = fileURLToPath(
  new URL('../supabase/migrations/20261130150000_account_email_outbox_purge_sent_only.sql', import.meta.url)
);
const MIGRATIONS = [
  BASE_MIGRATION,
  fileURLToPath(new URL('../supabase/migrations/20261130140000_account_email_outbox_text_body.sql', import.meta.url)),
  ADDITIVE_PURGE_MIGRATION
];
const U1 = '11111111-1111-4111-8111-111111111111';
const env = DATABASE_URL ? { HYPERDRIVE: { connectionString: DATABASE_URL } } : undefined;
const suite = DATABASE_URL ? describe : describe.skip;

const enqueue = (fingerprint = 'fp') =>
  withPostgresTransaction(env, (client) =>
    enqueueAccountEmailNotice(client, { userId: U1, oldEmail: 'old@example.com', newEmail: 'new@example.com', fingerprint })
  );

suite('account email outbox against isolated real PostgreSQL', () => {
  let pool: pg.Pool;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL });
    await pool.query('CREATE SCHEMA IF NOT EXISTS auth');
    await pool.query('CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY, email text)');
    for (const migration of MIGRATIONS) await pool.query(readFileSync(migration, 'utf8'));
  });

  afterAll(async () => {
    await pool?.end();
  });

  beforeEach(async () => {
    sent.length = 0;
    await pool.query('DELETE FROM public.account_email_outbox');
    await pool.query(`INSERT INTO auth.users (id, email) VALUES ($1, 'old@example.com') ON CONFLICT (id) DO NOTHING`, [U1]);
  });

  it('enqueues on the caller transaction and survives a replay without duplicating', async () => {
    const first = await enqueue();
    const replay = await enqueue();
    expect(first).toBe(true);
    expect(replay).toBe(false);
    const { rows } = await pool.query('SELECT recipient_email, html_body, text_body, status FROM public.account_email_outbox');
    expect(rows).toHaveLength(1);
    expect(rows[0].recipient_email).toBe('old@example.com');
    expect(rows[0].html_body).not.toContain('new@example.com');
    expect(rows[0].text_body).toContain('n***@example.com');
    expect(rows[0].text_body).not.toContain('new@example.com');
  });

  it('rolls the notice back with the e-mail swap transaction', async () => {
    await expect(
      withPostgresTransaction(env, async (client) => {
        await enqueueAccountEmailNotice(client, { userId: U1, oldEmail: 'old@example.com', newEmail: 'new@example.com', fingerprint: 'boom' });
        throw new Error('swap_failed');
      })
    ).rejects.toThrow('swap_failed');
    const { rows } = await pool.query('SELECT count(*)::int AS c FROM public.account_email_outbox');
    expect(rows[0].c).toBe(0);
  });

  it('claims, sends and completes, then discards a superseded completion', async () => {
    await enqueue();

    const stats = await processAccountEmailOutbox({ env, workerId: 'w1', limit: 5 });
    expect(stats).toMatchObject({ claimed: 1, sent: 1, retried: 0, failed: 0 });
    expect(sent[0].customHeaders['X-Provider-Request-Key']).toMatch(/^[0-9a-f-]+:1$/);
    expect(sent[0].htmlContent).toContain('n***@example.com');
    expect(sent[0].textContent).toContain('n***@example.com');

    const { rows } = await pool.query('SELECT id, status, attempts, terminal_at FROM public.account_email_outbox');
    expect(rows[0].status).toBe('SENT');
    expect(rows[0].attempts).toBe(1);
    expect(rows[0].terminal_at).not.toBeNull();

    expect(await claimAccountEmailOutbox(env, 5, 'w2')).toHaveLength(0);
    expect(await completeAccountEmailOutbox(env, { id: rows[0].id, leaseVersion: 1, status: 'FAILED' })).toBe(false);
  });

  it('reschedules a PENDING retry even when the caller passes no delay', async () => {
    await enqueue();
    const [row] = await claimAccountEmailOutbox(env, 5, 'w1');
    expect(await completeAccountEmailOutbox(env, { id: row.id, leaseVersion: row.lease_version, status: 'PENDING', error: 'transient' })).toBe(true);
    const { rows } = await pool.query('SELECT status, scheduled_at, lease_expires_at FROM public.account_email_outbox');
    expect(rows[0].status).toBe('PENDING');
    expect(rows[0].scheduled_at).not.toBeNull();
    expect(rows[0].lease_expires_at).toBeNull();
  });

  it('hands a row to exactly one of two racing claimers (SKIP LOCKED)', async () => {
    await enqueue('a');
    await enqueue('b');

    const [a, b] = [await pool.connect(), await pool.connect()];
    try {
      await a.query('BEGIN');
      await b.query('BEGIN');
      const ra = (await a.query(`SELECT id FROM public.claim_account_email_outbox(1,'wa',60)`)).rows;
      const rb = (await b.query(`SELECT id FROM public.claim_account_email_outbox(1,'wb',60)`)).rows;
      expect(ra).toHaveLength(1);
      expect(rb).toHaveLength(1);
      expect(ra[0].id).not.toBe(rb[0].id);
    } finally {
      await a.query('ROLLBACK').catch(() => {});
      await b.query('ROLLBACK').catch(() => {});
      a.release();
      b.release();
    }

    const { rows } = await pool.query(`SELECT count(*)::int AS c FROM public.account_email_outbox WHERE status='PROCESSING'`);
    expect(rows[0].c).toBe(0); // both claims rolled back
  });

  it('purges only delivered rows past retention and keeps FAILED visible', async () => {
    await pool.query(`INSERT INTO public.account_email_outbox (user_id, recipient_email, subject, html_body, idempotency_key, status, terminal_at, created_at)
      VALUES ($1,'a@b','s','<p>x</p>','old',      'SENT',  now() - interval '8 days', now() - interval '9 days'),
             ($1,'a@b','s','<p>x</p>','failedOld','FAILED', now() - interval '8 days', now() - interval '9 days'),
             ($1,'a@b','s','<p>x</p>','pend',     'PENDING', NULL,                    now() - interval '90 days')`, [U1]);
    expect(await purgeAccountEmailOutbox(env, 500)).toBe(1);
    const left = (await pool.query('SELECT idempotency_key FROM public.account_email_outbox ORDER BY idempotency_key')).rows.map((r: any) => r.idempotency_key);
    // FAILED is retained even past retention: it is the only evidence of a
    // security notice that was never delivered.
    expect(left).toEqual(['failedOld', 'pend']);
  });

  it('the additive migration corrects an already-applied base purge predicate', async () => {
    const purgeFn = readFileSync(BASE_MIGRATION, 'utf8').match(/CREATE OR REPLACE FUNCTION public\.purge_account_email_outbox[\s\S]*?\$fn\$;/)?.[0];
    expect(purgeFn).toBeTruthy();

    // Simulate a database where only the base (original) migration was applied.
    await pool.query(purgeFn!);
    await pool.query(`INSERT INTO public.account_email_outbox (user_id, recipient_email, subject, html_body, idempotency_key, status, terminal_at)
      VALUES ($1,'a@b','s','<p>x</p>','pre-sent','SENT', now() - interval '8 days'),
             ($1,'a@b','s','<p>x</p>','pre-failed','FAILED', now() - interval '8 days')`, [U1]);
    expect(await purgeAccountEmailOutbox(env, 500)).toBe(2);

    // Apply the additive migration on top, as an upgrade to an existing DB.
    await pool.query(readFileSync(ADDITIVE_PURGE_MIGRATION, 'utf8'));
    await pool.query(`INSERT INTO public.account_email_outbox (user_id, recipient_email, subject, html_body, idempotency_key, status, terminal_at)
      VALUES ($1,'a@b','s','<p>x</p>','post-sent','SENT', now() - interval '8 days'),
             ($1,'a@b','s','<p>x</p>','post-failed','FAILED', now() - interval '8 days')`, [U1]);
    expect(await purgeAccountEmailOutbox(env, 500)).toBe(1);
    const left = (await pool.query('SELECT idempotency_key FROM public.account_email_outbox ORDER BY idempotency_key')).rows.map((r: any) => r.idempotency_key);
    expect(left).toEqual(['post-failed']);
  });

  it('reclaims an expired lease from a crashed worker and finishes the send', async () => {
    await enqueue();
    const [row] = await claimAccountEmailOutbox(env, 5, 'crashed', 30);
    await pool.query(`UPDATE public.account_email_outbox SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [row.id]);

    const stats = await processAccountEmailOutbox({ env, workerId: 'recover', limit: 5 });
    expect(stats).toMatchObject({ claimed: 1, sent: 1 });
    const { rows } = await pool.query('SELECT status, attempts FROM public.account_email_outbox WHERE id = $1', [row.id]);
    expect(rows[0]).toMatchObject({ status: 'SENT', attempts: 2 });
  });

  it('terminalizes an expired lease that already reached the attempt ceiling', async () => {
    await enqueue();
    const [row] = await claimAccountEmailOutbox(env, 5, 'crashed', 30);
    await pool.query(`UPDATE public.account_email_outbox SET lease_expires_at = now() - interval '1 second', attempts = 5 WHERE id = $1`, [row.id]);

    expect(await claimAccountEmailOutbox(env, 5, 'next')).toHaveLength(0);
    const { rows } = await pool.query('SELECT status, terminal_at FROM public.account_email_outbox WHERE id = $1', [row.id]);
    expect(rows[0].status).toBe('FAILED');
    expect(rows[0].terminal_at).not.toBeNull();
  });

  it('delivers a legacy row with NULL text_body as HTML-only', async () => {
    await pool.query(
      `INSERT INTO public.account_email_outbox (user_id, recipient_email, subject, html_body, idempotency_key)
       VALUES ($1,'old@example.com','s','<p>x</p>','legacy-null')`,
      [U1]
    );
    const stats = await processAccountEmailOutbox({ env, workerId: 'w1', limit: 5 });
    expect(stats).toMatchObject({ claimed: 1, sent: 1 });
    expect(sent[0].htmlContent).toBe('<p>x</p>');
    expect(sent[0].textContent).toBeUndefined();
  });

  it('keeps the text part across a retry', async () => {
    await enqueue();
    const retrySent: any[] = [];
    const transient = async (params: any) => {
      retrySent.push(params);
      return { success: false, status: 500, error: 'transient' };
    };
    await processAccountEmailOutbox({ env, workerId: 'w1', limit: 5, send: transient });
    await pool.query('UPDATE public.account_email_outbox SET scheduled_at = now()');
    await processAccountEmailOutbox({
      env,
      workerId: 'w2',
      limit: 5,
      send: async (params: any) => {
        retrySent.push(params);
        return { success: true, status: 201 };
      }
    });
    expect(retrySent).toHaveLength(2);
    expect(retrySent[1].textContent).toContain('n***@example.com');
  });

  it('backs off a transient provider failure without losing the row', async () => {
    await enqueue();
    const stats = await processAccountEmailOutbox({
      env,
      workerId: 'w1',
      limit: 5,
      send: async () => ({ success: false, status: 429, error: 'rate_limited', isRateLimit: true })
    });
    expect(stats).toMatchObject({ claimed: 1, retried: 1, failed: 0 });
    const { rows } = await pool.query('SELECT status, last_error, scheduled_at FROM public.account_email_outbox');
    expect(rows[0].status).toBe('PENDING');
    expect(rows[0].last_error).toBe('rate_limited');
    expect(new Date(rows[0].scheduled_at).getTime()).toBeGreaterThan(Date.now());
  });

  it('fails a permanent provider rejection immediately', async () => {
    await enqueue();
    const stats = await processAccountEmailOutbox({
      env,
      workerId: 'w1',
      limit: 5,
      send: async () => ({ success: false, status: 400, error: 'bad_address', isPermanentFailure: true })
    });
    expect(stats).toMatchObject({ claimed: 1, failed: 1, retried: 0 });
    const { rows } = await pool.query('SELECT status, terminal_at FROM public.account_email_outbox');
    expect(rows[0].status).toBe('FAILED');
    expect(rows[0].terminal_at).not.toBeNull();
  });

  it('gives up after exactly five delivery attempts', async () => {
    await enqueue();
    const transient = async () => ({ success: false, status: 500, error: 'transient' });
    for (let i = 0; i < 5; i++) {
      const stats = await processAccountEmailOutbox({ env, workerId: `w${i}`, limit: 5, send: transient });
      expect(stats.claimed).toBe(1);
      if (i < 4) {
        expect(stats.retried).toBe(1);
        await pool.query(`UPDATE public.account_email_outbox SET scheduled_at = now()`);
      } else {
        expect(stats.failed).toBe(1);
      }
    }
    const { rows } = await pool.query('SELECT status, attempts FROM public.account_email_outbox');
    expect(rows[0]).toMatchObject({ status: 'FAILED', attempts: 5 });
  });

  it('counts a lease lost to another worker as skipped, never as sent, and leaves the row evidence intact', async () => {
    await enqueue('lost');
    const stats = await processAccountEmailOutbox({
      env,
      workerId: 'w-lost',
      limit: 1,
      send: async () => {
        // Simulate a newer worker completing the row while our send is in flight:
        // the fenced UPDATE below then matches zero rows.
        await pool.query(`UPDATE public.account_email_outbox SET lease_version = lease_version + 1 WHERE idempotency_key = $1`, [`${U1}:lost`]);
        return { success: true, status: 201 };
      }
    });
    expect(stats).toMatchObject({ claimed: 1, sent: 0, retried: 0, failed: 0, skipped: 1 });
    const { rows } = await pool.query(`SELECT status FROM public.account_email_outbox WHERE idempotency_key = $1`, [`${U1}:lost`]);
    // Our late result must not overwrite the newer worker's state.
    expect(rows[0].status).toBe('PROCESSING');
  });

  it('never touches the scan e-mail queue', async () => {
    await pool.query(
      `CREATE TABLE IF NOT EXISTS public.scan_email_outbox_ysql (id serial PRIMARY KEY, status text NOT NULL DEFAULT 'PENDING', attempts integer NOT NULL DEFAULT 0)`
    );
    await pool.query('DELETE FROM public.scan_email_outbox_ysql');
    await pool.query(`INSERT INTO public.scan_email_outbox_ysql (status, attempts) VALUES ('PENDING', 0), ('SENT', 3)`);

    await enqueue();
    await processAccountEmailOutbox({ env, workerId: 'w1', limit: 5 });
    await purgeAccountEmailOutbox(env);

    const { rows } = await pool.query('SELECT status, attempts FROM public.scan_email_outbox_ysql ORDER BY id');
    expect(rows).toEqual([
      { status: 'PENDING', attempts: 0 },
      { status: 'SENT', attempts: 3 }
    ]);
  });
});
