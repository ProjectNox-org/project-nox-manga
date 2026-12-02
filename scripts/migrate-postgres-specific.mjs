#!/usr/bin/env node
/**
 * Explicit, incremental PostgreSQL migration for the PG (Supabase/Postgres)
 * copies of a migration while the original YSQL runner
 * (`scripts/migrate-yugabyte.mjs`) stays untouched.
 *
 * Why a second mechanism: the YSQL runner scans `yugabyte/migrations`, writes
 * `public.nox_schema_migrations`, and is forbidden from `--all` here. Some
 * migrations must run against PostgreSQL with a different body (e.g. the
 * lockdown copy enables RLS; the YSQL copy cannot). Recording the YSQL
 * checksum for SQL that was never executed would forge history, so this tool
 * keeps a SEPARATE ledger and only ever stores the checksum of the bytes it
 * actually executed.
 *
 * Guarantees:
 *   - explicit files only (`--file`), never a directory scan, so a future
 *     migration cannot be picked up implicitly; every file must resolve inside
 *     `supabase/migrations` unless `--allow-outside` is passed for a fixture;
 *   - every `--file` of one invocation is applied in a SINGLE transaction, so
 *     the package is all-or-nothing: a failure on the last file rolls back the
 *     earlier files and every ledger row;
 *   - applying invocations are serialised by a session advisory lock taken
 *     before any statement, so two runs cannot race on `ensureLedger` (whose
 *     `CREATE TABLE IF NOT EXISTS` is not safe under concurrency) or on the
 *     classify→apply decision;
 *   - `lock_timeout` (and `statement_timeout` when given) are set as session
 *     defaults before any statement, including the read-only modes, so a run
 *     blocked on a lock fails instead of hanging;
 *   - idempotent: same filename + same checksum is skipped;
 *   - drift is rejected: same filename + different checksum aborts;
 *   - a file ending in ROLLBACK/ABORT is rejected, never recorded as applied;
 *   - reconciles with the YSQL runner ledger (`nox_schema_migrations`): a row
 *     for a file not yet in `nox_pg_migrations` must match the
 *     yugabyte/migrations checksum, otherwise the run aborts. A row equal to
 *     this tool's own guard checksum is accepted only together with the
 *     matching `nox_pg_migrations` row. Existing runner rows are never updated
 *     or deleted (human must resolve a real divergence);
 *   - `--dry-run`, `--status` and `--verify` run inside
 *     `BEGIN TRANSACTION READ ONLY` and never create the ledger;
 *   - `--verify` fails on drift, on runner-ledger divergence and on the real
 *     replay risk (PostgreSQL applied, runner ledger absent, YSQL counterpart
 *     exists) so CI blocks a later `migrate-yugabyte --all`;
 *   - on apply, a guard row is written to `nox_schema_migrations` with the
 *     checksum of the SQL just executed (never the YSQL checksum, never
 *     overwriting an existing row). `migrate-yugabyte` then SKIPS the file when
 *     it can prove the guard (same checksum and `source_path` equal to
 *     `supabase/migrations/<name>`), otherwise it hard-fails on the checksum
 *     mismatch; either way the YSQL variant is never replayed. A file applied
 *     via `--allow-outside` stores its real path, so the guard is not provable
 *     and the runner hard-fails (still fail-closed). Disable with
 *     `--no-runner-guard` if that ledger is not used in this database;
 *   - failures print the statement index and SQLSTATE with quoted literals
 *     redacted, never row data or PII.
 *
 * Usage:
 *   DATABASE_URL=postgresql://... node scripts/migrate-postgres-specific.mjs \
 *     --file supabase/migrations/20261130000000_auth_abuse_buckets.sql \
 *     --file supabase/migrations/20261130010000_auth_abuse_buckets_lockdown.sql
 *   node scripts/migrate-postgres-specific.mjs --file <sql> --dry-run|--status|--verify
 *   node scripts/migrate-postgres-specific.mjs --allow-outside --file scripts/fixture.sql
 *     (fixtures only; the guard cannot be proven for such a path)
 *
 * Remote hosts are refused unless BOTH `--allow-remote` and
 * `NOX_MIGRATION_ALLOW_REMOTE=1` are given; a production run is never implicit.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { assertLocalDevDatabaseUrl } from './lib/dev-safety.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const yugabyteMigrationsDir = path.join(root, 'yugabyte', 'migrations');
const migrationsDir = path.join(root, 'supabase', 'migrations');
const LEDGER = 'public.nox_pg_migrations';
const RUNNER_LEDGER = 'public.nox_schema_migrations';
const FILENAME_RE = /^\d+_[a-z0-9_]+\.sql$/i;
// Session-scoped advisory lock: one applying invocation at a time per database.
const ADVISORY_LOCK_KEY = '7284510936117';

const argv = process.argv.slice(2);
const args = new Set(argv);
const files = argv.flatMap((arg, index) => (arg === '--file' ? [argv[index + 1]] : [])).filter(Boolean);
const dryRun = args.has('--dry-run');
const statusOnly = args.has('--status');
const verifyOnly = args.has('--verify');
const allowRemote = args.has('--allow-remote');
const allowOutside = args.has('--allow-outside');
const runnerGuard = !args.has('--no-runner-guard');
const lockTimeout = readMillis('--lock-timeout', 5000);
const statementTimeout = readMillis('--statement-timeout', 0);

function readMillis(flag, fallback) {
  const index = argv.indexOf(flag);
  if (index === -1) return fallback;
  const raw = argv[index + 1];
  if (!raw || !/^\d+$/.test(raw)) throw new Error(`${flag} requires an integer number of milliseconds`);
  return Number(raw);
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function redact(text) {
  return String(text)
    .replace(/'(?:[^']|'')*'/g, "'…'")
    .replace(/\s+/g, ' ')
    .slice(0, 240);
}

// Splits SQL at semicolons outside quotes, comments and dollar-quoted blocks.
// Copied from the YSQL runner on purpose: importing it would modify the runner.
function splitSqlStatements(sql) {
  const statements = [];
  let start = 0;
  let index = 0;
  let state = 'normal';
  let dollarTag = '';
  while (index < sql.length) {
    const char = sql[index];
    const next = sql[index + 1];
    if (state === 'line-comment') {
      if (char === '\n') state = 'normal';
      index += 1;
      continue;
    }
    if (state === 'block-comment') {
      if (char === '*' && next === '/') {
        state = 'normal';
        index += 2;
      } else index += 1;
      continue;
    }
    if (state === 'single') {
      if (char === "'" && next === "'") index += 2;
      else if (char === "'") {
        state = 'normal';
        index += 1;
      } else index += 1;
      continue;
    }
    if (state === 'double') {
      if (char === '"' && next === '"') index += 2;
      else if (char === '"') {
        state = 'normal';
        index += 1;
      } else index += 1;
      continue;
    }
    if (state === 'dollar') {
      if (sql.startsWith(dollarTag, index)) {
        index += dollarTag.length;
        state = 'normal';
      } else index += 1;
      continue;
    }
    if (char === '-' && next === '-') {
      state = 'line-comment';
      index += 2;
      continue;
    }
    if (char === '/' && next === '*') {
      state = 'block-comment';
      index += 2;
      continue;
    }
    if (char === "'") {
      state = 'single';
      index += 1;
      continue;
    }
    if (char === '"') {
      state = 'double';
      index += 1;
      continue;
    }
    if (char === '$') {
      const tag = sql.slice(index).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/)?.[0];
      if (tag) {
        dollarTag = tag;
        state = 'dollar';
        index += tag.length;
        continue;
      }
    }
    if (char === ';') {
      const statement = sql.slice(start, index + 1).trim();
      if (statement) statements.push(statement);
      start = index + 1;
    }
    index += 1;
  }
  const tail = sql.slice(start).trim();
  if (tail) statements.push(tail);
  return statements;
}

function stripControl(statement) {
  return statement.replace(/;+\s*$/, '').trim();
}

const isBegin = (s) => /^(BEGIN|START\s+TRANSACTION)\b/i.test(stripControl(s));
const isEnd = (s) => /^(COMMIT|END|ROLLBACK|ABORT)\b/i.test(stripControl(s));

/**
 * Returns the DDL statements to run inside our own transaction. A leading
 * BEGIN (and trailing COMMIT/END) is dropped because this tool owns the
 * transaction; any other transaction control mid-file means the file expects
 * several transactions, which cannot be applied atomically, so it is rejected.
 */
function statementsForTransaction(sql) {
  const raw = splitSqlStatements(sql);
  let first = 0;
  let last = raw.length;
  while (first < last && isBegin(raw[first])) first += 1;
  while (last > first && isEnd(raw[last - 1])) {
    if (/^(ROLLBACK|ABORT)\b/i.test(stripControl(raw[last - 1]))) {
      throw new Error(
        `${raw[last - 1].trim().split(/\s+/)[0].toUpperCase()} at the end of the file cannot be recorded as applied; remove it or use --dry-run`
      );
    }
    last -= 1;
  }
  const body = raw.slice(first, last);
  for (const [index, statement] of body.entries()) {
    if (isBegin(statement) || isEnd(statement)) {
      throw new Error(
        `unsupported mid-file transaction control at statement ${index + 1}; refusing to apply non-atomically`
      );
    }
  }
  return body;
}

function loadFile(file) {
  const resolved = fs.realpathSync(path.resolve(root, file));
  const relative = path.relative(root, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`refusing file outside the repository: ${file}`);
  }
  if (!FILENAME_RE.test(path.basename(resolved))) {
    throw new Error(`migration filename must look like 20260101000000_name.sql: ${file}`);
  }
  const outside = path.relative(migrationsDir, resolved).startsWith('..');
  if (outside && !allowOutside) {
    throw new Error(`refusing file outside supabase/migrations: ${file} (pass --allow-outside only for fixtures)`);
  }
  const bytes = fs.readFileSync(resolved);
  return { name: path.basename(resolved), relative, sql: bytes.toString('utf8'), checksum: sha256(bytes) };
}

function yugabyteChecksum(name) {
  const candidate = path.join(yugabyteMigrationsDir, name);
  if (!fs.existsSync(candidate)) return null;
  return sha256(fs.readFileSync(candidate));
}

async function ensureLedger(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${LEDGER} (
      filename text PRIMARY KEY,
      checksum text NOT NULL,
      source_path text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
}

async function tableExists(client, regclass) {
  const result = await client.query('SELECT to_regclass($1) IS NOT NULL AS present', [regclass]);
  return result.rows[0].present;
}

async function runnerLedgerRow(client, name) {
  if (!(await tableExists(client, RUNNER_LEDGER))) return null;
  const result = await client.query(
    `SELECT checksum FROM ${RUNNER_LEDGER} WHERE filename = $1`,
    [name]
  );
  return result.rows[0] ?? null;
}

async function pgLedgerRow(client, name) {
  if (!(await tableExists(client, LEDGER))) return null;
  const result = await client.query(
    `SELECT checksum FROM ${LEDGER} WHERE filename = $1`,
    [name]
  );
  return result.rows[0] ?? null;
}

/** Returns 'applied' | 'pending' | throws on drift/divergence. Never writes the runner ledger. */
async function classify(client, migration) {
  const pgRow = await pgLedgerRow(client, migration.name);
  if (pgRow) {
    if (pgRow.checksum !== migration.checksum) {
      throw new Error(
        `drift: ${migration.name} was applied with a different checksum in ${LEDGER}; create a new migration, do not edit history`
      );
    }
    return 'applied';
  }
  const runnerRow = await runnerLedgerRow(client, migration.name);
  if (runnerRow) {
    const expected = yugabyteChecksum(migration.name);
    if (expected === null) {
      throw new Error(
        `divergence: ${migration.name} is in ${RUNNER_LEDGER} but has no yugabyte/migrations copy; resolve by hand`
      );
    }
    if (runnerRow.checksum !== expected) {
      throw new Error(
        `divergence: ${RUNNER_LEDGER} checksum for ${migration.name} does not match yugabyte/migrations; the runner ledger was changed. Resolve by hand; this tool will not overwrite it`
      );
    }
    // The runner recorded the YSQL body. The PostgreSQL body may differ
    // (e.g. RLS), so it still needs to run here.
  }
  return 'pending';
}

/**
 * Writes a fail-closed guard row into the YSQL runner ledger ONLY with the
 * checksum of the SQL this tool just executed (never the YSQL checksum and
 * never overwriting an existing row). The runner then refuses `--all` instead
 * of replaying the YSQL variant. Returns 'present' | 'inserted' | 'no-counterpart'.
 */
async function recordRunnerGuard(client, migration) {
  const yugabyte = yugabyteChecksum(migration.name);
  if (yugabyte === null) return 'no-counterpart';
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${RUNNER_LEDGER} (
      filename text PRIMARY KEY,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  const existing = await runnerLedgerRow(client, migration.name);
  if (existing) return 'present';
  await client.query(
    `INSERT INTO ${RUNNER_LEDGER} (filename, checksum) VALUES ($1, $2)`,
    [migration.name, migration.checksum]
  );
  return 'inserted';
}

/**
 * Applies every pending file in ONE transaction. A failure anywhere rolls the
 * whole package back, so `--file a --file b` can no longer leave `a` applied
 * when `b` fails. All SQL is parsed before BEGIN, so a malformed file never
 * executes DDL. Returns [name, guard] pairs for the files actually applied.
 */
async function applyAll(client, pending, guardEnabled) {
  const plan = pending.map((migration) => ({ migration, statements: statementsForTransaction(migration.sql) }));
  for (const { migration, statements } of plan) {
    if (!statements.length) throw new Error(`${migration.name} contains no executable statements`);
  }
  const guards = [];
  let current = { name: plan[0].migration.name, index: 0, total: 1 };
  await client.query('BEGIN');
  try {
    for (const { migration, statements } of plan) {
      for (const [index, statement] of statements.entries()) {
        current = { name: migration.name, index, total: statements.length };
        await client.query(statement);
      }
      await client.query(
        `INSERT INTO ${LEDGER} (filename, checksum, source_path) VALUES ($1, $2, $3)`,
        [migration.name, migration.checksum, migration.relative]
      );
      guards.push([migration.name, guardEnabled ? await recordRunnerGuard(client, migration) : 'disabled']);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    const code = error && typeof error === 'object' && 'code' in error ? error.code : 'unknown';
    const message = error instanceof Error ? error.message : 'unknown error';
    throw new Error(
      `${current.name} failed at statement ${current.index + 1}/${current.total} [${code}]: ${redact(message)}`,
      { cause: error }
    );
  }
  return guards;
}

/** Enforced preflight shared by --verify and the runner-guard. Never writes. */
async function verify(client, migrations) {
  const problems = [];
  const notes = [];
  for (const migration of migrations) {
    const pgRow = await pgLedgerRow(client, migration.name);
    const runnerRow = await runnerLedgerRow(client, migration.name);
    const yugabyte = yugabyteChecksum(migration.name);

    // Drift inside our own ledger.
    if (pgRow && pgRow.checksum !== migration.checksum) {
      problems.push(
        `drift: ${migration.name} is recorded in ${LEDGER} with a different checksum than the current file`
      );
    }
    // Integrity of the YSQL runner ledger (never rewritten by this tool).
    if (runnerRow) {
      if (yugabyte === null) {
        problems.push(
          `divergence: ${migration.name} is in ${RUNNER_LEDGER} but has no yugabyte/migrations copy`
        );
      } else if (runnerRow.checksum !== yugabyte) {
        // A row whose checksum equals the executed PostgreSQL checksum is this
        // tool's own fail-closed guard, not tampering.
        const isGuard = Boolean(pgRow) && runnerRow.checksum === pgRow.checksum;
        if (!isGuard) {
          problems.push(
            `divergence: ${RUNNER_LEDGER} checksum for ${migration.name} does not match yugabyte/migrations; the runner ledger was changed`
          );
        }
      }
    }
    // Real replay risk: PostgreSQL applied, runner ledger absent, counterpart
    // exists, so `migrate-yugabyte.mjs --all` would reapply the YSQL variant.
    if (pgRow && !runnerRow && yugabyte !== null) {
      problems.push(
        `replay risk: ${migration.name} is applied by this tool but absent from ${RUNNER_LEDGER}; migrate-yugabyte --all would reapply the YSQL variant`
      );
    }
    if (!pgRow && runnerRow) {
      notes.push(`note: ${migration.name} is applied by the YSQL runner; the PostgreSQL variant is still pending`);
    }
  }
  return { problems, notes };
}

async function main() {
  if (!files.length) {
    console.error('usage: migrate-postgres-specific.mjs --file <sql> [--file <sql>] [--dry-run|--status|--verify]');
    process.exit(2);
  }
  if ([dryRun, statusOnly, verifyOnly].filter(Boolean).length > 1) {
    console.error('choose at most one of --dry-run, --status, --verify');
    process.exit(2);
  }
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('DATABASE_URL is required');
    process.exit(2);
  }
  if (!allowRemote) {
    assertLocalDevDatabaseUrl(databaseUrl);
  } else if (process.env.NOX_MIGRATION_ALLOW_REMOTE !== '1') {
    console.error('remote migration refused: set NOX_MIGRATION_ALLOW_REMOTE=1 to confirm');
    process.exit(2);
  }

  const migrations = files.map(loadFile);
  const client = new pg.Client({
    connectionString: databaseUrl,
    application_name: 'project-nox-pg-specific-migration',
    connectionTimeoutMillis: 15_000
  });

  await client.connect();
  const readOnly = verifyOnly || statusOnly || dryRun;
  try {
    const { rows } = await client.query('SELECT current_user AS user, current_database() AS db');
    console.log(`connected as ${rows[0].user} to ${rows[0].db}`);

    // Session defaults, set before any statement (including read-only modes and
    // ensureLedger) so a blocked run fails instead of hanging forever.
    await client.query(`SET lock_timeout = '${lockTimeout}ms'`);
    if (statementTimeout > 0) await client.query(`SET statement_timeout = '${statementTimeout}ms'`);
    if (!readOnly) await client.query('SELECT pg_advisory_lock($1::bigint)', [ADVISORY_LOCK_KEY]);

    if (readOnly) await client.query('BEGIN TRANSACTION READ ONLY');
    try {
      if (verifyOnly) {
        const { problems, notes } = await verify(client, migrations);
        for (const note of notes) console.log(note);
        if (problems.length) {
          for (const problem of problems) console.error(`✖ ${problem}`);
          process.exitCode = 1;
        } else {
          console.log('verify: no drift, divergence or replay risk for the given files');
        }
        return;
      }

      if (!readOnly) await ensureLedger(client);

      const results = [];
      const pending = [];
      for (const migration of migrations) {
        const state = await classify(client, migration);
        results.push({ migration, state });
        if (state === 'applied') console.log(`skip ${migration.name} (already applied, checksum matches)`);
        else if (statusOnly) console.log(`pending ${migration.name}`);
        else if (dryRun) console.log(`ready ${migration.name} (no DDL executed)`);
        else pending.push(migration);
      }
      if (pending.length) {
        for (const [name, guard] of await applyAll(client, pending, runnerGuard)) {
          console.log(`applied ${name}`);
          if (guard === 'inserted') {
            console.log(
              `guard ${name}: recorded the executed checksum in ${RUNNER_LEDGER} so the YSQL runner fails closed`
            );
          }
        }
      }
      if (statusOnly) {
        const applied = results.filter((r) => r.state === 'applied').length;
        console.log(`status: ${applied} applied, ${results.length - applied} pending`);
      } else if (dryRun) {
        const applied = results.filter((r) => r.state === 'applied').length;
        console.log(`dry-run: ${applied} already applied, ${results.length - applied} pending`);
      }
    } finally {
      // Read-only modes never commit DDL; ROLLBACK is the safe terminator.
      if (readOnly) await client.query('ROLLBACK').catch(() => {});
    }
  } finally {
    if (!readOnly) {
      await client.query('SELECT pg_advisory_unlock($1::bigint)', [ADVISORY_LOCK_KEY]).catch(() => {});
    }
    await client.end();
  }
}

main().catch((error) => {
  console.error(`✖ ${redact(error instanceof Error ? error.message : error)}`);
  process.exitCode = 1;
});
