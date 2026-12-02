#!/usr/bin/env node
/**
 * E-mail change atomicity on a REAL PostgreSQL, isolated.
 *
 * Boots an ephemeral initdb/pg_ctl cluster under /tmp/opencode, creates a
 * throwaway database, applies the shipped e-mail uniqueness migration and runs
 * tests/email-change-atomicity.db.test.ts against the real applyEmailChange()
 * and the real withYugabyteTransaction() over `pg`.
 *
 * Nothing outside the scratch database is touched; no deployment happens and no
 * real credentials are used. Set TEST_DATABASE_URL (localhost only) to reuse a
 * local server instead; this script still creates and drops its own database.
 *
 * vitest is resolved from ./node_modules. In a scratch checkout without its own
 * install, link the shared one first:
 *   ln -sfn ../nox-profile-visual-qa/node_modules node_modules
 *
 * Usage: node scripts/test-email-change-atomicity-postgres.mjs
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
const TEST = 'tests/email-change-atomicity.db.test.ts';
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
  const baseDir = fs.mkdtempSync(path.join(scratchRoot, 'nox-email-change-'));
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
  const database = `nox_email_change_${process.pid}`;
  let db;
  try {
    if (process.env.TEST_DATABASE_URL) {
      assertLocal(process.env.TEST_DATABASE_URL);
      admin = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL, connectionTimeoutMillis: 5_000 });
      await admin.connect();
      const parsed = new URL(process.env.TEST_DATABASE_URL);
      db = { ...parsed, pathname: `/${database}` }.toString();
    } else {
      cluster = await startCluster();
      admin = new pg.Client({ connectionString: cluster.url, connectionTimeoutMillis: 5_000 });
      await admin.connect();
      db = `${cluster.url.slice(0, -'/postgres'.length)}/${database}`;
    }
    await admin.query(`CREATE DATABASE ${database}`);
    console.log(`✔ isolated PostgreSQL fixture ready — ${db.replace(/:[^:@/]+@/, ':***@')}`);

    const code = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [vitest(), 'run', TEST, '--reporter=verbose'],
        { cwd: ROOT, env: { ...process.env, EMAIL_CHANGE_TEST_DATABASE_URL: db, DATABASE_URL: db, DATABASE_URL_UNPOOLED: db }, stdio: 'inherit' }
      );
      child.once('error', reject);
      child.once('exit', (status) => resolve(status ?? 1));
    });

    await admin.query(`DROP DATABASE ${database}`);
    process.exitCode = code;
  } finally {
    await admin?.end().catch(() => {});
    cluster?.stop();
  }
}

main().catch((error) => {
  console.error('✖', error.message);
  process.exitCode = 1;
});
