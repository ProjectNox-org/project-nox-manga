#!/usr/bin/env node
/**
 * Email uniqueness on a REAL PostgreSQL: verifies the versioned migration that makes
 * auth.users.email unique case-insensitively.
 *
 * Real server, not PGlite: an ephemeral cluster is created with initdb/pg_ctl under
 * /tmp/opencode and destroyed afterwards, so nothing outside the scratch database is
 * touched. Set TEST_DATABASE_URL (localhost only) to reuse an existing local server
 * instead; the script still creates and drops its own throwaway database.
 *
 * Covered: duplicate pre-check aborts with the conflicts listed; mixed-case collision
 * raises 23505 on auth_users_email_lower_uidx; concurrent inserts of the same address
 * yield exactly one row; NULL e-mails stay multi-allowed; stored casing is untouched;
 * re-applying the migration is a no-op; the yugabyte copy behaves identically.
 *
 * Usage: npm run test:email-uniqueness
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
const MIGRATIONS = [
  'supabase/migrations/20261129234500_auth_users_email_lower_unique.sql',
  'yugabyte/migrations/20261129234500_auth_users_email_lower_unique.sql'
];
const INDEX = 'auth_users_email_lower_uidx';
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

async function startCluster() {
  const scratchRoot = fs.existsSync('/tmp/opencode') ? '/tmp/opencode' : os.tmpdir();
  const baseDir = fs.mkdtempSync(path.join(scratchRoot, 'nox-email-uniq-'));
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

async function connect(url) {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5_000 });
  await client.connect();
  return client;
}

async function expectDupError(fn, label) {
  try {
    await fn();
  } catch (error) {
    assert.equal(error.code, '23505', `${label}: esperado 23505, veio ${error.code}: ${error.message}`);
    assert.equal(error.constraint, INDEX, `${label}: índice inesperado ${error.constraint}`);
    return error;
  }
  assert.fail(`${label}: nenhuma violação de unicidade foi levantada`);
}

async function expectMigrationRejected(client, sqlText, reason) {
  try {
    await client.query(sqlText);
  } catch (error) {
    assert.match(error.message, /e-mail uniqueness blocked/);
    assert.match(error.message, reason);
    assert.doesNotMatch(error.message, /@/);
    await client.query('ROLLBACK');
    return error;
  }
  assert.fail(`migration accepted an index it must reject (${reason})`);
}

async function indexState(client) {
  const { rows } = await client.query(
    `SELECT i.indisunique AS unique, i.indisvalid AS valid, pg_get_indexdef(i.indexrelid) AS def
       FROM pg_index i WHERE i.indexrelid = 'auth.${INDEX}'::regclass`
  );
  return rows[0];
}

async function main() {
  let cluster;
  let admin;
  let db;
  const database = `nox_email_uniq_${process.pid}`;
  try {
    if (process.env.TEST_DATABASE_URL) {
      assertLocal(process.env.TEST_DATABASE_URL);
      admin = await connect(process.env.TEST_DATABASE_URL);
      const parsed = new URL(process.env.TEST_DATABASE_URL);
      db = { ...parsed, pathname: `/${database}` }.toString();
    } else {
      cluster = await startCluster();
      admin = await connect(cluster.url);
      db = `${cluster.url.slice(0, -'/postgres'.length)}/${database}`;
    }
    await admin.query(`CREATE DATABASE ${database}`);
    const client = await connect(db);
    try {
      await client.query(`CREATE SCHEMA auth; CREATE TABLE auth.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text);`);
      ok('isolated PostgreSQL fixture ready', (await client.query('select version()')).rows[0].version.split(',')[0]);

      const sql = Object.fromEntries(MIGRATIONS.map((file) => [file, fs.readFileSync(path.join(ROOT, file), 'utf8')]));

      // Duplicates already in the table must abort the migration, reporting counts
      // only: an error message is a log line, never a place for addresses.
      await client.query(`INSERT INTO auth.users (email) VALUES ('Dup@Example.com'), ('dup@example.COM')`);
      await assert.rejects(
        () => client.query(sql[MIGRATIONS[0]]),
        (error) => {
          assert.match(error.message, /1 case-insensitive duplicate group\(s\) over 2 row\(s\)/);
          assert.doesNotMatch(error.message, /@/);
          assert.doesNotMatch(error.message, /example/i);
          return true;
        }
      );
      ok('pre-check aborts with counts only, no address in the error', '1 group / 2 rows');
      // The failed migration leaves its BEGIN transaction open; a runner rolls back,
      // this scratch client does it explicitly before continuing.
      await client.query('ROLLBACK');

      // Cleanup only inside this scratch fixture; the migration itself never rewrites data.
      await client.query(`DELETE FROM auth.users WHERE lower(email) = 'dup@example.com'`);
      await client.query(sql[MIGRATIONS[0]]);
      await client.query(sql[MIGRATIONS[0]]);
      ok('migration applies and re-applies idempotently, accepting its own correct index');

      // Fail-closed: an index with the expected name but the wrong definition must
      // abort the migration and must never be dropped, rebuilt or "adopted".
      await client.query(`DROP INDEX auth.${INDEX}`);
      await client.query(`CREATE INDEX ${INDEX} ON auth.users (email)`);
      await expectMigrationRejected(client, sql[MIGRATIONS[0]], /it is not unique/);
      let state = await indexState(client);
      assert.equal(state.unique, false, 'o índice não-unique foi substituído');
      assert.match(state.def, /\(email\)$/, `definição alterada: ${state.def}`);
      ok('non-unique same-name index rejected and left untouched');

      await client.query(`DROP INDEX auth.${INDEX}`);
      await client.query(`CREATE UNIQUE INDEX ${INDEX} ON auth.users (email)`);
      await expectMigrationRejected(client, sql[MIGRATIONS[0]], /not a single expression key/);
      await client.query(`INSERT INTO auth.users (email) VALUES ('Wrong@Example.com'), ('wrong@example.com')`);
      await client.query(`DELETE FROM auth.users WHERE lower(email) = 'wrong@example.com'`);
      ok('unique index on the wrong column rejected, case-sensitive behaviour preserved');

      // A failed CONCURRENTLY build leaves a correct-looking but invalid index.
      await client.query(`DROP INDEX auth.${INDEX}`);
      await client.query(`CREATE UNIQUE INDEX ${INDEX} ON auth.users (lower(email))`);
      let catalogWritable = true;
      try {
        await client.query(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'auth.${INDEX}'::regclass`);
      } catch (error) {
        catalogWritable = false;
        console.log(`  (invalid-index scenario skipped: ${error.message})`);
      }
      if (catalogWritable) {
        await expectMigrationRejected(client, sql[MIGRATIONS[0]], /invalid or not ready/);
        state = await indexState(client);
        assert.equal(state.valid, false, 'o índice inválido foi recriado silenciosamente');
        ok('invalid index rejected and left for a deliberate rebuild');
      }

      // NULLS NOT DISTINCT would silently forbid several NULL e-mails (Postgres >= 15).
      await client.query(`DROP INDEX auth.${INDEX}`);
      let nullsNotDistinctSupported = false;
      try {
        await client.query(`CREATE UNIQUE INDEX ${INDEX} ON auth.users (lower(email)) NULLS NOT DISTINCT`);
        nullsNotDistinctSupported = true;
      } catch (error) {
        console.log(`  (NULLS NOT DISTINCT scenario skipped: ${error.message})`);
      }
      if (nullsNotDistinctSupported) {
        await expectMigrationRejected(client, sql[MIGRATIONS[0]], /NULLS NOT DISTINCT/);
        ok('NULLS NOT DISTINCT index rejected (would break multi-NULL contract)');
      }

      // Back to a clean, verified index for the behavioural checks below.
      await client.query(`DROP INDEX IF EXISTS auth.${INDEX}`);
      await client.query(sql[MIGRATIONS[0]]);
      ok('migration succeeds again once the bad index is dropped by the operator');

      await client.query(`INSERT INTO auth.users (email) VALUES ('Mixed.Case@Example.com')`);
      const stored = (await client.query(`SELECT email FROM auth.users WHERE lower(email) = 'mixed.case@example.com'`)).rows[0].email;
      assert.equal(stored, 'Mixed.Case@Example.com');
      ok('existing row keeps its original casing', stored);

      await expectDupError(() => client.query(`INSERT INTO auth.users (email) VALUES ('mixed.case@EXAMPLE.com')`), 'mixed-case insert');
      ok('mixed-case duplicate insert rejected with 23505', INDEX);

      await client.query(`INSERT INTO auth.users (email) VALUES ('second@example.com')`);
      await expectDupError(
        () => client.query(`UPDATE auth.users SET email = 'SECOND@Example.com' WHERE lower(email) = 'mixed.case@example.com'`),
        'mixed-case update'
      );
      ok('mixed-case duplicate update rejected with 23505', INDEX);

      await client.query(`INSERT INTO auth.users (email) VALUES (NULL), (NULL)`);
      ok('NULL e-mails remain multi-allowed');

      for (let round = 1; round <= 3; round += 1) {
        const address = `race${round}@Example.com`;
        const query = (value) => async () => {
          const peer = await connect(db);
          try {
            return await peer.query('INSERT INTO auth.users (email) VALUES ($1)', [value]);
          } finally {
            await peer.end();
          }
        };
        const results = await Promise.allSettled([query(address)(), query(address.toLowerCase())()]);
        const fulfilled = results.filter((r) => r.status === 'fulfilled').length;
        const conflicts = results.filter((r) => r.status === 'rejected' && r.reason?.code === '23505' && r.reason?.constraint === INDEX);
        assert.equal(fulfilled, 1, `round ${round}: ${fulfilled} inserts vencedores`);
        assert.equal(conflicts.length, 1, `round ${round}: ${conflicts.length} conflitos 23505`);
      }
      ok('concurrent mixed-case inserts: exactly one wins, three rounds');

      const dupes = await client.query(`SELECT lower(email) AS e FROM auth.users WHERE email IS NOT NULL GROUP BY 1 HAVING count(*) > 1`);
      assert.equal(dupes.rowCount, 0);
      ok('no case-insensitive duplicates remain in the fixture');

      // The yugabyte copy must produce the same guarantee.
      await client.query(`DROP INDEX auth.${INDEX}`);
      await client.query(sql[MIGRATIONS[1]]);
      await client.query(sql[MIGRATIONS[1]]);
      await expectDupError(() => client.query(`INSERT INTO auth.users (email) VALUES ('RACE1@example.com')`), 'yugabyte copy insert');
      ok('yugabyte copy applies idempotently and enforces the same index');
    } finally {
      await client.end();
    }
    console.log(`\nPASS: ${checks.length} checks on real PostgreSQL; scratch database dropped, no data outside it touched.`);
  } finally {
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`).catch(() => {});
      await admin.end().catch(() => {});
    }
    cluster?.stop();
  }
}

main().catch((error) => {
  console.error(`FAIL: ${error.message}`);
  process.exitCode = 1;
});
