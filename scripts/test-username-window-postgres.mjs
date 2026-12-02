#!/usr/bin/env node
/**
 * Username release window on a REAL PostgreSQL: boots a fresh ephemeral cluster
 * (initdb/pg_ctl under /tmp/opencode, unix socket only), runs
 * tests/username-window.db.test.ts with USERNAME_WINDOW_TEST_REQUIRE=1 and
 * destroys the cluster. It never touches .pg-isolated, any existing server or
 * production, and never uses --all.
 *
 * Fails (exit 1) when initdb/pg_ctl are missing, the cluster cannot start, or
 * any case fails — the suite is never silently skipped.
 *
 * Usage: npm run test:username-window
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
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
  const scratchRoot = fs.existsSync('/tmp/opencode') ? '/tmp/opencode' : os.tmpdir();
  const baseDir = fs.mkdtempSync(path.join(scratchRoot, 'nox-username-window-'));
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
        `-p ${port} -c listen_addresses='' -c unix_socket_directories=${baseDir} -c fsync=off`,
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
    const database = `nox_username_window_${process.pid}`;
    const admin = new pg.Client({ host: cluster.baseDir, port: cluster.port, user: 'postgres', database: 'postgres' });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${database}`);
    } finally {
      await admin.end();
    }

    const url = `postgresql://postgres@/${database}?host=${encodeURIComponent(cluster.baseDir)}&port=${cluster.port}`;
    run('npx', ['vitest', 'run', 'tests/username-window.db.test.ts'], {
      cwd: ROOT,
      stdio: 'inherit',
      env: {
        ...process.env,
        USERNAME_WINDOW_TEST_DATABASE_URL: url,
        USERNAME_WINDOW_TEST_REQUIRE: '1'
      }
    });
    console.log(`\n✔ username window suite passed on isolated PostgreSQL (${cluster.baseDir})`);
  } finally {
    cluster.stop();
  }
}

main().catch((error) => {
  console.error(`\nFAIL: ${error.message}`);
  process.exit(1);
});
