// Real-PostgreSQL relay tests for chapter e-mail notifications.
//
// Gated like the other *.db.test.ts suites: skipped unless a disposable
// database is given.
//
//   CHAPTER_EMAIL_TEST_DATABASE_URL=postgres://... npm test -- chapter-email-relay
//
// Two phases on ONE fixed client: phase A applies the pre-migration fixture +
// the real historical trigger migrations (so T8/T12 compare against the actual
// original bodies), then phase B applies the new migration. No pool is used for
// setup/assertions; the endpoint uses the nox_app connection string so RLS is
// exercised.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const DATABASE_URL = process.env.CHAPTER_EMAIL_TEST_DATABASE_URL || '';
const suite = DATABASE_URL ? describe : describe.skip;

const fixture = (name: string) =>
  fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const migration = (name: string) =>
  fileURLToPath(new URL(`../supabase/migrations/${name}`, import.meta.url));

const PRE = fixture('chapter-email-schema-pre.sql');
const HISTORICAL_EMAIL = migration('20260912030000_notification_email_trigger_and_chapter_pub.sql');
const HISTORICAL_SUBJECT = migration('20261103190100_restore_legacy_notification_subject.sql');
const RELAY = migration('20261201090000_chapter_email_relay.sql');
const SCAN_RETENTION = migration('20261205190000_scan_email_outbox_retention.sql');
const MULTI_PROVIDER = migration('20261206120000_multi_provider_email_outbox.sql');
const ACCOUNT_MIGRATIONS = [
  migration('20261130120000_account_email_outbox.sql'),
  migration('20261130140000_account_email_outbox_text_body.sql'),
  migration('20261130150000_account_email_outbox_purge_sent_only.sql')
];

const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';
const U3 = '33333333-3333-4333-8333-333333333333';
const W1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const C1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const appRoleUrl = () => {
  const url = new URL(DATABASE_URL);
  url.username = 'nox_app';
  url.password = 'nox_app_local';
  return url.toString();
};
const appEnv = DATABASE_URL ? { HYPERDRIVE: { connectionString: appRoleUrl() } } : {};

let client: pg.Client;
let GET: any;
let fetchMock: any;
let legacyFive: Capture[];
let legacyOther: Capture[];
const savedEnv: Record<string, string | undefined> = {};

interface Capture {
  type: string;
  title: string;
  subject: string | null;
  html: string | null;
  priority: string | null;
}

const event = (search = '') => ({
  request: new Request(`https://nox.example/api/internal/email-processor${search}`),
  url: new URL(`https://nox.example/api/internal/email-processor${search}`),
  locals: { user: { id: U1 }, role: 'ADMIN' },
  platform: { env: appEnv }
});

const applyMigration = () => client.query(readFileSync(RELAY, 'utf8'));

const insertNotification = async (opts: {
  type: string;
  user?: string;
  title?: string;
  dedupe: string;
  context?: string | null;
  priority?: string;
  body?: string;
  href?: string;
}): Promise<string> => {
  const { rows } = await client.query(
    `INSERT INTO public.notifications (user_id, kind, type, title, body, href, dedupe_key, context, priority)
     VALUES ($1, 'system', $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [
      opts.user ?? U1,
      opts.type,
      opts.title ?? `Title ${opts.type}`,
      opts.body ?? 'Body text',
      opts.href ?? '/notificacoes',
      opts.dedupe,
      opts.context ?? null,
      opts.priority ?? 'NORMAL'
    ]
  );
  return rows[0].id;
};

const seedPending = async (opts: { user?: string; type?: string; dedupe?: string } = {}): Promise<string> =>
  insertNotification({
    type: opts.type ?? 'NEW_CHAPTER',
    user: opts.user ?? U1,
    dedupe: opts.dedupe ?? `pending-${Math.random().toString(36).slice(2)}`
  });

const setState = async (id: string, state: string) => {
  await client.query(
    `UPDATE public.notifications SET email_state = $2, email_attempts = 0,
       email_last_error = NULL, email_next_attempt_at = now() WHERE id = $1`,
    [id, state]
  );
};

const captureLegacy = async (types: string[], tag: string): Promise<Capture[]> => {
  const out: Capture[] = [];
  for (const [i, type] of types.entries()) {
    const title = `Title ${type}`;
    const id = await insertNotification({ type, title, dedupe: `cap-${tag}-${type}-${i}` });
    const { rows } = await client.query(
      `SELECT subject, html_body, priority FROM public.scan_email_outbox WHERE notification_id = $1`,
      [id]
    );
    out.push({
      type,
      title,
      subject: rows[0]?.subject ?? null,
      html: rows[0]?.html_body ?? null,
      priority: rows[0]?.priority ?? null
    });
    await client.query(`DELETE FROM public.notifications WHERE id = $1`, [id]);
  }
  return out;
};

const resetDatabase = async () => {
  await client.query('RESET ROLE');
  await client.query('RESET ALL');
  await client.query('DELETE FROM public.scan_email_outbox_ysql');
  await client.query('DELETE FROM public.scan_email_outbox');
  await client.query('DELETE FROM public.account_email_outbox');
  await client.query('DELETE FROM public.notifications');
  await client.query(`DELETE FROM public.chapters WHERE work_id = $1`, [W1]);
  await client.query('DROP TRIGGER IF EXISTS test_fail_chapter_email ON public.scan_email_outbox_ysql');
  await client.query('ALTER TABLE public.scan_email_outbox_ysql DROP CONSTRAINT IF EXISTS block_a');
  await client.query('DROP FUNCTION IF EXISTS public.test_fail_chapter_email()');
  // Re-apply idempotently: restores the payload after T17 and the count/grants
  // after T9c/T18 so no later test inherits a destructive case.
  await applyMigration();
  await client.query('UPDATE public.notification_email_relay_health SET last_sqlstate = NULL, last_failed_at = NULL, last_ok_at = NULL');
  await client.query(`SELECT set_config('request.jwt.claim.sub', $1, false)`, [U1]);
};

beforeAll(async () => {
  const testEnv: Record<string, string> = {
    BREVO_API_KEY: 'test-brevo-key',
    BREVO_FROM_EMAIL: 'noreply@example.test',
    RESEND_API_KEY: 'test-resend-key',
    RESEND_FROM_EMAIL: 'noreply@example.test',
    SENDPULSE_CLIENT_ID: 'test-sp-id',
    SENDPULSE_CLIENT_SECRET: 'test-sp-secret',
    SENDPULSE_FROM_EMAIL: 'noreply@example.test',
    MAILJET_API_KEY: 'test-mj-key',
    MAILJET_SECRET_KEY: 'test-mj-secret',
    MAILJET_FROM_EMAIL: 'noreply@example.test'
  };
  for (const [k, v] of Object.entries(testEnv)) {
    savedEnv[k] = process.env[k];
    process.env[k] = process.env[k] || v;
  }
  fetchMock = vi.fn(async () =>
    new Response(
      JSON.stringify({ id: 'fake-msg', messageId: 'fake-msg', access_token: 'tok', expires_in: 3600, result: true }),
      { status: 201 }
    )
  );
  vi.stubGlobal('fetch', fetchMock);

  client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();

  // Phase A: roles before schema, then the real historical functions.
  await client.query(readFileSync(PRE, 'utf8'));
  await client.query(readFileSync(HISTORICAL_EMAIL, 'utf8'));
  await client.query(readFileSync(HISTORICAL_SUBJECT, 'utf8'));
  for (const file of ACCOUNT_MIGRATIONS) await client.query(readFileSync(file, 'utf8'));
  // Ensure nox_app privileges on account_email_outbox match production migrations.
  await client.query(`
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.account_email_outbox TO nox_app;
    GRANT EXECUTE ON FUNCTION public.claim_account_email_outbox(integer, text, integer) TO nox_app;
    GRANT EXECUTE ON FUNCTION public.purge_account_email_outbox(integer) TO nox_app;
  `);

  legacyFive = await captureLegacy(
    ['MENTION', 'LEVEL_UP', 'NEW_CHAPTER', 'BULK_CHAPTERS', 'TASK_ASSIGNED'],
    't8'
  );
  legacyOther = await captureLegacy(
    ['MENTION', 'LEVEL_UP', 'TASK_ASSIGNED', 'TICKET_MODERATION'],
    't12'
  );

  // Phase B.
  await applyMigration();
  await client.query(readFileSync(SCAN_RETENTION, 'utf8'));
  await client.query(readFileSync(MULTI_PROVIDER, 'utf8'));
  ({ GET } = await import('../src/routes/api/internal/email-processor/+server'));
});

afterAll(async () => {
  vi.unstubAllGlobals();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await client?.end();
});

beforeEach(resetDatabase);

suite('chapter e-mail relay on isolated PostgreSQL 18', () => {
  it('T1 publish fans out to followers as PENDING and writes nothing to the legacy queue', async () => {
    await client.query(
      `INSERT INTO public.chapters (id, work_id, number, published_at) VALUES ($1, $2, 1, now())`,
      [C1, W1]
    );
    const pending = await client.query(
      `SELECT count(*)::int c FROM public.notifications WHERE type = 'NEW_CHAPTER' AND email_state = 'PENDING'`
    );
    expect(pending.rows[0].c).toBe(2);
    const legacy = await client.query(
      `SELECT count(*)::int c FROM public.scan_email_outbox WHERE notification_id IN
        (SELECT id FROM public.notifications WHERE type = 'NEW_CHAPTER')`
    );
    expect(legacy.rows[0].c).toBe(0);
  });

  it('T2 scoped types skip the legacy queue; other types still write one row', async () => {
    await insertNotification({ type: 'MENTION', dedupe: 'd-mention' });
    expect((await client.query(
      `SELECT count(*)::int c FROM public.scan_email_outbox WHERE notification_id =
        (SELECT id FROM public.notifications WHERE dedupe_key = 'd-mention')`
    )).rows[0].c).toBe(1);

    await client.query(
      `INSERT INTO public.chapters (id, work_id, number, published_at) VALUES ($1, $2, 1, now())`,
      [C1, W1]
    );
    expect((await client.query(
      `SELECT count(*)::int c FROM public.scan_email_outbox WHERE notification_id IN
        (SELECT id FROM public.notifications WHERE type = 'NEW_CHAPTER')`
    )).rows[0].c).toBe(0);
  });

  it('T3 permanent error on one row is FAILED on first attempt and does not block the claim', async () => {
    const a = await seedPending({ user: U1 });
    const b = await seedPending({ user: U2 });
    await client.query(
      `ALTER TABLE public.scan_email_outbox_ysql ADD CONSTRAINT block_a CHECK (idempotency_key <> 'email:${a}') NOT VALID`
    );
    await client.query(`SELECT public.enqueue_pending_chapter_emails_ysql(10)`);

    const rows = (await client.query(
      `SELECT id, email_state, email_attempts, email_last_error FROM public.notifications WHERE id IN ($1,$2)`,
      [a, b]
    )).rows;
    expect(rows.find((r) => r.id === a)).toMatchObject({
      email_state: 'FAILED', email_attempts: 1, email_last_error: 'PERMANENT:23514'
    });
    expect(rows.find((r) => r.id === b)).toMatchObject({ email_state: 'QUEUED' });

    await client.query(`SELECT public.enqueue_pending_chapter_emails_ysql(10)`);
    expect((await client.query(
      `SELECT email_state, email_attempts FROM public.notifications WHERE id = $1`, [a]
    )).rows[0]).toMatchObject({ email_state: 'FAILED', email_attempts: 1 });

    const claimed = await client.query(`SELECT * FROM public.claim_scan_email_outbox_ysql(10,NULL,300,'w')`);
    expect(claimed.rows.some((r) => r.idempotency_key === `email:${b}`)).toBe(true);
  });

  it('T4 a follower without an address is NO_ADDRESS, the neighbour still queues', async () => {
    const noAddress = await seedPending({ user: U3 });
    const ok = await seedPending({ user: U1 });
    await client.query(`SELECT public.enqueue_pending_chapter_emails_ysql(10)`);
    expect((await client.query(
      `SELECT email_state, email_last_error FROM public.notifications WHERE id = $1`, [noAddress]
    )).rows[0]).toMatchObject({ email_state: 'NO_ADDRESS', email_last_error: 'NO_EMAIL' });
    expect((await client.query(
      `SELECT email_state FROM public.notifications WHERE id = $1`, [ok]
    )).rows[0].email_state).toBe('QUEUED');
  });

  it('T5 transient failure backs off and becomes FAILED only on the fifth attempt', async () => {
    const id = await seedPending();
    await client.query(`
      CREATE OR REPLACE FUNCTION public.test_fail_chapter_email() RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN
        IF current_setting('test.fail_key', true) = NEW.idempotency_key THEN
          RAISE EXCEPTION 'INJECTED' USING ERRCODE = '40001';
        END IF;
        RETURN NEW;
      END $fn$`);
    await client.query(`
      CREATE TRIGGER test_fail_chapter_email BEFORE INSERT ON public.scan_email_outbox_ysql
      FOR EACH ROW EXECUTE FUNCTION public.test_fail_chapter_email()`);

    for (let i = 1; i <= 5; i++) {
      await client.query(`SELECT set_config('test.fail_key', $1, false)`, [`email:${id}`]);
      await client.query(
        `UPDATE public.notifications SET email_next_attempt_at = now() - interval '1s' WHERE id = $1`, [id]
      );
      await client.query(`SELECT public.enqueue_pending_chapter_emails_ysql(10)`);
      const r = (await client.query(
        `SELECT email_state, email_attempts FROM public.notifications WHERE id = $1`, [id]
      )).rows[0];
      expect(r.email_attempts).toBe(i);
    }
    expect((await client.query(
      `SELECT email_state, email_last_error FROM public.notifications WHERE id = $1`, [id]
    )).rows[0]).toMatchObject({ email_state: 'FAILED', email_last_error: 'MAX_ATTEMPTS:40001' });

    await client.query(`SELECT set_config('test.fail_key', '', false)`);
    expect((await client.query(`SELECT public.enqueue_pending_chapter_emails_ysql(10)`)).rows[0]
      .enqueue_pending_chapter_emails_ysql).toBe(0);
  });

  it('T6 two concurrent relays enqueue exactly one row', async () => {
    const id = await seedPending();
    const second = new pg.Client({ connectionString: DATABASE_URL });
    await second.connect();
    try {
      await Promise.all([
        client.query(`SELECT public.enqueue_pending_chapter_emails_ysql(10)`),
        second.query(`SELECT public.enqueue_pending_chapter_emails_ysql(10)`)
      ]);
    } finally {
      await second.end();
    }
    expect((await client.query(
      `SELECT count(*)::int c FROM public.scan_email_outbox_ysql WHERE idempotency_key = $1`, [`email:${id}`]
    )).rows[0].c).toBe(1);
    expect((await client.query(
      `SELECT email_state FROM public.notifications WHERE id = $1`, [id]
    )).rows[0].email_state).toBe('QUEUED');
  });

  it('T7 app and outsider cannot execute the payload', async () => {
    const oid = (await client.query(
      `SELECT 'public.notification_email_payload(public.notifications)'::regprocedure::oid AS oid`
    )).rows[0].oid;
    expect((await client.query(
      `SELECT has_function_privilege('nox_app', $1, 'EXECUTE') AS ok`, [oid]
    )).rows[0].ok).toBe(false);
    expect((await client.query(
      `SELECT has_function_privilege('nox_outsider', $1, 'EXECUTE') AS ok`, [oid]
    )).rows[0].ok).toBe(false);
    await expect(client.query(
      `SET ROLE nox_app; SELECT public.notification_email_payload(NULL::public.notifications)`
    )).rejects.toThrow(/permission denied/);
    await client.query('RESET ROLE');
  });

  it('T8 payload matches the original trigger for five types', async () => {
    for (const expected of legacyFive) {
      const id = await insertNotification({ type: expected.type, title: expected.title, dedupe: `t8-${expected.type}` });
      const payload = (await client.query(
        `SELECT public.notification_email_payload(n) AS p FROM public.notifications n WHERE n.id = $1`, [id]
      )).rows[0].p;
      expect(payload).not.toBeNull();
      expect({ subject: payload.subject, html: payload.html, priority: payload.priority }).toEqual({
        subject: expected.subject, html: expected.html, priority: expected.priority
      });
    }
  });

  it('T10 historical NONE is never enqueued', async () => {
    const id = await seedPending();
    await client.query(`UPDATE public.notifications SET email_state = 'NONE' WHERE id = $1`, [id]);
    await client.query(`SELECT public.enqueue_pending_chapter_emails_ysql(10)`);
    expect((await client.query(
      `SELECT email_state FROM public.notifications WHERE id = $1`, [id]
    )).rows[0].email_state).toBe('NONE');
    expect((await client.query(
      `SELECT count(*)::int c FROM public.scan_email_outbox_ysql WHERE idempotency_key = $1`, [`email:${id}`]
    )).rows[0].c).toBe(0);
  });

  it('T11 relay replay dedupes to one outbox row', async () => {
    const id = await seedPending();
    await client.query(`SELECT public.enqueue_pending_chapter_emails_ysql(10)`);
    // Simulate a replay window: the queue row exists and the notification is PENDING again.
    await client.query(`UPDATE public.notifications SET email_state = 'PENDING' WHERE id = $1`, [id]);
    expect((await client.query(`SELECT public.enqueue_pending_chapter_emails_ysql(10)`)).rows[0]
      .enqueue_pending_chapter_emails_ysql).toBe(1);
    expect((await client.query(
      `SELECT count(*)::int c FROM public.scan_email_outbox_ysql WHERE idempotency_key = $1`, [`email:${id}`]
    )).rows[0].c).toBe(1);
  });

  it('T12 other types keep writing one identical legacy row after the migration', async () => {
    for (const expected of legacyOther) {
      const id = await insertNotification({ type: expected.type, title: expected.title, dedupe: `t12-${expected.type}` });
      const row = (await client.query(
        `SELECT subject, html_body, priority FROM public.scan_email_outbox WHERE notification_id = $1`, [id]
      )).rows[0];
      expect(row).toMatchObject({
        subject: expected.subject, html_body: expected.html, priority: expected.priority
      });
    }
  });

  it('T9a healthy endpoint returns 200, drains the real account outbox and leaks no address', async () => {
    const id = await seedPending();
    await setState(id, 'QUEUED');
    const res = await GET(event() as any);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toMatch(/"accountOutbox"/);
    expect(body).toMatch(/"failed":0/);
    expect(body).not.toMatch(/[\w.+-]+@[\w.-]+/);
  });

  it('T9b a chapter FAILED row degrades the endpoint to 503', async () => {
    const id = await seedPending();
    await setState(id, 'FAILED');
    expect((await GET(event() as any)).status).toBe(503);
  });

  it('T9c an empty/malformed count result degrades to 503', async () => {
    await client.query(`CREATE OR REPLACE FUNCTION public.count_chapter_email_states_ysql()
      RETURNS TABLE(failed integer, no_address integer, pending integer, oldest_pending_seconds integer)
      LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
        SELECT NULL::integer, NULL::integer, NULL::integer, NULL::integer WHERE false $$`);
    expect((await GET(event() as any)).status).toBe(503);
    expect((await GET(event() as any)).status).toBe(503);
  });

  it('T14 a PENDING row older than two cron cycles degrades to 503', async () => {
    const id = await seedPending();
    await client.query(
      `UPDATE public.notifications SET created_at = now() - interval '3 hours',
         email_next_attempt_at = now() + interval '1 hour' WHERE id = $1`, [id]
    );
    expect((await GET(event() as any)).status).toBe(503);
  });

  it('T15 a PENDING row still in backoff is not enqueued and burns no attempt', async () => {
    const due = await seedPending();
    const later = await seedPending({ user: U2 });
    await client.query(
      `UPDATE public.notifications SET email_next_attempt_at = now() + interval '30 minutes' WHERE id = $1`, [later]
    );
    await client.query(`SELECT public.enqueue_pending_chapter_emails_ysql(10)`);
    const rows = (await client.query(
      `SELECT id, email_state, email_attempts FROM public.notifications WHERE id IN ($1,$2)`, [due, later]
    )).rows;
    expect(rows.find((r) => r.id === due).email_state).toBe('QUEUED');
    expect(rows.find((r) => r.id === later)).toMatchObject({ email_state: 'PENDING', email_attempts: 0 });
    expect((await client.query(
      `SELECT count(*)::int c FROM public.scan_email_outbox_ysql WHERE idempotency_key = $1`, [`email:${later}`]
    )).rows[0].c).toBe(0);
  });

  it('T16 app cannot change internal e-mail state even with table UPDATE', async () => {
    const id = await seedPending();
    await client.query('SET ROLE nox_app');
    await expect(client.query(
      `UPDATE public.notifications SET email_state = 'QUEUED' WHERE id = $1`, [id]
    )).rejects.toThrow(/NOTIFICATION_EMAIL_STATE_PROTECTED|permission denied/);
    await client.query('RESET ROLE');
    expect((await client.query(
      `SELECT email_state FROM public.notifications WHERE id = $1`, [id]
    )).rows[0].email_state).toBe('PENDING');

    await client.query('SET ROLE nox_app');
    await client.query(`UPDATE public.notifications SET title = 'x' WHERE id = $1`, [id]);
    await client.query('RESET ROLE');
  });

  it('T18 revoked count EXECUTE degrades to 503 without PII', async () => {
    await client.query(`REVOKE EXECUTE ON FUNCTION public.count_chapter_email_states_ysql() FROM nox_app`);
    const res = await GET(event() as any);
    expect(res.status).toBe(503);
    expect(await res.text()).not.toMatch(/[\w.+-]+@[\w.-]+/);
  });

  it('T17 a permanent relay failure does not block the scan queue and health shows last_failed_at', async () => {
    await seedPending();
    await client.query(`DROP FUNCTION public.notification_email_payload(public.notifications)`);
    await client.query(
      `INSERT INTO public.scan_email_outbox_ysql (recipient_user_id, recipient_email, subject, html_body, idempotency_key)
       VALUES ($1, 'ok@example.test', 's', '<p>x</p>', 'scan-ok')`, [U1]
    );
    const before = Date.now();
    const claimed = await client.query(`SELECT * FROM public.claim_scan_email_outbox_ysql(10,NULL,300,'w')`);
    expect(claimed.rows.some((r) => r.idempotency_key === 'scan-ok')).toBe(true);

    const health = (await client.query(`SELECT * FROM public.chapter_email_relay_health()`)).rows[0];
    expect(health.ok).toBe(false);
    expect(health.last_sqlstate).toMatch(/^[0-9A-Z]{5}$/);
    expect(health.since).not.toBeNull();
    expect(new Date(health.since).getTime()).toBeGreaterThan(before - 60_000);
    expect(JSON.stringify(health)).not.toMatch(/[\w.+-]+@[\w.-]+/);
  });

  it('T19 FAILED requeue is auditable, scoped and idempotent', async () => {
    const oid = (await client.query(
      `SELECT 'public.requeue_chapter_email(uuid,text)'::regprocedure::oid AS oid`
    )).rows[0].oid;
    expect((await client.query(
      `SELECT has_function_privilege('nox_app', $1, 'EXECUTE') AS ok`, [oid]
    )).rows[0].ok).toBe(false);
    const denied = await seedPending();
    await client.query('SET ROLE nox_app');
    await expect(client.query(
      `SELECT public.requeue_chapter_email($1,'x')`, [denied]
    )).rejects.toThrow(/permission denied/);
    await client.query('RESET ROLE');

    const id = await seedPending();
    await setState(id, 'FAILED');
    expect((await client.query(
      `SELECT public.requeue_chapter_email($1,'provedor normalizado') AS ok`, [id]
    )).rows[0].ok).toBe(true);
    const row = (await client.query(
      `SELECT email_state, email_attempts, email_last_error FROM public.notifications WHERE id = $1`, [id]
    )).rows[0];
    expect(row).toMatchObject({ email_state: 'PENDING', email_attempts: 0 });
    expect(row.email_last_error).toMatch(/^MANUAL:provedor normalizado\|prev:/);

    await client.query(`UPDATE public.notifications SET email_state = 'QUEUED' WHERE id = $1`, [id]);
    expect((await client.query(
      `SELECT public.requeue_chapter_email($1,'x') AS ok`, [id]
    )).rows[0].ok).toBe(false);

    const other = await insertNotification({ type: 'MENTION', dedupe: 't19-mention' });
    await setState(other, 'FAILED');
    expect((await client.query(
      `SELECT public.requeue_chapter_email($1,'x') AS ok`, [other]
    )).rows[0].ok).toBe(false);
    expect((await client.query(
      `SELECT email_state FROM public.notifications WHERE id = $1`, [other]
    )).rows[0].email_state).toBe('FAILED');
  });

  it('T20 relay health is internal: RLS on and no app/external table privileges', async () => {
    expect((await client.query(
      `SELECT relrowsecurity FROM pg_class WHERE oid = 'public.notification_email_relay_health'::regclass`
    )).rows[0].relrowsecurity).toBe(true);
    for (const role of ['nox_app', 'nox_outsider']) {
      expect((await client.query(
        `SELECT has_table_privilege($1, 'public.notification_email_relay_health', 'SELECT') AS ok`,
        [role]
      )).rows[0].ok).toBe(false);
    }
    await client.query('SET ROLE nox_app');
    await expect(client.query(`SELECT * FROM public.notification_email_relay_health`))
      .rejects.toThrow(/permission denied/);
    // The definer health function still works for the app role.
    expect((await client.query(`SELECT * FROM public.chapter_email_relay_health()`)).rowCount).toBe(1);
    await client.query('RESET ROLE');
  });

  it('T21 href is HTML-escaped in the relay and legacy templates', async () => {
    const href = '/x"><script>alert(1)</script><img src=x onerror=alert(2)>';
    const id = await seedPending();
    await client.query(`UPDATE public.notifications SET href = $2 WHERE id = $1`, [id, href]);
    const payload = (await client.query(
      `SELECT public.notification_email_payload(n) AS p FROM public.notifications n WHERE n.id = $1`, [id]
    )).rows[0].p;
    expect(payload.html).not.toContain('<script>');
    expect(payload.html).not.toContain('<img');
    expect(payload.html).toContain('&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;');

    const legacy = await insertNotification({ type: 'MENTION', href, dedupe: 't21-mention' });
    const html = (await client.query(
      `SELECT html_body FROM public.scan_email_outbox WHERE notification_id = $1`, [legacy]
    )).rows[0].html_body;
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
    expect(html).toContain('&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('T22 a non-numeric limit never reaches SQL as NaN', async () => {
    const res = await GET(event('?limit=abc') as any);
    const body = await res.json();
    expect(body.scanOutbox).toMatchObject({ available: true, error: null });
    expect(Number.isInteger(body.processed)).toBe(true);
  });

  it('T23 an arbitrary definer cannot change internal state, even with privileges', async () => {
    const id = await seedPending();
    await client.query(`DO $do$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'notif_writer_probe') THEN
        CREATE ROLE notif_writer_probe NOLOGIN BYPASSRLS;
      ELSE
        ALTER ROLE notif_writer_probe BYPASSRLS;
      END IF;
    END $do$`);
    await client.query(`GRANT USAGE ON SCHEMA public TO notif_writer_probe`);
    await client.query(`GRANT SELECT, UPDATE ON public.notifications TO notif_writer_probe`);
    // The app joins a role that can UPDATE: membership alone must not open state.
    await client.query(`GRANT notif_writer_probe TO nox_app`);
    await client.query(`CREATE OR REPLACE FUNCTION public.probe_relay_state(p_id uuid) RETURNS void
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
      BEGIN
        UPDATE public.notifications SET email_state = 'QUEUED' WHERE id = p_id;
      END $fn$`);
    await client.query(`ALTER FUNCTION public.probe_relay_state(uuid) OWNER TO notif_writer_probe`);
    await client.query(`GRANT EXECUTE ON FUNCTION public.probe_relay_state(uuid) TO nox_app`);

    // Real app session (session_user = nox_app), not the superuser SET ROLE.
    const app = new pg.Client({ connectionString: appRoleUrl() });
    await app.connect();
    try {
      await app.query(`SELECT set_config('request.jwt.claim.sub', $1, false)`, [U1]);
      await expect(app.query(`SELECT public.probe_relay_state($1)`, [id]))
        .rejects.toThrow(/NOTIFICATION_EMAIL_STATE_PROTECTED/);
      await expect(app.query(
        `UPDATE public.notifications SET email_state = 'QUEUED' WHERE id = $1`, [id]
      )).rejects.toThrow(/NOTIFICATION_EMAIL_STATE_PROTECTED/);
    } finally {
      await app.end();
    }
    expect((await client.query(
      `SELECT email_state FROM public.notifications WHERE id = $1`, [id]
    )).rows[0].email_state).toBe('PENDING');
  });

  it('T23b the relay is allowed across different owners while the app stays blocked', async () => {
    const ownerOf = async (regproc: string) => (await client.query(
      `SELECT r.rolname FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
        WHERE p.oid = $1::regprocedure`, [regproc]
    )).rows[0].rolname;
    expect(await ownerOf('public.enqueue_pending_chapter_emails_ysql(integer)')).toBe('notification_email_relay');
    expect(await ownerOf('public.requeue_chapter_email(uuid,text)')).toBe('notification_email_relay');
    expect((await client.query(
      `SELECT rolcanlogin FROM pg_roles WHERE rolname = 'notification_email_relay'`
    )).rows[0].rolcanlogin).toBe(false);
    const tableOwner = (await client.query(
      `SELECT r.rolname FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
        WHERE c.oid = 'public.notifications'::regclass`
    )).rows[0].rolname;
    expect(tableOwner).not.toBe('notification_email_relay');
    // Least privilege + unreachable allow-list from the app side.
    expect((await client.query(
      `SELECT has_table_privilege('notification_email_relay','public.notifications','INSERT') AS ins,
              has_table_privilege('notification_email_relay','public.notifications','DELETE') AS del,
              has_function_privilege('notification_email_relay',
                'public.claim_scan_email_outbox_ysql(integer,uuid,integer,text)','EXECUTE') AS claim,
              has_function_privilege('notification_email_relay',
                'public.enqueue_pending_chapter_emails_ysql(integer)','EXECUTE') AS enqueue,
              pg_has_role('nox_app','notification_email_relay','MEMBER') AS member`
    )).rows[0]).toMatchObject({ ins: false, del: false, claim: false, enqueue: true, member: false });

    // Keep the membership from T23 present so this test is order-independent.
    await client.query(`DO $do$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'notif_writer_probe') THEN
        CREATE ROLE notif_writer_probe NOLOGIN BYPASSRLS;
      END IF;
    END $do$`);
    await client.query(`GRANT notif_writer_probe TO nox_app`);

    const id = await seedPending();
    const app = new pg.Client({ connectionString: appRoleUrl() });
    await app.connect();
    try {
      // The app cannot reach the trusted identity at all.
      await expect(app.query('SET ROLE notification_email_relay'))
        .rejects.toThrow(/permission denied/);
      expect((await app.query(`SELECT public.enqueue_pending_chapter_emails_ysql(10) AS n`)).rows[0].n).toBe(1);
    } finally {
      await app.end();
    }
    expect((await client.query(
      `SELECT email_state FROM public.notifications WHERE id = $1`, [id]
    )).rows[0].email_state).toBe('QUEUED');
  });

  it('T24 a terminal outbox row under the same key is never reported as QUEUED', async () => {
    for (const status of ['FAILED', 'SUPPRESSED']) {
      const id = await seedPending();
      await client.query(
        `INSERT INTO public.scan_email_outbox_ysql
           (recipient_user_id, recipient_email, subject, html_body, idempotency_key, status)
         VALUES ($1, 'stale@example.test', 's', '<p>x</p>', $2, $3)`,
        [U1, `email:${id}`, status]
      );

      expect((await client.query(`SELECT public.enqueue_pending_chapter_emails_ysql(10)`)).rows[0]
        .enqueue_pending_chapter_emails_ysql).toBe(0);
      expect((await client.query(
        `SELECT email_state, email_last_error FROM public.notifications WHERE id = $1`, [id]
      )).rows[0]).toMatchObject({ email_state: 'FAILED', email_last_error: `OUTBOX_${status}` });
      expect((await client.query(
        `SELECT count(*)::int c FROM public.scan_email_outbox_ysql WHERE idempotency_key = $1`, [`email:${id}`]
      )).rows[0].c).toBe(1);
    }

    // A live row under the key still means the notification is queued.
    const live = await seedPending();
    await client.query(
      `INSERT INTO public.scan_email_outbox_ysql
         (recipient_user_id, recipient_email, subject, html_body, idempotency_key, status)
       VALUES ($1, 'live@example.test', 's', '<p>x</p>', $2, 'PENDING')`,
      [U1, `email:${live}`]
    );
    await client.query(`SELECT public.enqueue_pending_chapter_emails_ysql(10)`);
    expect((await client.query(
      `SELECT email_state FROM public.notifications WHERE id = $1`, [live]
    )).rows[0].email_state).toBe('QUEUED');
  });

  it('T25 PUBLIC and unprivileged roles cannot execute the claim', async () => {
    const oid = (await client.query(
      `SELECT 'public.claim_scan_email_outbox_ysql(integer,uuid,integer,text)'::regprocedure::oid AS oid`
    )).rows[0].oid;
    await client.query(`DO $do$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'claim_probe') THEN
        CREATE ROLE claim_probe NOLOGIN;
      END IF;
    END $do$`);
    expect((await client.query(
      `SELECT has_function_privilege('nox_outsider', $1, 'EXECUTE') AS ok`, [oid]
    )).rows[0].ok).toBe(false);
    expect((await client.query(
      `SELECT has_function_privilege('claim_probe', $1, 'EXECUTE') AS ok`, [oid]
    )).rows[0].ok).toBe(false);
    expect((await client.query(
      `SELECT has_function_privilege('nox_app', $1, 'EXECUTE') AS ok`, [oid]
    )).rows[0].ok).toBe(true);
  });

  it('T26 the lockdown also applies when another track already built the queue', async () => {
    expect((await client.query(
      `SELECT relrowsecurity FROM pg_class WHERE oid = 'public.scan_email_outbox_ysql'::regclass`
    )).rows[0].relrowsecurity).toBe(true);
    expect((await client.query(
      `SELECT has_table_privilege('nox_app', 'public.scan_email_outbox_ysql', 'UPDATE') AS ok`
    )).rows[0].ok).toBe(true);
    expect((await client.query(
      `SELECT has_table_privilege('nox_outsider', 'public.scan_email_outbox_ysql', 'SELECT') AS ok`
    )).rows[0].ok).toBe(false);

    await client.query('SET ROLE nox_app');
    expect((await client.query(`SELECT count(*)::int c FROM public.scan_email_outbox_ysql`)).rows[0].c)
      .toBeGreaterThanOrEqual(0);
    await client.query('RESET ROLE');

    await client.query('SET ROLE nox_outsider');
    await expect(client.query(`SELECT count(*) FROM public.scan_email_outbox_ysql`))
      .rejects.toThrow(/permission denied/);
    await client.query('RESET ROLE');
  });
});
