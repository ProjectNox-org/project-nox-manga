// Outbox -> real resend.ts / brevo.ts -> LOCAL HTTP SERVER, at the HTTP boundary.
// Only globalThis.fetch is redirected for https://api.resend.com and https://api.brevo.com;
// the sender module, endpoint and payload are the real ones. No real provider, no secret.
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
const captured: Array<{ host: string; path: string; body: any; headers: any }> = [];
let reply: { status: number; body: any } = { status: 201, body: { id: 'local-stub', messageId: 'local-stub' } };
const savedEnv: Record<string, string | undefined> = {};

const { withPostgresTransaction } = await import('../src/lib/server/postgres');
const outbox = await import('../src/lib/server/account-email-outbox');

suite('outbox to Resend at the HTTP boundary (local HTTP stub)', () => {
  let pool: pg.Pool;
  const users = [
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  ];
  const enqueue = (userId: string, fp: string) =>
    withPostgresTransaction(env, (client) =>
      outbox.enqueueAccountEmailNotice(client, { userId, oldEmail: 'old@example.com', newEmail: 'new@example.com', fingerprint: fp })
    );

  beforeAll(async () => {
    for (const k of ['RESEND_API_KEY', 'RESEND_FROM_EMAIL', 'BREVO_API_KEY', 'BREVO_FROM_EMAIL']) {
      savedEnv[k] = process.env[k];
    }
    process.env.RESEND_API_KEY = 'test-key-not-real';
    process.env.RESEND_FROM_EMAIL = 'noreply@example.test';
    process.env.BREVO_API_KEY = 'test-key-not-real';
    process.env.BREVO_FROM_EMAIL = 'noreply@example.test';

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
        captured.push({ host: String(req.headers['x-forwarded-host'] || ''), path: req.url || '', body, headers: req.headers });
        res.writeHead(reply.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply.body));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => { port = (server.address() as any).port; r(); }));

    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input?.url || '';
      let parsed: URL | null;
      try {
        parsed = new URL(url);
      } catch {
        parsed = null;
      }
      if (parsed && parsed.protocol === 'https:' && (parsed.hostname === 'api.resend.com' || parsed.hostname === 'api.brevo.com')) {
        const originalHost = parsed.hostname;
        parsed.protocol = 'http:';
        parsed.hostname = '127.0.0.1';
        parsed.port = String(port);
        const headers = new Headers(init?.headers || {});
        headers.set('x-forwarded-host', originalHost);
        return realFetch(parsed.toString(), { ...init, headers });
      }
      return realFetch(input, init);
    }));
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await new Promise<void>((r) => server?.close(() => r()));
    await pool?.end().catch(() => {});
  });

  beforeEach(async () => {
    captured.length = 0;
    reply = { status: 201, body: { id: 'local-stub', messageId: 'local-stub' } };
    await pool.query('TRUNCATE public.account_email_outbox');
  });

  it('delivers over real HTTP to the OLD address, masked new one, then SENT', async () => {
    await enqueue(users[0], 'fp-http-ok');
    const stats = await outbox.processAccountEmailOutbox({ env, limit: 5, workerId: 'http-test' });
    expect(stats).toMatchObject({ claimed: 1, sent: 1 });
    expect(captured).toHaveLength(1);
    expect(captured[0].host).toBe('api.resend.com');
    expect(captured[0].path).toBe('/emails');
    expect(String(captured[0].headers['authorization'])).toBe('Bearer test-key-not-real');
    expect(captured[0].body.to[0]).toBe('old@example.com');
    expect(captured[0].body.subject).toBe(outbox.ACCOUNT_EMAIL_NOTICE_SUBJECT);
    expect(captured[0].body.html).toContain('n***@example.com');
    expect(captured[0].body.html).not.toContain('new@example.com');
    expect(captured[0].body.headers['X-Provider-Request-Key']).toBeTruthy();
    const { rows } = await pool.query('SELECT status FROM public.account_email_outbox');
    expect(rows[0].status).toBe('SENT');
  });

  it('keeps PENDING with backoff when the local transport answers 429', async () => {
    reply = { status: 429, body: { name: 'rate_limit_exceeded', message: 'too many requests' } };
    await enqueue(users[1], 'fp-http-transient');
    const stats = await outbox.processAccountEmailOutbox({ env, limit: 5, workerId: 'http-test' });
    expect(stats).toMatchObject({ claimed: 1, retried: 1, failed: 0 });
    const { rows } = await pool.query('SELECT status, (scheduled_at > now()) AS future FROM public.account_email_outbox');
    expect(rows[0].status).toBe('PENDING');
    expect(rows[0].future).toBe(true);
  });

  it('marks FAILED (DELIVERY_UNCERTAIN) without blind resend when the local transport answers 500', async () => {
    reply = { status: 500, body: { message: 'boom' } };
    await enqueue(users[4], 'fp-http-500-uncertain');
    const stats = await outbox.processAccountEmailOutbox({ env, limit: 5, workerId: 'http-test' });
    expect(stats).toMatchObject({ claimed: 1, retried: 0, failed: 1 });
    const { rows } = await pool.query('SELECT status FROM public.account_email_outbox');
    expect(rows[0].status).toBe('FAILED');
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
