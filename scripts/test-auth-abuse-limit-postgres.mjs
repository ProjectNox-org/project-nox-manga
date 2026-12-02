#!/usr/bin/env node
/**
 * Persistent email-change abuse limits on a REAL PostgreSQL.
 *
 * Creates an ephemeral cluster with initdb/pg_ctl under /tmp/opencode (or the
 * OS temp dir), applies both migration copies twice (idempotency), then proves:
 *   - the TypeScript limiter enforces account and origin limits against the DB
 *     (sequential, 30-way concurrent, unreachable backend, missing table);
 *   - six separate OS processes bumping the same bucket lose no increments and
 *     admit exactly the limit between them;
 *   - the table holds only HMAC digests (no IP, account id or e-mail).
 *
 * Nothing outside the scratch database is touched and no deployment happens.
 * Both migration copies (supabase/ and yugabyte/) are exercised on real
 * PostgreSQL only: no YSQL cluster is started, so YSQL behaviour is not
 * validated here - the YSQL copy carries privileges only for that reason.
 * Set TEST_DATABASE_URL (localhost only) to reuse a local server instead.
 *
 * Usage: npm run test:auth-abuse-limit
 *        node scripts/test-auth-abuse-limit-postgres.mjs --worker ...
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODULE = path.join(ROOT, 'src/lib/server/auth-abuse-limit.ts');
const MIGRATIONS = [
  'supabase/migrations/20261130000000_auth_abuse_buckets.sql',
  'supabase/migrations/20261130010000_auth_abuse_buckets_lockdown.sql',
  'yugabyte/migrations/20261130000000_auth_abuse_buckets.sql',
  'yugabyte/migrations/20261130010000_auth_abuse_buckets_lockdown.sql'
];
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

const checks = [];
const ok = (name, extra = '') => {
  checks.push(name);
  console.log(`✔ ${name}${extra ? ` — ${extra}` : ''}`);
};

function assertLocal(url) {
  const parsed = new URL(url);
  if (!LOCAL_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`BLOQUEIO DE SEGURANÇA: "${parsed.hostname}" não é local; este teste só roda em PostgreSQL local isolado.`);
  }
}

function run(bin, args, options = {}) {
  const result = spawnSync(bin, args, { encoding: 'utf8', ...options });
  if (result.error?.code === 'ENOENT') throw new Error(`binário "${bin}" não encontrado no PATH`);
  if (result.status !== 0) {
    throw new Error(`${bin} ${args.join(' ')} falhou (${result.status}): ${(result.stderr || result.stdout || '').trim()}`);
  }
  return result;
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** Reads the single source of truth for the SQL out of the module itself. */
function sqlFromModule(name) {
  const source = fs.readFileSync(MODULE, 'utf8');
  const match = source.match(new RegExp(`export const ${name} = \\\`([\\s\\S]*?)\\\`;`));
  if (!match) throw new Error(`não encontrei ${name} em ${MODULE}`);
  return match[1];
}

async function startCluster() {
  const scratchRoot = fs.existsSync('/tmp/opencode') ? '/tmp/opencode' : os.tmpdir();
  const baseDir = fs.mkdtempSync(path.join(scratchRoot, 'nox-abuse-limit-'));
  const dataDir = path.join(baseDir, 'data');
  const port = await freePort();
  run('initdb', ['-D', dataDir, '-U', 'postgres', '--no-locale', '-E', 'UTF8', '-A', 'trust'], { stdio: 'pipe' });
  try {
    run(
      'pg_ctl',
      [
        '-D', dataDir,
        '-l', path.join(baseDir, 'postgres.log'),
        '-o', `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories=${baseDir} -c fsync=off`,
        '-w', 'start'
      ],
      { stdio: 'pipe' }
    );
  } catch (error) {
    spawnSync('pg_ctl', ['-D', dataDir, '-m', 'immediate', 'stop'], { encoding: 'utf8', stdio: 'pipe' });
    fs.rmSync(baseDir, { recursive: true, force: true });
    throw error;
  }
  return {
    url: `postgres://postgres@127.0.0.1:${port}/postgres`,
    stop() {
      spawnSync('pg_ctl', ['-D', dataDir, '-m', 'immediate', 'stop'], { encoding: 'utf8', stdio: 'pipe' });
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  };
}

async function workerMode([url, scope, hash, windowIso, limitArg, attemptsArg]) {
  assertLocal(url);
  const limit = Number(limitArg);
  const attempts = Number(attemptsArg);
  const ensureSql = sqlFromModule('AUTH_ABUSE_ENSURE_SQL');
  const bumpSql = sqlFromModule('AUTH_ABUSE_BUMP_SQL');
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  let allowed = 0;
  let maxHits = 0;
  try {
    for (let i = 0; i < attempts; i++) {
      await client.query('BEGIN');
      try {
        await client.query(ensureSql, [scope, hash, windowIso]);
        const result = await client.query(bumpSql, [scope, hash, windowIso]);
        await client.query('COMMIT');
        const hits = Number(result.rows[0].hits);
        maxHits = Math.max(maxHits, hits);
        if (hits <= limit) allowed++;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      }
    }
  } finally {
    await client.end();
  }
  process.stdout.write(JSON.stringify({ allowed, maxHits }));
}

function spawnWorker(args) {
  const workerPath = fileURLToPath(import.meta.url);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [workerPath, '--worker', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`worker falhou (${code}): ${stderr.trim()}`));
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error(`worker devolveu saída inesperada: ${stdout.trim()}`));
      }
    });
  });
}

async function applyMigrations(url) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    for (const file of MIGRATIONS) {
      const sql = fs.readFileSync(path.join(ROOT, file), 'utf8');
      await client.query(sql);
    }
    for (const file of MIGRATIONS) {
      const sql = fs.readFileSync(path.join(ROOT, file), 'utf8');
      await client.query(sql);
    }
  } finally {
    await client.end();
  }
}

async function main() {
  const existing = process.env.TEST_DATABASE_URL;
  if (existing) assertLocal(existing);
  const cluster = existing ? { url: existing, stop() {} } : await startCluster();
  let failed = false;
  try {
    await applyMigrations(cluster.url);
    ok('migrations aplicam nos dois caminhos e são idempotentes', 'PostgreSQL apenas; nenhum cluster YSQL validado');

    const client = new pg.Client({ connectionString: cluster.url });
    await client.connect();
    const shape = await client.query(
      `SELECT to_regclass('public.auth_abuse_buckets') AS table,
              to_regclass('public.auth_abuse_buckets_window_idx') AS window_index,
              (SELECT count(*)::int FROM information_schema.columns
                WHERE table_schema='public' AND table_name='auth_abuse_buckets') AS columns`
    );
    await client.end();
    assert.equal(shape.rows[0].table, 'auth_abuse_buckets');
    assert.equal(shape.rows[0].window_index, 'auth_abuse_buckets_window_idx');
    assert.equal(shape.rows[0].columns, 4);
    ok('tabela e índice de janela existem', '4 colunas, sem coluna de PII');

    const vitest = spawnSync(
      'npx',
      ['vitest', 'run', 'tests/auth-abuse-limit.db.test.ts'],
      {
        cwd: ROOT,
        encoding: 'utf8',
        env: { ...process.env, DATABASE_URL: cluster.url, AUTH_ABUSE_DB_TEST_URL: cluster.url }
      }
    );
    if (vitest.status !== 0) {
      throw new Error(`vitest (testes de banco) falhou:\n${vitest.stdout}\n${vitest.stderr}`);
    }
    ok('limiter TS contra PostgreSQL real', 'sequencial, 30 concorrentes, backend fora, tabela ausente');

    const scope = 'email-change:account';
    const hash = 'b'.repeat(64);
    const windowIso = new Date(Math.floor(Date.UTC(2026, 1, 3, 9, 0, 0) / 3600000) * 3600000).toISOString();
    const processes = 6;
    const attempts = 10;
    const limit = 23;
    const results = await Promise.all(
      Array.from({ length: processes }, () =>
        spawnWorker([cluster.url, scope, hash, windowIso, String(limit), String(attempts)])
      )
    );
    const allowed = results.reduce((sum, result) => sum + result.allowed, 0);
    const maxHits = Math.max(...results.map((result) => result.maxHits));
    assert.equal(allowed, limit, `esperava ${limit} admissões entre processos, veio ${allowed}`);
    assert.equal(maxHits, processes * attempts, `esperava ${processes * attempts} incrementos, veio ${maxHits}`);
    ok('6 processos independentes no mesmo bucket', `${allowed} admissões de ${processes * attempts}, sem incremento perdido`);

    const verifier = new pg.Client({ connectionString: cluster.url });
    await verifier.connect();
    const rows = await verifier.query('SELECT scope, subject_hash, hits, window_start FROM public.auth_abuse_buckets');
    await verifier.end();
    const dump = JSON.stringify(rows.rows);
    assert.ok(rows.rowCount > 0);
    assert.ok(!dump.includes('@'), 'a tabela não pode conter e-mail');
    assert.ok(!dump.includes('203.0.113'), 'a tabela não pode conter IP');
    for (const row of rows.rows) assert.match(row.subject_hash, /^[0-9a-f]{64}$/);
    ok('nenhum endereço, conta ou IP gravado', `${rows.rowCount} linhas só com digest`);

    console.log(`\n${checks.length} verificações concluídas, 0 falhas.`);
  } catch (error) {
    failed = true;
    console.error(`\n✖ ${error.message}`);
  } finally {
    cluster.stop();
  }
  process.exit(failed ? 1 : 0);
}

if (process.argv[2] === '--worker') {
  await workerMode(process.argv.slice(3));
} else {
  await main();
}
