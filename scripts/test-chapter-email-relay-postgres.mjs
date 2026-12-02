#!/usr/bin/env node
/**
 * Chapter e-mail relay on a REAL PostgreSQL: boots a fresh ephemeral cluster
 * (initdb/pg_ctl, unix socket only) under the Nox workspace `temporarios/`,
 * runs tests/chapter-email-relay.db.test.ts and destroys the cluster. It never
 * touches .pg-isolated, .local-pg, any existing server, production or the
 * Importer, and never uses --all.
 *
 * Fails (exit 1) when initdb/pg_ctl are missing, the cluster cannot start, or
 * any case fails — the suite is never silently skipped.
 *
 * Usage: node scripts/test-chapter-email-relay-postgres.mjs
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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
  const scratchRoot = path.resolve(ROOT, '..', '..', 'temporarios');
  fs.mkdirSync(scratchRoot, { recursive: true, mode: 0o700 });
  const baseDir = fs.mkdtempSync(path.join(scratchRoot, 'nox-chapter-relay-'));
  const socketDir = '/tmp/opencode';
  fs.mkdirSync(socketDir, { recursive: true, mode: 0o700 });
  const dataDir = path.join(baseDir, 'data');
  const port = await freePort();
  const stop = () => {
    spawnSync('pg_ctl', ['-D', dataDir, '-m', 'immediate', 'stop'], { encoding: 'utf8', stdio: 'pipe' });
    fs.rmSync(baseDir, { recursive: true, force: true });
  };
  run('initdb', ['-D', dataDir, '-U', 'postgres', '--no-locale', '-E', 'UTF8', '-A', 'trust'], { stdio: 'pipe' });
  try {
    run(
      'pg_ctl',
      [
        '-D',
        dataDir,
        '-l',
        path.join(baseDir, 'postgres.log'),
        '-o',
        `-p ${port} -c listen_addresses='127.0.0.1' -c unix_socket_directories=${socketDir} -c fsync=off`,
        '-w',
        'start'
      ],
      { stdio: 'pipe' }
    );
  } catch (error) {
    stop();
    throw error;
  }
  return { baseDir, port, stop };
}

async function main() {
  const cluster = await startCluster();
  try {
    const database = `nox_chapter_relay_${process.pid}`;
    const admin = new pg.Client({ host: '127.0.0.1', port: cluster.port, user: 'postgres', database: 'postgres' });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${database}`);
    } finally {
      await admin.end();
    }
    const url = `postgresql://postgres@127.0.0.1:${cluster.port}/${database}`;
    run('npx', ['vitest', 'run', 'tests/chapter-email-relay.db.test.ts'], {
      cwd: ROOT,
      stdio: 'inherit',
      env: { ...process.env, CHAPTER_EMAIL_TEST_DATABASE_URL: url }
    });
    console.log(`\n✔ chapter e-mail relay suite passed on isolated PostgreSQL (${cluster.baseDir})`);
  } finally {
    cluster.stop();
  }
}

main().catch((error) => {
  console.error(`\nFAIL: ${error.message}`);
  process.exit(1);
});
