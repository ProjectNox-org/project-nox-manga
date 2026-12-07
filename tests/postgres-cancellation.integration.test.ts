import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client } from 'pg';
import { executePostgresSql, withPostgresReadSession } from '../src/lib/server/postgres';

function hasBinary(name: string): boolean {
  try {
    execFileSync('which', [name], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

const externalUrl = process.env.NOX_TEST_PG_URL;
const canProvision = !externalUrl && process.getuid?.() !== 0 && hasBinary('initdb') && hasBinary('pg_ctl');
const describePg = externalUrl || canProvision ? describe : describe.skip;

let pgUrl = externalUrl || '';
let dataDir = '';

afterEach(() => vi.unstubAllGlobals());

describePg('isolated PostgreSQL cancellation', () => {
  beforeAll(async () => {
    if (pgUrl) return;
    dataDir = mkdtempSync(join(tmpdir(), 'nox-pg-cancel-'));
    execFileSync('initdb', ['-D', dataDir, '-A', 'trust', '-U', 'postgres', '--no-locale', '-E', 'UTF8', '--no-sync'], {
      stdio: 'ignore'
    });
    const port = await freePort();
    execFileSync(
      'pg_ctl',
      ['-D', dataDir, '-o', `-p ${port} -h 127.0.0.1 -k ${dataDir}`, '-l', join(dataDir, 'pg.log'), '-w', 'start'],
      { stdio: 'ignore' }
    );
    pgUrl = `postgres://postgres@127.0.0.1:${port}/postgres`;
  }, 60_000);

  afterAll(() => {
    if (!dataDir) return;
    try {
      execFileSync('pg_ctl', ['-D', dataDir, '-m', 'immediate', '-w', 'stop'], { stdio: 'ignore' });
    } catch {
      // already stopped
    }
    rmSync(dataDir, { recursive: true, force: true });
  });
  it('cancels pg_sleep and frees the single session slot', async () => {
    const env = { HYPERDRIVE: { connectionString: pgUrl } };
    await withPostgresReadSession(
      env,
      async (scoped) => {
        const controller = new AbortController();
        const slow = executePostgresSql('SELECT pg_sleep(10)', [], scoped, controller.signal);
        const timer = setTimeout(() => controller.abort(), 200);
        await expect(slow).rejects.toThrow();
        clearTimeout(timer);

        const started = Date.now();
        const res = await executePostgresSql<{ ok: number }>('SELECT 1 AS ok', [], scoped);
        expect(res.rows[0]?.ok).toBe(1);
        expect(Date.now() - started).toBeLessThan(2_000);
      },
      1
    );
  }, 20_000);

  it('rejects a queued query on abort without running it', async () => {
    const env = { HYPERDRIVE: { connectionString: pgUrl } };
    await withPostgresReadSession(
      env,
      async (scoped) => {
        const first = executePostgresSql('SELECT pg_sleep(1.5)', [], scoped);
        await new Promise((resolve) => setTimeout(resolve, 100));

        const controller = new AbortController();
        const started = Date.now();
        const queued = executePostgresSql('SELECT pg_sleep(10)', [], scoped, controller.signal);
        setTimeout(() => controller.abort(), 100);

        await expect(queued).rejects.toThrow('POSTGRES_QUERY_ABORTED');
        expect(Date.now() - started).toBeLessThan(800);
        await first;
      },
      1
    );
  }, 20_000);

  it('does not replay a write whose socket was cancelled', async () => {
    const table = `cancel_write_${process.pid}`;
    const setup = new Client({ connectionString: pgUrl });
    await setup.connect();
    await setup.query(`CREATE TABLE ${table} (id int primary key, n int not null)`);
    await setup.query(`INSERT INTO ${table} VALUES (1, 0)`);
    await setup.end();

    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true, rows: [] }) });
    vi.stubGlobal('fetch', fetchMock);
    const env = { HYPERDRIVE: { connectionString: pgUrl }, NOX_STORAGE_BRIDGE_TOKEN: 'test' };
    const controller = new AbortController();

    const pending = withPostgresReadSession(
      env,
      (scoped) =>
        executePostgresSql(
          `WITH slept AS (SELECT pg_sleep(10)) UPDATE ${table} SET n = n + 1 FROM slept WHERE id = 1`,
          [],
          scoped,
          controller.signal
        ),
      1
    );
    setTimeout(() => controller.abort(), 300);
    await expect(pending).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();

    const check = new Client({ connectionString: pgUrl });
    await check.connect();
    const res = await check.query(`SELECT n FROM ${table} WHERE id = 1`);
    expect(res.rows[0]?.n).toBe(0);
    await check.query(`DROP TABLE ${table}`);
    await check.end();
  }, 20_000);
});

describe('connection-stage cancellation', () => {
  it('destroys a connection attempt that has not completed', async () => {
    const sockets = new Set<import('node:net').Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      // Read so the server observes the FIN/RST from the cancelled connection.
      socket.on('data', () => {});
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    const controller = new AbortController();
    const started = Date.now();
    const pending = withPostgresReadSession(
      { HYPERDRIVE: { connectionString: `postgres://postgres@127.0.0.1:${port}/postgres` } },
      (scoped) => executePostgresSql('SELECT 1', [], scoped, controller.signal),
      1
    );
    setTimeout(() => controller.abort(), 200);

    await expect(pending).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(2_000);
    await vi.waitFor(() => expect(sockets.size).toBe(0), { timeout: 2_000 });
    server.close();
  }, 20_000);
});
