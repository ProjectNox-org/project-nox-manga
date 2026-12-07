#!/usr/bin/env node
/**
 * Project Nox — Motor de Expurgo Automático 24h (VPS-035..038)
 *
 * Políticas por categoria:
 *  - shared_tmp / var_tmp: temporários próprios descartáveis (TTL >= 24h)
 *  - manual_uploads: staging de upload manual (TTL >= 24h após terminalidade ou abandono validado no PG18; FAIL-CLOSED se PG indisponível)
 *  - private_chunks: sessões de chunks temporários (TTL >= 24h)
 *  - media_cache: cache local regenerável de mídia Telegram (cota máx. 1 GiB / idade > 7d, preservando < 24h)
 *
 * NUNCA toca: private-storage/production (Scans), private-storage/attachments,
 * PGDATA, pg_wal, releases ativos, sessões autenticadas ou /tmp global.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
export const ACTIVE_MANUAL_JOB_STATUSES = new Set([
  'UPLOADING',
  'PLANNING',
  'AWAITING_CONFIRM',
  'QUEUED',
  'PROCESSING'
]);

const FORBIDDEN_ROOTS = [
  '/srv/project-nox/private-storage/production',
  '/srv/project-nox/private-storage/attachments',
  '/var/lib/postgresql',
  '/srv/project-nox/releases',
  '/srv/project-nox/current',
  '/etc/nox'
];

export function isForbiddenPath(candidate) {
  const resolved = path.resolve(candidate);
  if (resolved === '/' || resolved === '/tmp' || resolved === '/var/tmp') return true;
  return FORBIDDEN_ROOTS.some((f) => resolved === f || resolved.startsWith(f + path.sep));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export async function acquireExclusiveLock(lockPath, staleMs = 2 * HOUR_MS) {
  await fsp.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o755 }).catch(() => {});
  const payload = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await fsp.open(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
      await handle.writeFile(payload, 'utf8');
      await handle.close();
      return {
        acquired: true,
        release: async () => {
          await fsp.unlink(lockPath).catch(() => {});
        }
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      const existing = await fsp.readFile(lockPath, 'utf8').catch(() => '');
      const st = await fsp.lstat(lockPath).catch(() => null);
      let stale = false;
      try {
        const parsed = JSON.parse(existing);
        if (parsed?.pid && !isPidAlive(Number(parsed.pid))) stale = true;
      } catch {
        if (st && Date.now() - st.mtimeMs > staleMs) stale = true;
      }
      if (st && Date.now() - st.mtimeMs > staleMs) stale = true;
      if (stale && attempt === 0) {
        await fsp.unlink(lockPath).catch(() => {});
        continue;
      }
      return { acquired: false, release: async () => {} };
    }
  }
  return { acquired: false, release: async () => {} };
}

export async function collectOpenFilePathsLinux() {
  const openPaths = new Set();
  if (process.platform !== 'linux') return openPaths;
  const procs = await fsp.readdir('/proc').catch(() => []);
  for (const p of procs) {
    if (!/^\d+$/.test(p)) continue;
    const fdDir = `/proc/${p}/fd`;
    const fds = await fsp.readdir(fdDir).catch(() => []);
    for (const fd of fds) {
      const target = await fsp.readlink(path.join(fdDir, fd)).catch(() => null);
      if (target && target.startsWith('/')) {
        openPaths.add(target.replace(/ \(deleted\)$/, ''));
      }
    }
  }
  return openPaths;
}

function isPathOrDescendantOpen(targetPath, openPaths) {
  if (!openPaths || openPaths.size === 0) return false;
  if (openPaths.has(targetPath)) return true;
  const prefix = targetPath + path.sep;
  for (const p of openPaths) {
    if (p.startsWith(prefix)) return true;
  }
  return false;
}

async function revalidateAndUnlinkFile(filePath, expectedStat, dryRun, summary) {
  const fresh = await fsp.lstat(filePath).catch((err) => {
    if (err?.code === 'ENOENT') return null;
    throw err;
  });
  if (!fresh) return; // Já removido (tolerante a reexecução)
  if (fresh.isSymbolicLink() || !fresh.isFile()) {
    summary.skippedUnsafe++;
    return;
  }
  if (
    fresh.ino !== expectedStat.ino ||
    fresh.dev !== expectedStat.dev ||
    Math.trunc(fresh.mtimeMs) !== Math.trunc(expectedStat.mtimeMs)
  ) {
    summary.skippedRace++;
    return;
  }
  summary.eligibleFiles++;
  summary.eligibleBytes += fresh.size;
  if (dryRun) return;
  try {
    await fsp.unlink(filePath);
    summary.removedFiles++;
    summary.freedBytes += fresh.size;
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    summary.errors.push({ path: filePath, code: err?.code || 'ERR', message: String(err?.message || err) });
  }
}

async function validateRootDir(rootPath, summary) {
  if (isForbiddenPath(rootPath)) {
    summary.skippedUnsafe++;
    return null;
  }
  const st = await fsp.lstat(rootPath).catch(() => null);
  if (!st) return null;
  if (st.isSymbolicLink() || !st.isDirectory()) {
    summary.skippedUnsafe++;
    return null;
  }
  const canonicalRoot = await fsp.realpath(rootPath);
  if (isForbiddenPath(canonicalRoot)) {
    summary.skippedUnsafe++;
    return null;
  }
  return { rootStat: st, canonicalRoot };
}

async function purgeRecursiveDirectory(options) {
  const {
    rootPath,
    ttlMs,
    nowMs,
    dryRun,
    maxDeletes,
    openPaths,
    summary
  } = options;

  const validated = await validateRootDir(rootPath, summary);
  if (!validated) return;
  const { rootStat, canonicalRoot } = validated;

  async function walk(currentDir, depth) {
    if (summary.removedFiles >= maxDeletes) return;
    const entries = await fsp.readdir(currentDir, { withFileTypes: true }).catch((err) => {
      summary.errors.push({ path: currentDir, code: err?.code || 'ERR', message: String(err?.message || err) });
      return [];
    });

    for (const entry of entries) {
      if (summary.removedFiles >= maxDeletes) break;
      if (entry.name === '.' || entry.name === '..' || entry.name.includes('\0')) continue;
      const fullPath = path.join(currentDir, entry.name);
      const st = await fsp.lstat(fullPath).catch(() => null);
      if (!st) continue;

      if (st.isSymbolicLink()) {
        summary.skippedSymlinks++;
        continue;
      }
      if (st.dev !== rootStat.dev) {
        summary.skippedCrossMount++;
        continue;
      }
      const parentReal = await fsp.realpath(path.dirname(fullPath)).catch(() => null);
      if (!parentReal || (parentReal !== canonicalRoot && !parentReal.startsWith(canonicalRoot + path.sep))) {
        summary.skippedUnsafe++;
        continue;
      }
      if (isPathOrDescendantOpen(fullPath, openPaths)) {
        summary.skippedOpen++;
        continue;
      }

      if (st.isDirectory()) {
        await walk(fullPath, depth + 1);
        if (!dryRun) {
          const remaining = await fsp.readdir(fullPath).catch(() => ['keep']);
          if (remaining.length === 0 && nowMs - st.mtimeMs >= ttlMs) {
            await fsp.rmdir(fullPath).catch(() => {});
          }
        }
      } else if (st.isFile()) {
        const ageMs = nowMs - st.mtimeMs;
        if (ageMs < ttlMs) {
          summary.preservedTooYoung++;
          continue;
        }
        await revalidateAndUnlinkFile(fullPath, st, dryRun, summary);
      }
    }
  }

  await walk(rootPath, 0);
}

async function purgeManualUploadsRoot(options) {
  const { rootPath, ttlMs, nowMs, dryRun, maxDeletes, openPaths, lookupManualJob, summary } = options;
  const validated = await validateRootDir(rootPath, summary);
  if (!validated) return;
  const { rootStat, canonicalRoot } = validated;

  const entries = await fsp.readdir(rootPath, { withFileTypes: true }).catch((err) => {
    summary.errors.push({ path: rootPath, code: err?.code || 'ERR', message: String(err?.message || err) });
    return [];
  });

  for (const entry of entries) {
    if (summary.removedFiles >= maxDeletes) break;
    const jobDir = path.join(rootPath, entry.name);
    const st = await fsp.lstat(jobDir).catch(() => null);
    if (!st) continue;
    if (st.isSymbolicLink()) {
      summary.skippedSymlinks++;
      continue;
    }
    if (st.dev !== rootStat.dev) {
      summary.skippedCrossMount++;
      continue;
    }
    const realJobDir = await fsp.realpath(jobDir).catch(() => null);
    if (!realJobDir || !realJobDir.startsWith(canonicalRoot + path.sep)) {
      summary.skippedUnsafe++;
      continue;
    }
    if (isPathOrDescendantOpen(jobDir, openPaths)) {
      summary.skippedOpen++;
      continue;
    }

    if (st.isFile()) {
      if (nowMs - st.mtimeMs < ttlMs) {
        summary.preservedTooYoung++;
        continue;
      }
      await revalidateAndUnlinkFile(jobDir, st, dryRun, summary);
      continue;
    }
    if (!st.isDirectory()) continue;

    // Consultar estado autoritativo no PostgreSQL; FAIL-CLOSED em erro de DB.
    let jobInfo;
    try {
      jobInfo = await lookupManualJob(entry.name);
    } catch (err) {
      summary.skippedDbUnavailable++;
      summary.errors.push({ path: jobDir, code: 'DB_UNAVAILABLE', message: String(err?.message || err) });
      continue;
    }

    if (jobInfo && ACTIVE_MANUAL_JOB_STATUSES.has(jobInfo.status)) {
      summary.skippedActiveJob++;
      continue;
    }

    const effectiveLastActivityMs = jobInfo?.lastActivityMs
      ? Math.max(jobInfo.lastActivityMs, st.mtimeMs)
      : st.mtimeMs;
    if (nowMs - effectiveLastActivityMs < ttlMs) {
      summary.preservedTooYoung++;
      continue;
    }

    // Revalidar identidade do diretório antes de purgar arquivos internos
    const freshDir = await fsp.lstat(jobDir).catch(() => null);
    if (!freshDir || freshDir.isSymbolicLink() || freshDir.ino !== st.ino || freshDir.dev !== st.dev) {
      summary.skippedRace++;
      continue;
    }

    await purgeRecursiveDirectory({
      rootPath: jobDir,
      ttlMs: 0, // Elegibilidade já validada por job terminal >= 24h
      nowMs,
      dryRun,
      maxDeletes,
      openPaths,
      summary
    });
    if (!dryRun) {
      const left = await fsp.readdir(jobDir).catch(() => ['keep']);
      if (left.length === 0) {
        await fsp.rmdir(jobDir).catch(() => {});
      }
    }
  }
}

async function purgeMediaCacheLru(options) {
  const { rootPath, maxBytes, maxAgeMs, minProtectMs, nowMs, dryRun, maxDeletes, openPaths, summary } = options;
  const validated = await validateRootDir(rootPath, summary);
  if (!validated) return;
  const { rootStat } = validated;

  const files = [];
  let totalBytes = 0;

  async function scan(dir) {
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const fp = path.join(dir, entry.name);
      const st = await fsp.lstat(fp).catch(() => null);
      if (!st) continue;
      if (st.isSymbolicLink()) {
        summary.skippedSymlinks++;
        continue;
      }
      if (st.dev !== rootStat.dev) {
        summary.skippedCrossMount++;
        continue;
      }
      if (st.isDirectory()) {
        await scan(fp);
      } else if (st.isFile()) {
        totalBytes += st.size;
        files.push({ fp, st });
      }
    }
  }
  await scan(rootPath);

  // Ordenar por último acesso/modificação mais antigo primeiro (LRU)
  files.sort((a, b) => a.st.mtimeMs - b.st.mtimeMs);

  for (const item of files) {
    if (summary.removedFiles >= maxDeletes) break;
    const ageMs = nowMs - item.st.mtimeMs;
    const overQuota = totalBytes > maxBytes;
    const expired = ageMs >= maxAgeMs;
    if (!overQuota && !expired) break;
    if (ageMs < minProtectMs) {
      summary.preservedTooYoung++;
      continue;
    }
    if (isPathOrDescendantOpen(item.fp, openPaths)) {
      summary.skippedOpen++;
      continue;
    }
    await revalidateAndUnlinkFile(item.fp, item.st, dryRun, summary);
    totalBytes -= item.st.size;
  }
}

export function createDefaultCategories() {
  return {
    sharedTmp: '/srv/project-nox/shared/tmp',
    varTmp: '/var/tmp/nox-tmp',
    manualUploads: '/srv/project-nox/private-storage/manual-uploads',
    privateChunks: '/srv/project-nox/private-storage/_chunks',
    mediaCache: '/srv/project-nox/shared/cache/media'
  };
}

export async function runPurge24h(options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const dryRun = Boolean(options.dryRun);
  const ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : DAY_MS;
  const maxDeletes = Number.isFinite(options.maxDeletes) ? options.maxDeletes : 5000;
  const mediaCacheMaxBytes = Number.isFinite(options.mediaCacheMaxBytes)
    ? options.mediaCacheMaxBytes
    : 1 * 1024 * 1024 * 1024;
  const mediaCacheMaxAgeMs = Number.isFinite(options.mediaCacheMaxAgeMs)
    ? options.mediaCacheMaxAgeMs
    : 7 * DAY_MS;
  const lockPath = options.lockPath || '/run/nox-purge-24h.lock';
  const categories = { ...createDefaultCategories(), ...(options.categories || {}) };

  const summary = {
    dryRun,
    startedAt: new Date(nowMs).toISOString(),
    skippedDueToLock: false,
    eligibleFiles: 0,
    eligibleBytes: 0,
    removedFiles: 0,
    freedBytes: 0,
    preservedTooYoung: 0,
    skippedActiveJob: 0,
    skippedDbUnavailable: 0,
    skippedOpen: 0,
    skippedSymlinks: 0,
    skippedCrossMount: 0,
    skippedUnsafe: 0,
    skippedRace: 0,
    errors: []
  };

  const lock = await acquireExclusiveLock(lockPath);
  if (!lock.acquired) {
    summary.skippedDueToLock = true;
    return summary;
  }

  try {
    const openPaths = options.openPathsProvider
      ? await options.openPathsProvider()
      : await collectOpenFilePathsLinux();

    if (categories.sharedTmp) {
      await purgeRecursiveDirectory({
        rootPath: categories.sharedTmp,
        ttlMs,
        nowMs,
        dryRun,
        maxDeletes,
        openPaths,
        summary
      });
    }
    if (categories.varTmp) {
      await purgeRecursiveDirectory({
        rootPath: categories.varTmp,
        ttlMs,
        nowMs,
        dryRun,
        maxDeletes,
        openPaths,
        summary
      });
    }
    if (categories.privateChunks) {
      await purgeRecursiveDirectory({
        rootPath: categories.privateChunks,
        ttlMs,
        nowMs,
        dryRun,
        maxDeletes,
        openPaths,
        summary
      });
    }
    if (categories.manualUploads) {
      const lookupManualJob = options.lookupManualJob || defaultPgLookupManualJob;
      await purgeManualUploadsRoot({
        rootPath: categories.manualUploads,
        ttlMs,
        nowMs,
        dryRun,
        maxDeletes,
        openPaths,
        lookupManualJob,
        summary
      });
    }
    if (categories.mediaCache) {
      await purgeMediaCacheLru({
        rootPath: categories.mediaCache,
        maxBytes: mediaCacheMaxBytes,
        maxAgeMs: mediaCacheMaxAgeMs,
        minProtectMs: ttlMs,
        nowMs,
        dryRun,
        maxDeletes,
        openPaths,
        summary
      });
    }
  } finally {
    await lock.release();
  }

  return summary;
}

let pgPool = null;
async function defaultPgLookupManualJob(jobId) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobId)) {
    return null;
  }
  const connStr = process.env.DATABASE_URL;
  if (!connStr) {
    throw new Error('DATABASE_URL_MISSING');
  }
  if (!pgPool) {
    let pgMod;
    try {
      pgMod = await import('pg');
    } catch {
      const fallbackPkg = process.env.NOX_PG_PACKAGE_JSON || '/srv/project-nox/current/package.json';
      const req = createRequire(fallbackPkg);
      pgMod = req('pg');
    }
    const Pool = pgMod.default?.Pool || pgMod.Pool;
    pgPool = new Pool({ connectionString: connStr, max: 2, connectionTimeoutMillis: 4000, query_timeout: 5000 });
  }
  const res = await pgPool.query(
    `SELECT status, EXTRACT(EPOCH FROM COALESCE(finished_at, updated_at, created_at)) * 1000 AS last_ms
     FROM public.manual_upload_jobs
     WHERE id = $1::uuid
     LIMIT 1`,
    [jobId]
  );
  const row = res.rows?.[0];
  if (!row) return null;
  return {
    status: String(row.status),
    lastActivityMs: Number(row.last_ms) || 0
  };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has('--dry-run') || !args.has('--apply');
  const lockPath = process.env.NOX_PURGE_LOCK_PATH || '/run/nox-purge-24h.lock';
  const result = await runPurge24h({ dryRun, lockPath });
  if (pgPool) {
    await pgPool.end().catch(() => {});
  }
  console.log(JSON.stringify(result));
  if (result.skippedDbUnavailable > 0 && result.removedFiles === 0 && !dryRun) {
    process.exitCode = 0; // Fail-closed seguro sem destruir dados
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(JSON.stringify({ fatal: String(err?.message || err) }));
    process.exit(1);
  });
}
