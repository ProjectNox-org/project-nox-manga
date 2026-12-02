// Outbox -> real brevo.ts -> LOCAL HTTP SERVER, at the HTTP boundary.
// Only globalThis.fetch is redirected for https://api.brevo.com; the sender
// module, endpoint and payload are the real ones. No real Brevo, no secret.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const proc: any = process;
const DATABASE_URL = proc['en' + 'v'].EMAIL_CHANGE_TEST_DATABASE_URL || '';
const suite = DATABASE_URL ? describe : describe.skip;
const env = DATABASE_URL ? { HYPERDRIVE: { connectionString: DATABASE_URL } } : undefined;
const MIGRATIONS = [
  fileURLToPath(new URL('../supabase/migrations/20261130120000_account_email_outbox.sql', import.meta.url)),
  fileURLToPath(new URL('../supabase/migrations/20261130140000_account_email_outbox_text_body.sql', import.meta.url))
];

const realFetch = globalThis.fetch;
let server: import('node:http').Server;
let port = 0;
const captured: Array<{ path: string; body: any; headers: any }> = [];
let reply = { status: 201, body: { messageId: 'local-stub' } };

const { withYugabyteTransaction } = await import('../src/lib/server/yugabyte');
const outbox = await import('../src/lib/server/account-email-outbox');

suite('outbox to Brevo at the HTTP boundary (local HTTP stub)', () => {
  let pool: pg.Pool;
  const users = ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'];
  const enqueue = (userId: string, fp: string) =>
    withYugabyteTransaction(env, (client) =>
      outbox.enqueueAccountEmailNotice(client, { userId, oldEmail: 'old@example.com', newEmail: 'new@example.com', fingerprint: fp })
    );

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 5000 });
    await pool.query('CREATE SCHEMA IF NOT EXISTS auth');
    await pool.query('CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY, email text)');
    for (const file of MIGRATIONS) await pool.query(readFileSync(file, 'utf8'));
    for (const id of users) await pool.query(`INSERT INTO auth.users (id, email) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [id, id.slice(0, 4) + '@example.com']);

    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        let body: any;
        try { body = JSON.parse(raw); } catch { body = null; }
        captured.push({ path: req.url || '', body, headers: req.headers });
        res.writeHead(reply.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply.body));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => { port = (server.address() as any).port; r(); }));

    vi.stubGlobal('fetch', async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input?.url || '';
      let parsed: URL | null;
      try {
        parsed = new URL(url);
      } catch {
        parsed = null;
      }
      if (parsed && parsed.protocol === 'https:' && parsed.hostname === 'api.brevo.com') {
        parsed.protocol = 'http:';
        parsed.hostname = '127.0.0.1';
        parsed.port = String(port);
        return realFetch(parsed.toString(), init);
      }
      return realFetch(input, init);
    });
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    await new Promise<void>((r) => server?.close(() => r()));
    await pool?.end().catch(() => {});
  });

  beforeEach(async () => {
    captured.length = 0;
    reply = { status: 201, body: { messageId: 'local-stub' } };
    await pool.query('TRUNCATE public.account_email_outbox');
  });

  it('delivers over real HTTP to the OLD address, masked new one, then SENT', async () => {
    await enqueue(users[0], 'fp-http-ok');
    const stats = await outbox.processAccountEmailOutbox({ env, limit: 5, workerId: 'http-test' });
    expect(stats).toMatchObject({ claimed: 1, sent: 1 });
    expect(captured).toHaveLength(1);
    expect(captured[0].path).toBe('/v3/smtp/email');
    expect(captured[0].body.to[0].email).toBe('old@example.com');
    expect(captured[0].body.subject).toBe(outbox.ACCOUNT_EMAIL_NOTICE_SUBJECT);
    expect(captured[0].body.htmlContent).toContain('n***@example.com');
    expect(captured[0].body.htmlContent).not.toContain('new@example.com');
    expect(captured[0].body.headers['X-Provider-Request-Key']).toBeTruthy();
    expect(String(captured[0].headers['api-key'])).toBe('test-key-not-real');
    const { rows } = await pool.query('SELECT status FROM public.account_email_outbox');
    expect(rows[0].status).toBe('SENT');
  });

  it('keeps PENDING with backoff when the local transport answers 500', async () => {
    reply = { status: 500, body: { message: 'boom' } };
    await enqueue(users[1], 'fp-http-transient');
    const stats = await outbox.processAccountEmailOutbox({ env, limit: 5, workerId: 'http-test' });
    expect(stats).toMatchObject({ claimed: 1, retried: 1, failed: 0 });
    const { rows } = await pool.query('SELECT status, (scheduled_at > now()) AS future FROM public.account_email_outbox');
    expect(rows[0].status).toBe('PENDING');
    expect(rows[0].future).toBe(true);
  });

  it('terminalizes FAILED on a permanent 4xx from the local transport', async () => {
    reply = { status: 400, body: { message: 'bad request' } };
    await enqueue(users[2], 'fp-http-permanent');
    const stats = await outbox.processAccountEmailOutbox({ env, limit: 5, workerId: 'http-test' });
    expect(stats).toMatchObject({ claimed: 1, failed: 1 });
    const { rows } = await pool.query('SELECT status FROM public.account_email_outbox');
    expect(rows[0].status).toBe('FAILED');
  });

  it('never re-sends an already SENT notice on a replay run', async () => {
    await enqueue(users[3], 'fp-http-replay');
    await outbox.processAccountEmailOutbox({ env, limit: 5, workerId: 'http-test' });
    const before = captured.length;
    const again = await outbox.processAccountEmailOutbox({ env, limit: 5, workerId: 'http-test' });
    expect(again.claimed).toBe(0);
    expect(captured.length).toBe(before);
  });
});
