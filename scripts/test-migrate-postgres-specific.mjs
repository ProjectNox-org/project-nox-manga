#!/usr/bin/env node
/**
 * Proves `scripts/migrate-postgres-specific.mjs` on a disposable PostgreSQL 18
 * cluster (initdb/pg_ctl under /tmp/opencode; no YSQL, no production, no real
 * data). Covers: the three real Supabase migrations (atomic + idempotent +
 * truthful runner guard), the real replay risk (pgRow && !runnerRow), runner
 * replay prevention, both drift and divergence at once, read-only modes never
 * creating the ledger, partial-failure rollback, mid-file transaction control
 * rejection, trailing ROLLBACK rejection, package atomicity across files, the
 * supabase/migrations path guard, concurrent invocations (single apply, no
 * ensureLedger race) and lock-timeout enforcement in apply and read-only modes.
 *
 * Usage: node scripts/test-migrate-postgres-specific.mjs
 *        TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/postgres  # optional reuse
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'migrate-postgres-specific.mjs');
const MIGRATIONS_DIR = path.join(ROOT, 'supabase', 'migrations');
const REAL = [
  'supabase/migrations/20261129234500_auth_users_email_lower_unique.sql',
  'supabase/migrations/20261130000000_auth_abuse_buckets.sql',
  'supabase/migrations/20261130010000_auth_abuse_buckets_lockdown.sql'
];
const LOCKDOWN = '20261130010000_auth_abuse_buckets_lockdown';
const REAL_LOCKDOWN = path.join(ROOT, 'supabase/migrations', `${LOCKDOWN}.sql`);

let passed = 0;
const ok = (name, extra = '') => {
  passed += 1;
  console.log(`✔ ${name}${extra ? ` — ${extra}` : ''}`);
};
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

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

async function startCluster() {
  const scratch = fs.existsSync('/tmp/opencode') ? '/tmp/opencode' : os.tmpdir();
  const baseDir = fs.mkdtempSync(path.join(scratch, 'nox-pg-migrate-'));
  const dataDir = path.join(baseDir, 'data');
  const logPath = path.join(baseDir, 'postgres.log');
  const port = await freePort();
  runSync('initdb', ['-D', dataDir, '-U', 'postgres', '--no-locale', '-E', 'UTF8', '-A', 'trust'], {
    stdio: 'pipe'
  });
  runSync(
    'pg_ctl',
    [
      '-D', dataDir, '-l', logPath, '-o',
      `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories=${baseDir} -c fsync=off`,
      '-w', 'start'
    ],
    { stdio: 'pipe' }
  );
  return {
    url: `postgres://postgres@127.0.0.1:${port}/postgres`,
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
  const name = `pgmig_${process.pid}_${++dbCounter}`;
  await withClient(adminUrl, (c) => c.query(`CREATE DATABASE ${name}`));
  return adminUrl.replace(/\/[^/]*$/, `/${name}`);
}

// Fixtures live under scripts/, so they need --allow-outside; real migrations
// under supabase/migrations must not need it (the path guard stays checked).
function toolArgv(extra) {
  const outside = extra.some(
    (arg, index) => extra[index - 1] === '--file' && path.relative(MIGRATIONS_DIR, path.resolve(ROOT, arg)).startsWith('..')
  );
  return outside ? [SCRIPT, '--allow-outside', ...extra] : [SCRIPT, ...extra];
}

const toolEnv = (databaseUrl) => ({ ...process.env, DATABASE_URL: databaseUrl, NOX_MIGRATION_ALLOW_REMOTE: '' });

function invoke(databaseUrl, extra = []) {
  return spawnSync(process.execPath, toolArgv(extra), {
    cwd: ROOT,
    encoding: 'utf8',
    env: toolEnv(databaseUrl)
  });
}

// True concurrent execution (spawnSync would serialise).
function invokeAsync(databaseUrl, extra = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, toolArgv(extra), { cwd: ROOT, env: toolEnv(databaseUrl) });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

function expectFailure(result, fragment) {
  assert.notEqual(result.status, 0, `expected failure; stdout=${result.stdout} stderr=${result.stderr}`);
  assert.match(result.stdout + result.stderr, fragment);
}

function writeFixture(fixtureRoot, name, sql) {
  const file = path.join(fixtureRoot, name);
  fs.writeFileSync(file, sql);
  return file;
}

const tableExists = (url, regclass) =>
  withClient(url, (c) => c.query('SELECT to_regclass($1) AS r', [regclass]).then((r) => r.rows[0].r));

/**
 * Mirrors `migrate-yugabyte.mjs`'s pending decision for one file:
 *   apply  -> no ledger row  (would replay the YSQL variant)
 *   throw  -> ledger row with a checksum that is not the YSQL file checksum
 *   skip   -> ledger row matching the YSQL file checksum
 */
function runnerDecision(name, storedChecksum) {
  const yugabyte = sha256(path.join(ROOT, 'yugabyte', 'migrations', `${name}.sql`));
  if (storedChecksum === undefined) return 'apply';
  return storedChecksum === yugabyte ? 'skip' : 'throw';
}

async function main() {
  const reuse = process.env.TEST_DATABASE_URL;
  const cluster = reuse ? { url: reuse, stop() {} } : await startCluster();
  const fixtureRoot = path.join(ROOT, 'scripts', `.tmp-pg-migrate-${process.pid}`);
  fs.mkdirSync(fixtureRoot, { recursive: true });

  try {
    // 1. Real Supabase migrations: atomic apply, truthful guard, idempotency.
    {
      const url = await freshDatabase(cluster.url);
      await withClient(url, async (c) => {
        await c.query('CREATE SCHEMA auth');
        await c.query('CREATE TABLE auth.users (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, email text)');
      });
      const first = invoke(url, REAL.flatMap((f) => ['--file', f]));
      assert.equal(first.status, 0, first.stderr);
      assert.equal((first.stdout.match(/^applied /gm) || []).length, 3, first.stdout);
      assert.equal((first.stdout.match(/^guard /gm) || []).length, 3, first.stdout);

      await withClient(url, async (c) => {
        const ledger = await c.query('SELECT filename, checksum FROM public.nox_pg_migrations ORDER BY filename');
        assert.equal(ledger.rows.length, 3);
        const lockdown = ledger.rows.find((r) => r.filename === `${LOCKDOWN}.sql`);
        assert.equal(lockdown.checksum, sha256(REAL_LOCKDOWN));
        const rls = await c.query("SELECT relrowsecurity FROM pg_class WHERE oid = 'public.auth_abuse_buckets'::regclass");
        assert.equal(rls.rows[0].relrowsecurity, true, 'Supabase lockdown must enable RLS');
        const idx = await c.query(
          "SELECT indisunique, indisvalid FROM pg_index WHERE indexrelid = 'auth.auth_users_email_lower_uidx'::regclass"
        );
        assert.equal(idx.rows[0].indisunique, true);
        assert.equal(idx.rows[0].indisvalid, true);
      });

      // The guard stores the EXECUTED checksum, never the YSQL one.
      const guard = await withClient(url, (c) =>
        c.query('SELECT filename, checksum FROM public.nox_schema_migrations ORDER BY filename')
      );
      assert.equal(guard.rows.length, 3);
      for (const file of REAL) {
        const row = guard.rows.find((r) => r.filename === path.basename(file));
        assert.equal(row.checksum, sha256(path.join(ROOT, file)), 'guard must record executed SQL');
      }
      // A future `migrate-yugabyte --all` can no longer replay: differing files
      // throw (fail closed), the identical one is skipped. Never "apply".
      const decisions = REAL.map((file) => {
        const name = path.basename(file).replace(/\.sql$/, '');
        const row = guard.rows.find((r) => r.filename === `${name}.sql`);
        return runnerDecision(name, row && row.checksum);
      });
      assert.ok(decisions.every((d) => d !== 'apply'), `runner would replay: ${decisions}`);
      assert.ok(decisions.includes('throw'), 'differing YSQL copies must fail closed');
      ok('real three migrations: atomic, idempotent, truthful guard blocks runner replay');

      const second = invoke(url, REAL.flatMap((f) => ['--file', f]));
      assert.equal(second.status, 0, second.stderr);
      assert.equal((second.stdout.match(/^skip /gm) || []).length, 3, second.stdout);
      const count = await withClient(url, (c) =>
        c.query('SELECT count(*)::int AS n FROM public.nox_pg_migrations').then((r) => r.rows[0].n)
      );
      assert.equal(count, 3);
      const verify = invoke(url, ['--verify', ...REAL.flatMap((f) => ['--file', f])]);
      assert.equal(verify.status, 0, verify.stderr);
      ok('idempotent re-run and --verify clean after guarded apply');
    }

    // 2. Real replay risk pgRow && !runnerRow: --no-runner-guard then verify gate.
    {
      const url = await freshDatabase(cluster.url);
      await withClient(url, async (c) => {
        await c.query('CREATE SCHEMA auth');
        await c.query('CREATE TABLE auth.users (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, email text)');
      });
      const applied = invoke(url, ['--no-runner-guard', ...REAL.flatMap((f) => ['--file', f])]);
      assert.equal(applied.status, 0, applied.stderr);
      assert.equal(await tableExists(url, 'public.nox_schema_migrations'), null, 'guard must be opt-outable');

      // Without the guard the YSQL runner would apply (replay) all three.
      const decisions = REAL.map((file) => runnerDecision(path.basename(file).replace(/\.sql$/, ''), undefined));
      assert.deepEqual(decisions, ['apply', 'apply', 'apply']);

      const verify = invoke(url, ['--verify', ...REAL.flatMap((f) => ['--file', f])]);
      assert.equal(verify.status, 1, verify.stderr);
      assert.match(verify.stdout + verify.stderr, /replay risk/);
      ok('pgRow && !runnerRow: CI --verify fails on the real replay risk');
    }

    // 3. Read-only modes: READ ONLY transaction, no ledger created even if absent.
    {
      const file = writeFixture(fixtureRoot, '20260101000000_readonly.sql', 'CREATE TABLE public.never_t (id int);');
      for (const mode of ['--status', '--dry-run', '--verify']) {
        const url = await freshDatabase(cluster.url);
        const result = invoke(url, [mode, '--file', file]);
        assert.equal(result.status, 0, `${mode}: ${result.stderr}`);
        assert.equal(await tableExists(url, 'public.nox_pg_migrations'), null, `${mode} created the PG ledger`);
        assert.equal(await tableExists(url, 'public.nox_schema_migrations'), null, `${mode} created the runner ledger`);
        assert.equal(await tableExists(url, 'public.never_t'), null, `${mode} executed DDL`);
      }
      ok('--status/--dry-run/--verify are read-only and create no ledger or DDL');
    }

    // 4. Partial failure: whole file rolls back, including the ledger row.
    {
      const url = await freshDatabase(cluster.url);
      const file = writeFixture(
        fixtureRoot,
        '20260102000000_partial.sql',
        'BEGIN;\nCREATE TABLE public.partial_t (id int);\nSELECT 1/0;\nCOMMIT;\n'
      );
      const result = invoke(url, ['--file', file]);
      expectFailure(result, /statement 2\/2/);
      await withClient(url, async (c) => {
        const t = await c.query("SELECT to_regclass('public.partial_t') AS r");
        assert.equal(t.rows[0].r, null, 'DDL must be rolled back');
        const l = await c.query('SELECT count(*)::int AS n FROM public.nox_pg_migrations');
        assert.equal(l.rows[0].n, 0, 'no ledger row for a failed migration');
      });
      ok('partial failure: DDL and ledger rolled back (file BEGIN/COMMIT neutralised)');
    }

    // 5. Drift: same filename, different checksum is rejected and history kept.
    {
      const url = await freshDatabase(cluster.url);
      const file = writeFixture(fixtureRoot, '20260103000000_drift.sql', 'CREATE TABLE public.drift_t (id int);');
      assert.equal(invoke(url, ['--file', file]).status, 0);
      const originalChecksum = await withClient(url, (c) =>
        c.query("SELECT checksum FROM public.nox_pg_migrations WHERE filename='20260103000000_drift.sql'")
      ).then((r) => r.rows[0].checksum);
      fs.writeFileSync(file, 'CREATE TABLE public.drift_t (id int, extra text);');
      expectFailure(invoke(url, ['--file', file]), /drift/);
      const verify = invoke(url, ['--verify', '--file', file]);
      assert.equal(verify.status, 1, verify.stderr);
      assert.match(verify.stdout + verify.stderr, /drift/);
      await withClient(url, async (c) => {
        const l = await c.query("SELECT checksum FROM public.nox_pg_migrations WHERE filename='20260103000000_drift.sql'");
        assert.equal(l.rows[0].checksum, originalChecksum);
        const cols = await c.query(
          "SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema='public' AND table_name='drift_t'"
        );
        assert.equal(cols.rows[0].n, 1, 'edited SQL must not have run');
      });
      ok('drift: apply and --verify reject, original checksum and schema preserved');
    }

    // 6. Runner-ledger divergence is rejected and never rewritten.
    {
      const url = await freshDatabase(cluster.url);
      await withClient(url, (c) =>
        c.query(
          'CREATE TABLE public.nox_schema_migrations (filename text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())'
        )
      );
      await withClient(url, (c) =>
        c.query("INSERT INTO public.nox_schema_migrations (filename, checksum) VALUES ($1, 'deadbeef')", [
          `${LOCKDOWN}.sql`
        ])
      );
      expectFailure(invoke(url, ['--file', REAL_LOCKDOWN]), /divergence/);
      const pgRow = await withClient(url, (c) =>
        c.query('SELECT count(*)::int AS n FROM public.nox_pg_migrations WHERE filename=$1', [`${LOCKDOWN}.sql`])
      ).then((r) => r.rows[0].n);
      assert.equal(pgRow, 0);
      ok('runner-ledger divergence rejected without touching nox_schema_migrations');
    }

    // 7. Both drift and divergence reported together by --verify.
    {
      const url = await freshDatabase(cluster.url);
      await withClient(url, (c) => c.query('CREATE TABLE public.auth_abuse_buckets (id int)'));
      const fixture = writeFixture(fixtureRoot, `${LOCKDOWN}.sql`, fs.readFileSync(REAL_LOCKDOWN, 'utf8'));
      assert.equal(invoke(url, ['--file', fixture]).status, 0);
      fs.appendFileSync(fixture, '\n-- edited after apply\n');
      await withClient(url, (c) =>
        c.query('UPDATE public.nox_schema_migrations SET checksum = $1 WHERE filename = $2', [
          'deadbeef',
          `${LOCKDOWN}.sql`
        ])
      );
      const verify = invoke(url, ['--verify', '--file', fixture]);
      assert.equal(verify.status, 1, verify.stderr);
      const out = verify.stdout + verify.stderr;
      assert.match(out, /drift/);
      assert.match(out, /divergence/);
      ok('--verify reports drift and runner-ledger divergence together');
    }

    // 8. Mid-file transaction control is refused (cannot be atomic).
    {
      const url = await freshDatabase(cluster.url);
      const file = writeFixture(
        fixtureRoot,
        '20260104000000_midcommit.sql',
        'CREATE TABLE public.a_t (id int);\nCOMMIT;\nCREATE TABLE public.b_t (id int);\n'
      );
      expectFailure(invoke(url, ['--file', file]), /mid-file transaction control/);
      assert.equal(await tableExists(url, 'public.a_t'), null);
      ok('mid-file transaction control refused; nothing executed');
    }

    // 9. A file that ends in ROLLBACK is refused, never recorded as applied.
    {
      const url = await freshDatabase(cluster.url);
      const file = writeFixture(
        fixtureRoot,
        '20260105000000_rollback.sql',
        'BEGIN;\nCREATE TABLE public.rb_t (id int);\nROLLBACK;\n'
      );
      expectFailure(invoke(url, ['--file', file]), /cannot be recorded as applied/);
      assert.equal(await tableExists(url, 'public.rb_t'), null, 'rolled-back DDL must not run');
      const rows = await withClient(url, (c) =>
        c.query('SELECT count(*)::int AS n FROM public.nox_pg_migrations')
      ).then((r) => r.rows[0].n);
      assert.equal(rows, 0, 'a refusal must record nothing');
      ok('trailing ROLLBACK refused instead of being recorded as COMMIT');
    }

    // 10. Package atomicity: a failure on the second file rolls back the first.
    {
      const url = await freshDatabase(cluster.url);
      const first = writeFixture(fixtureRoot, '20260106000000_pkg_a.sql', 'CREATE TABLE public.pkg_a (id int);');
      const second = writeFixture(
        fixtureRoot,
        '20260106000001_pkg_b.sql',
        'CREATE TABLE public.pkg_b (id int);\nSELECT 1/0;\n'
      );
      expectFailure(invoke(url, ['--file', first, '--file', second]), /pkg_b\.sql failed at statement 2\/2/);
      assert.equal(await tableExists(url, 'public.pkg_a'), null, 'first file must roll back with the package');
      assert.equal(await tableExists(url, 'public.pkg_b'), null);
      const rows = await withClient(url, (c) =>
        c.query('SELECT count(*)::int AS n FROM public.nox_pg_migrations')
      ).then((r) => r.rows[0].n);
      assert.equal(rows, 0, 'no ledger row survives a failed package');
      ok('multiple --file are one atomic package: intermediate failure rolls back all');
    }

    // 11. Path guard: SQL outside supabase/migrations needs --allow-outside.
    {
      const url = await freshDatabase(cluster.url);
      const outside = writeFixture(
        fixtureRoot,
        '20260107000000_outside.sql',
        'CREATE TABLE public.outside_t (id int);'
      );
      const refused = spawnSync(process.execPath, [SCRIPT, '--file', outside], {
        cwd: ROOT,
        encoding: 'utf8',
        env: toolEnv(url)
      });
      expectFailure(refused, /outside supabase\/migrations/);
      assert.equal(await tableExists(url, 'public.outside_t'), null);
      assert.equal(await tableExists(url, 'public.nox_pg_migrations'), null, 'refusal happens before connecting');
      ok('file outside supabase/migrations refused without --allow-outside');
    }

    // 12. Concurrent invocations: no ensureLedger race, exactly one apply.
    {
      const url = await freshDatabase(cluster.url); // no ledger exists yet
      const a = writeFixture(fixtureRoot, '20260108000000_conc_a.sql', 'CREATE TABLE public.conc_a (id int);');
      const b = writeFixture(fixtureRoot, '20260108000001_conc_b.sql', 'CREATE TABLE public.conc_b (id int);');
      const [first, second] = await Promise.all([invokeAsync(url, ['--file', a]), invokeAsync(url, ['--file', b])]);
      assert.equal(first.status, 0, first.stderr);
      assert.equal(second.status, 0, second.stderr);

      const same = writeFixture(fixtureRoot, '20260109000000_conc_same.sql', 'CREATE TABLE public.conc_same (id int);');
      const [r1, r2] = await Promise.all([invokeAsync(url, ['--file', same]), invokeAsync(url, ['--file', same])]);
      assert.equal(r1.status, 0, r1.stderr);
      assert.equal(r2.status, 0, r2.stderr);
      const appliedRuns = [r1, r2].reduce((n, r) => n + (r.stdout.match(/^applied /gm) || []).length, 0);
      assert.equal(appliedRuns, 1, `exactly one run may apply; got ${appliedRuns}\n${r1.stdout}${r2.stdout}`);

      const rows = await withClient(url, (c) =>
        c.query('SELECT filename FROM public.nox_pg_migrations ORDER BY filename')
      );
      assert.deepEqual(
        rows.rows.map((r) => r.filename),
        ['20260108000000_conc_a.sql', '20260108000001_conc_b.sql', '20260109000000_conc_same.sql']
      );
      ok('concurrent runs serialise: ledger created once, no double apply');
    }

    // 13. lock_timeout fires in apply and in read-only modes (no hang).
    {
      const url = await freshDatabase(cluster.url);
      const file = writeFixture(fixtureRoot, '20260110000000_locked.sql', 'CREATE TABLE public.locked_t (id int);');
      const holder = new pg.Client({ connectionString: url });
      await holder.connect();
      const started = Date.now();
      try {
        await holder.query(
          'CREATE TABLE public.nox_pg_migrations (filename text PRIMARY KEY, checksum text NOT NULL, source_path text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())'
        );
        await holder.query('BEGIN');
        await holder.query('LOCK TABLE public.nox_pg_migrations IN ACCESS EXCLUSIVE MODE');
        expectFailure(invoke(url, ['--lock-timeout', '300', '--file', file]), /lock timeout/);
        expectFailure(invoke(url, ['--lock-timeout', '300', '--status', '--file', file]), /lock timeout/);
        assert.ok(Date.now() - started < 8000, 'lock_timeout must fail fast');
      } finally {
        await holder.query('ROLLBACK').catch(() => {});
        await holder.end();
      }
      assert.equal(await tableExists(url, 'public.locked_t'), null);
      ok('lock_timeout bounds apply and --status instead of hanging');
    }

    console.log(`\n${passed} checks passed`);
  } finally {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
    cluster.stop();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
