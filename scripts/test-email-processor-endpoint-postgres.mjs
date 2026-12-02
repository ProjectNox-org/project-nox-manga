#!/usr/bin/env node
/**
 * Composed internal email-processor endpoint on a REAL PostgreSQL, isolated.
 *
 * Boots an ephemeral initdb/pg_ctl cluster under /tmp/opencode, creates a
 * throwaway database and runs tests/email-processor-endpoint-postgres.db.test.ts
 * against the real route handler. Nothing outside the scratch cluster is
 * touched; no deployment, no real credentials, no contact with production.
 *
 * Set TEST_DATABASE_URL (localhost only) to reuse a local server; this script
 * still creates and drops its own database.
 *
 * Usage: node scripts/test-email-processor-endpoint-postgres.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Each spec gets its own throwaway database because the suites truncate the
// same tables. Both are gated on their own *TEST_DATABASE_URL variable.
const TESTS = [
  { file: 'tests/email-processor-endpoint-postgres.db.test.ts', envVar: 'EMAIL_PROCESSOR_TEST_DATABASE_URL' },
  { file: 'tests/account-email-outbox-pipeline.db.test.ts', envVar: 'EMAIL_CHANGE_TEST_DATABASE_URL' }
];
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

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

async function startCluster() {
  const scratchRoot = fs.existsSync('/tmp/opencode') ? '/tmp/opencode' : os.tmpdir();
  const baseDir = fs.mkdtempSync(path.join(scratchRoot, 'nox-email-processor-'));
  const dataDir = path.join(baseDir, 'data');
  const port = await freePort();
  run('initdb', ['-D', dataDir, '-U', 'postgres', '--no-locale', '-E', 'UTF8', '-A', 'trust'], { stdio: 'pipe' });
  try {
    run('pg_ctl', ['-D', dataDir, '-l', path.join(baseDir, 'postgres.log'), '-o', `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories=${baseDir} -c fsync=off`, '-w', 'start'], { stdio: 'pipe' });
  } catch (error) {
    spawnSync('pg_ctl', ['-D', dataDir, '-m', 'immediate', 'stop'], { encoding: 'utf8', stdio: 'pipe' });
    fs.rmSync(baseDir, { recursive: true, force: true });
    throw error;
  }
  return {
    url: `postgresql://postgres@127.0.0.1:${port}/postgres`,
    stop() {
      spawnSync('pg_ctl', ['-D', dataDir, '-m', 'immediate', 'stop'], { encoding: 'utf8', stdio: 'pipe' });
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  };
}

function vitest() {
  const local = path.join(ROOT, 'node_modules', 'vitest', 'vitest.mjs');
  if (!fs.existsSync(local)) {
    throw new Error('vitest ausente: rode `ln -sfn ../nox-profile-visual-qa/node_modules node_modules` no checkout isolado.');
  }
  return local;
}

async function main() {
  let cluster;
  let admin;
  let adminUrl;
  try {
    if (process.env.TEST_DATABASE_URL) {
      assertLocal(process.env.TEST_DATABASE_URL);
      admin = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL, connectionTimeoutMillis: 5_000 });
      await admin.connect();
      adminUrl = process.env.TEST_DATABASE_URL;
    } else {
      cluster = await startCluster();
      adminUrl = cluster.url;
      admin = new pg.Client({ connectionString: adminUrl, connectionTimeoutMillis: 5_000 });
      await admin.connect();
    }
    const base = adminUrl.slice(0, -'/postgres'.length);

    let failed = 0;
    for (const { file, envVar } of TESTS) {
      const database = `nox_${path.basename(file).replace(/[^a-z0-9]+/gi, '_')}_${process.pid}`;
      const db = `${base}/${database}`;
      await admin.query(`CREATE DATABASE ${database}`);
      console.log(`✔ isolated PostgreSQL fixture ready — ${db.replace(/:[^:@/]+@/, ':***@')}`);

      const code = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [vitest(), 'run', file, '--reporter=verbose'], {
          cwd: ROOT,
          env: { ...process.env, [envVar]: db, DATABASE_URL: db },
          stdio: 'inherit'
        });
        child.once('error', reject);
        child.once('exit', (status) => resolve(status ?? 1));
      });
      if (code !== 0) failed += 1;

      await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`).catch(() => {});
    }
    process.exitCode = failed === 0 ? 0 : 1;
  } finally {
    await admin?.end().catch(() => {});
    cluster?.stop();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
