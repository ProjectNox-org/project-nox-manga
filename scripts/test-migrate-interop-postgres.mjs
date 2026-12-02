#!/usr/bin/env node
/**
 * Interop test between scripts/migrate-postgres-specific.mjs and the REAL
 * scripts/migrate-yugabyte.mjs runner, on a disposable PostgreSQL 18 cluster
 * with TLS (the runner always connects with ssl + CA).
 *
 * Proves:
 *   - a proven PostgreSQL guard (guard checksum == PG ledger checksum, source
 *     path exactly supabase/migrations/<name>, current file hash == checksum)
 *     makes the real runner skip the YSQL variant instead of throwing;
 *   - without the PostgreSQL ledger the runner keeps its original hard failure;
 *   - PG-ledger checksum mismatch, wrong source_path and file drift all fail
 *     closed in the real runner.
 *
 * No --all is executed; the runner is exercised through --dry-run, which runs
 * the exact preflight + pending filter.
 *
 * Usage: node scripts/test-migrate-interop-postgres.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PG_TOOL = path.join(ROOT, 'scripts', 'migrate-postgres-specific.mjs');
const RUNNER = path.join(ROOT, 'scripts', 'migrate-yugabyte.mjs');
const REAL = [
  'supabase/migrations/20261129234500_auth_users_email_lower_unique.sql',
  'supabase/migrations/20261130000000_auth_abuse_buckets.sql',
  'supabase/migrations/20261130010000_auth_abuse_buckets_lockdown.sql'
];
const LOCKDOWN = '20261130010000_auth_abuse_buckets_lockdown';
const AUTH_USERS = '20261129234500_auth_users_email_lower_unique';
const BUCKETS = '20261130000000_auth_abuse_buckets';
const STUBS = [
  'scans', 'members', 'scan_members', 'scan_production_files',
  'scan_production_chapters', 'scan_workflow_stages', 'scan_chapter_stages', 'scan_chapter_timeline'
];

let passed = 0;
const ok = (name, extra = '') => {
  passed += 1;
  console.log(`✔ ${name}${extra ? ` — ${extra}` : ''}`);
};

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function runSync(bin, argv, options = {}) {
  const result = spawnSync(bin, argv, { encoding: 'utf8', ...options });
  if (result.status !== 0) {
    throw new Error(`${bin} ${argv.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return result;
}

async function startTlsCluster() {
  const scratch = fs.existsSync('/tmp/opencode') ? '/tmp/opencode' : os.tmpdir();
  const baseDir = fs.mkdtempSync(path.join(scratch, 'nox-pg-interop-'));
  const dataDir = path.join(baseDir, 'data');
  const logPath = path.join(baseDir, 'postgres.log');
  const keyPath = path.join(baseDir, 'server.key');
  const certPath = path.join(baseDir, 'server.crt');
  const port = await freePort();
  runSync(
    'openssl',
    [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPath, '-out', certPath, '-days', '1',
      '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
      '-addext', 'basicConstraints=critical,CA:TRUE'
    ],
    { stdio: 'pipe' }
  );
  fs.chmodSync(keyPath, 0o600);
  runSync('initdb', ['-D', dataDir, '-U', 'postgres', '--no-locale', '-E', 'UTF8', '-A', 'trust'], {
    stdio: 'pipe'
  });
  runSync(
    'pg_ctl',
    [
      '-D', dataDir, '-l', logPath, '-o',
      `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories=${baseDir} -c fsync=off -c ssl=on -c ssl_cert_file=${certPath} -c ssl_key_file=${keyPath}`,
      '-w', 'start'
    ],
    { stdio: 'pipe' }
  );
  return {
    url: `postgres://postgres@127.0.0.1:${port}/postgres`,
    caPem: fs.readFileSync(certPath, 'utf8'),
    stop: () => {
      spawnSync('pg_ctl', ['-D', dataDir, '-m', 'immediate', 'stop'], { encoding: 'utf8', stdio: 'pipe' });
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  };
}

async function withClient(url, fn) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

let dbCounter = 0;
async function freshDatabase(adminUrl) {
  const name = `pginterop_${process.pid}_${++dbCounter}`;
  await withClient(adminUrl, (c) => c.query(`CREATE DATABASE ${name}`));
  return adminUrl.replace(/\/[^/]*$/, `/${name}`);
}

function applyWithTool(url, files) {
  const result = spawnSync(process.execPath, [PG_TOOL, ...files.flatMap((f) => ['--file', f])], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: url }
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result;
}

function runRealRunner(url, caPem, args) {
  return spawnSync(process.execPath, [RUNNER, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      YUGABYTE_URL: url,
      YUGABYTE_SSL_CA: caPem,
      YUGABYTE_ENV_FILE: ''
    }
  });
}

async function createStubs(url, { withAuth = false } = {}) {
  await withClient(url, async (c) => {
    for (const table of STUBS) await c.query(`CREATE TABLE IF NOT EXISTS public.${table} (id int)`);
    if (withAuth) {
      await c.query('CREATE SCHEMA auth');
      await c.query('CREATE TABLE auth.users (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, email text)');
    }
  });
}

const readyNames = (stdout) => (stdout.match(/^ready (.+)$/gm) || []).map((line) => line.slice(6));

async function main() {
  const cluster = await startTlsCluster();
  try {
    // 1. Proven guard: the real runner skips the YSQL variant, no mismatch.
    {
      const url = await freshDatabase(cluster.url);
      await createStubs(url, { withAuth: true });
      applyWithTool(url, REAL);

      const runner = runRealRunner(url, cluster.caPem, ['--dry-run']);
      assert.equal(runner.status, 0, runner.stderr || runner.stdout);
      const out = runner.stdout + runner.stderr;
      assert.doesNotMatch(out, /Checksum mismatch/);
      for (const name of [AUTH_USERS, LOCKDOWN]) {
        assert.match(out, new RegExp(`skipped ${name}\\.sql \\(proven PostgreSQL-specific migration\\)`));
      }
      const ready = readyNames(runner.stdout);
      for (const name of [AUTH_USERS, BUCKETS, LOCKDOWN]) {
        assert.ok(!ready.includes(`${name}.sql`), `${name} must not be pending (${ready})`);
      }
      ok('real runner skips proven PostgreSQL guard instead of failing');
    }

    // 2. No PostgreSQL ledger: original hard failure preserved.
    {
      const url = await freshDatabase(cluster.url);
      await createStubs(url);
      await withClient(url, async (c) => {
        await c.query(
          'CREATE TABLE public.nox_schema_migrations (filename text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())'
        );
        await c.query("INSERT INTO public.nox_schema_migrations (filename, checksum) VALUES ($1, 'deadbeef')", [
          `${LOCKDOWN}.sql`
        ]);
      });
      const runner = runRealRunner(url, cluster.caPem, ['--dry-run']);
      assert.notEqual(runner.status, 0);
      assert.match(runner.stdout + runner.stderr, /Checksum mismatch/);
      assert.equal(
        await withClient(url, (c) => c.query("SELECT to_regclass('public.nox_pg_migrations') AS r").then((r) => r.rows[0].r)),
        null
      );
      ok('without nox_pg_migrations the runner keeps its original checksum failure');
    }

    // 3. PG-ledger checksum mismatch: fail closed in the real runner.
    {
      const url = await freshDatabase(cluster.url);
      await createStubs(url);
      applyWithTool(url, [`supabase/migrations/${BUCKETS}.sql`, `supabase/migrations/${LOCKDOWN}.sql`]);
      await withClient(url, (c) =>
        c.query("UPDATE public.nox_pg_migrations SET checksum = 'deadbeef' WHERE filename = $1", [`${LOCKDOWN}.sql`])
      );
      const runner = runRealRunner(url, cluster.caPem, ['--dry-run']);
      assert.notEqual(runner.status, 0);
      assert.match(runner.stdout + runner.stderr, /Checksum mismatch/);
      ok('PG-ledger checksum mismatch fails closed in the real runner');
    }

    // 4. Wrong source_path: fail closed in the real runner.
    {
      const url = await freshDatabase(cluster.url);
      await createStubs(url);
      applyWithTool(url, [`supabase/migrations/${BUCKETS}.sql`, `supabase/migrations/${LOCKDOWN}.sql`]);
      await withClient(url, (c) =>
        c.query("UPDATE public.nox_pg_migrations SET source_path = 'yugabyte/migrations/evil.sql' WHERE filename = $1", [
          `${LOCKDOWN}.sql`
        ])
      );
      const runner = runRealRunner(url, cluster.caPem, ['--dry-run']);
      assert.notEqual(runner.status, 0);
      assert.match(runner.stdout + runner.stderr, /Checksum mismatch/);
      ok('non-supabase source_path fails closed in the real runner');
    }

    // 5. File drift (guard and PG ledger agree but current file differs).
    {
      const url = await freshDatabase(cluster.url);
      await createStubs(url);
      applyWithTool(url, [`supabase/migrations/${BUCKETS}.sql`, `supabase/migrations/${LOCKDOWN}.sql`]);
      await withClient(url, async (c) => {
        await c.query("UPDATE public.nox_pg_migrations SET checksum = 'aaaaaaaa' WHERE filename = $1", [`${LOCKDOWN}.sql`]);
        await c.query('UPDATE public.nox_schema_migrations SET checksum = $1 WHERE filename = $2', [
          'aaaaaaaa',
          `${LOCKDOWN}.sql`
        ]);
      });
      const runner = runRealRunner(url, cluster.caPem, ['--dry-run']);
      assert.notEqual(runner.status, 0);
      assert.match(runner.stdout + runner.stderr, /Checksum mismatch/);
      ok('drift between guard, PG ledger and current file fails closed');
    }

    console.log(`\n${passed} checks passed`);
  } finally {
    cluster.stop();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
