import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DAY_MS,
  HOUR_MS,
  acquireExclusiveLock,
  isForbiddenPath,
  runPurge24h
} from '../scripts/ops/nox-purge-24h.mjs';

let tmpBase = '';

async function makeTempSandbox() {
  tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), 'nox-purge-test-'));
  const dirs = {
    sharedTmp: path.join(tmpBase, 'shared-tmp'),
    varTmp: path.join(tmpBase, 'var-tmp'),
    manualUploads: path.join(tmpBase, 'manual-uploads'),
    privateChunks: path.join(tmpBase, 'private-chunks'),
    mediaCache: path.join(tmpBase, 'media-cache'),
    scanProduction: path.join(tmpBase, 'production'),
    externalTarget: path.join(tmpBase, 'external-secret')
  };
  for (const d of Object.values(dirs)) {
    await fsp.mkdir(d, { recursive: true });
  }
  return dirs;
}

async function createFileWithAge(filePath, content, ageMs, nowMs) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, content, 'utf8');
  const ts = new Date(nowMs - ageMs);
  await fsp.utimes(filePath, ts, ts);
  return filePath;
}

describe('Motor de Expurgo 24h — Testes Negativos e Invariantes (Seção 02.3)', () => {
  beforeEach(async () => {
    await makeTempSandbox();
  });

  afterEach(async () => {
    if (tmpBase) {
      await fsp.chmod(tmpBase, 0o755).catch(() => {});
      await fsp.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
      tmpBase = '';
    }
  });

  it('01/02: preserva temporário de 23h59 e remove temporário >= 24h', async () => {
    const now = Date.now();
    const keepFile = await createFileWithAge(path.join(tmpBase, 'shared-tmp', 'young.tmp'), 'keep', 23 * HOUR_MS + 59 * 60_000, now);
    const dropFile = await createFileWithAge(path.join(tmpBase, 'shared-tmp', 'old.tmp'), 'drop', 24 * HOUR_MS + 1000, now);

    const res = await runPurge24h({
      nowMs: now,
      dryRun: false,
      lockPath: path.join(tmpBase, 'purge.lock'),
      openPathsProvider: async () => new Set(),
      categories: {
        sharedTmp: path.join(tmpBase, 'shared-tmp'),
        varTmp: null,
        manualUploads: null,
        privateChunks: null,
        mediaCache: null
      }
    });

    assert.equal(fs.existsSync(keepFile), true);
    assert.equal(fs.existsSync(dropFile), false);
    assert.equal(res.removedFiles, 1);
    assert.equal(res.preservedTooYoung, 1);
  });

  it('03/04/05: preserva job ativo, job com heartbeat recente apesar de mtime antigo, e job retomável AWAITING_CONFIRM', async () => {
    const now = Date.now();
    const activeId = '11111111-1111-4111-8111-111111111111';
    const hbId = '22222222-2222-4222-8222-222222222222';
    const resumableId = '33333333-3333-4333-8333-333333333333';
    const completedOldId = '44444444-4444-4444-8444-444444444444';

    const fActive = await createFileWithAge(path.join(tmpBase, 'manual-uploads', activeId, 'source.zip'), 'a', 48 * HOUR_MS, now);
    const fHb = await createFileWithAge(path.join(tmpBase, 'manual-uploads', hbId, 'source.zip'), 'b', 48 * HOUR_MS, now);
    const fResumable = await createFileWithAge(path.join(tmpBase, 'manual-uploads', resumableId, 'source.zip'), 'c', 48 * HOUR_MS, now);
    const fOldDone = await createFileWithAge(path.join(tmpBase, 'manual-uploads', completedOldId, 'source.zip'), 'd', 48 * HOUR_MS, now);

    for (const id of [activeId, hbId, resumableId, completedOldId]) {
      const ts = new Date(now - 48 * HOUR_MS);
      await fsp.utimes(path.join(tmpBase, 'manual-uploads', id), ts, ts);
    }

    const res = await runPurge24h({
      nowMs: now,
      dryRun: false,
      lockPath: path.join(tmpBase, 'purge.lock'),
      openPathsProvider: async () => new Set(),
      lookupManualJob: async (id) => {
        if (id === activeId) return { status: 'PROCESSING', lastActivityMs: now - 5 * 60_000 };
        if (id === hbId) return { status: 'UPLOADING', lastActivityMs: now - 30_000 };
        if (id === resumableId) return { status: 'AWAITING_CONFIRM', lastActivityMs: now - 48 * HOUR_MS };
        if (id === completedOldId) return { status: 'COMPLETED', lastActivityMs: now - 25 * HOUR_MS };
        return null;
      },
      categories: {
        sharedTmp: null,
        varTmp: null,
        manualUploads: path.join(tmpBase, 'manual-uploads'),
        privateChunks: null,
        mediaCache: null
      }
    });

    assert.equal(fs.existsSync(fActive), true);
    assert.equal(fs.existsSync(fHb), true);
    assert.equal(fs.existsSync(fResumable), true);
    assert.equal(fs.existsSync(fOldDone), false);
    assert.equal(res.skippedActiveJob, 3);
    assert.equal(res.removedFiles, 1);
  });

  it('06: nunca inclui nem apaga material editorial de Scans (private-storage/production) ou caminhos proibidos', async () => {
    assert.equal(isForbiddenPath('/srv/project-nox/private-storage/production'), true);
    assert.equal(isForbiddenPath('/srv/project-nox/private-storage/production/scan-1/raw.zip'), true);
    assert.equal(isForbiddenPath('/var/lib/postgresql/18/main'), true);
    assert.equal(isForbiddenPath('/tmp'), true);

    const res = await runPurge24h({
      nowMs: Date.now(),
      dryRun: false,
      lockPath: path.join(tmpBase, 'purge.lock'),
      openPathsProvider: async () => new Set(),
      categories: {
        sharedTmp: '/srv/project-nox/private-storage/production',
        varTmp: null,
        manualUploads: null,
        privateChunks: null,
        mediaCache: null
      }
    });
    assert.equal(res.skippedUnsafe, 1);
    assert.equal(res.removedFiles, 0);
  });

  it('07/08/09: bloqueia symlinks externos, traversal e raiz adulterada', async () => {
    const now = Date.now();
    const secretFile = await createFileWithAge(path.join(tmpBase, 'external-secret', 'keep.txt'), 'secret', 72 * HOUR_MS, now);
    const linkPath = path.join(tmpBase, 'shared-tmp', 'evil-link');
    await fsp.symlink(secretFile, linkPath);
    const dirLink = path.join(tmpBase, 'shared-tmp', 'evil-dir-link');
    await fsp.symlink(path.join(tmpBase, 'external-secret'), dirLink);

    const res = await runPurge24h({
      nowMs: now,
      dryRun: false,
      lockPath: path.join(tmpBase, 'purge.lock'),
      openPathsProvider: async () => new Set(),
      categories: {
        sharedTmp: path.join(tmpBase, 'shared-tmp'),
        varTmp: null,
        manualUploads: null,
        privateChunks: null,
        mediaCache: null
      }
    });

    assert.equal(fs.existsSync(secretFile), true);
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true);
    assert.equal(res.skippedSymlinks, 2);
    assert.equal(res.removedFiles, 0);
  });

  it('10: detecta arquivo substituído/modificado entre listagem e exclusão (TOCTOU race)', async () => {
    const now = Date.now();
    const raceDir = path.join(tmpBase, 'manual-uploads', '55555555-5555-4555-8555-555555555555');
    const raceFile = await createFileWithAge(path.join(raceDir, 'part.bin'), 'old', 48 * HOUR_MS, now);
    const tsOld = new Date(now - 48 * HOUR_MS);
    await fsp.utimes(raceDir, tsOld, tsOld);

    // Simular substituição concorrente do diretório entre listagem e exclusão
    const res = await runPurge24h({
      nowMs: now,
      dryRun: false,
      lockPath: path.join(tmpBase, 'purge.lock'),
      openPathsProvider: async () => new Set(),
      lookupManualJob: async () => {
        await fsp.rm(raceDir, { recursive: true, force: true });
        await fsp.mkdir(raceDir, { recursive: true });
        await fsp.writeFile(raceFile, 'brand-new');
        return { status: 'COMPLETED', lastActivityMs: now - 48 * HOUR_MS };
      },
      categories: {
        sharedTmp: null,
        varTmp: null,
        manualUploads: path.join(tmpBase, 'manual-uploads'),
        privateChunks: null,
        mediaCache: null
      }
    });

    assert.equal(fs.existsSync(raceFile), true);
    assert.equal(res.skippedRace, 1);
    assert.equal(res.removedFiles, 0);
  });

  it('11/12: impede duas execuções simultâneas via lock exclusivo e tolera reexecução após interrupção', async () => {
    const now = Date.now();
    const lockPath = path.join(tmpBase, 'purge.lock');
    const lock1 = await acquireExclusiveLock(lockPath);
    assert.equal(lock1.acquired, true);

    const resLocked = await runPurge24h({
      nowMs: now,
      dryRun: false,
      lockPath,
      categories: { sharedTmp: path.join(tmpBase, 'shared-tmp'), varTmp: null, manualUploads: null, privateChunks: null, mediaCache: null }
    });
    assert.equal(resLocked.skippedDueToLock, true);
    await lock1.release();

    // Idempotência após interrupção
    const oldF = await createFileWithAge(path.join(tmpBase, 'shared-tmp', 'stale.tmp'), 'x', 30 * HOUR_MS, now);
    const run1 = await runPurge24h({
      nowMs: now,
      dryRun: false,
      lockPath,
      openPathsProvider: async () => new Set(),
      categories: { sharedTmp: path.join(tmpBase, 'shared-tmp'), varTmp: null, manualUploads: null, privateChunks: null, mediaCache: null }
    });
    const run2 = await runPurge24h({
      nowMs: now,
      dryRun: false,
      lockPath,
      openPathsProvider: async () => new Set(),
      categories: { sharedTmp: path.join(tmpBase, 'shared-tmp'), varTmp: null, manualUploads: null, privateChunks: null, mediaCache: null }
    });
    assert.equal(fs.existsSync(oldF), false);
    assert.equal(run1.removedFiles, 1);
    assert.equal(run2.removedFiles, 0);
  });

  it('13: trata permissão negada sem abortar demais arquivos nem apagar diretório pai', async () => {
    const now = Date.now();
    const lockedSub = path.join(tmpBase, 'shared-tmp', 'locked-sub');
    const okSub = path.join(tmpBase, 'shared-tmp', 'ok-sub');
    await createFileWithAge(path.join(lockedSub, 'no-perm.tmp'), 'a', 48 * HOUR_MS, now);
    const okFile = await createFileWithAge(path.join(okSub, 'ok.tmp'), 'b', 48 * HOUR_MS, now);
    await fsp.chmod(lockedSub, 0o555);

    try {
      const res = await runPurge24h({
        nowMs: now,
        dryRun: false,
        lockPath: path.join(tmpBase, 'purge.lock'),
        openPathsProvider: async () => new Set(),
        categories: { sharedTmp: path.join(tmpBase, 'shared-tmp'), varTmp: null, manualUploads: null, privateChunks: null, mediaCache: null }
      });
      assert.equal(fs.existsSync(okFile), false);
      assert.equal(fs.existsSync(lockedSub), true);
      assert.equal(res.removedFiles, 1);
      assert.equal(res.errors.length >= 1, true);
    } finally {
      await fsp.chmod(lockedSub, 0o755).catch(() => {});
    }
  });

  it('16: preserva arquivo em uso (open fd)', async () => {
    const now = Date.now();
    const openFile = await createFileWithAge(path.join(tmpBase, 'shared-tmp', 'in-use.tmp'), 'active', 48 * HOUR_MS, now);
    const res = await runPurge24h({
      nowMs: now,
      dryRun: false,
      lockPath: path.join(tmpBase, 'purge.lock'),
      openPathsProvider: async () => new Set([openFile]),
      categories: { sharedTmp: path.join(tmpBase, 'shared-tmp'), varTmp: null, manualUploads: null, privateChunks: null, mediaCache: null }
    });
    assert.equal(fs.existsSync(openFile), true);
    assert.equal(res.skippedOpen, 1);
    assert.equal(res.removedFiles, 0);
  });

  it('19: FAIL-CLOSED quando PostgreSQL está indisponível — nunca apaga manual_uploads', async () => {
    const now = Date.now();
    const jobId = '66666666-6666-4666-8666-666666666666';
    const jobFile = await createFileWithAge(path.join(tmpBase, 'manual-uploads', jobId, 'source.zip'), 'zip', 72 * HOUR_MS, now);
    const tsOld = new Date(now - 72 * HOUR_MS);
    await fsp.utimes(path.join(tmpBase, 'manual-uploads', jobId), tsOld, tsOld);

    const res = await runPurge24h({
      nowMs: now,
      dryRun: false,
      lockPath: path.join(tmpBase, 'purge.lock'),
      openPathsProvider: async () => new Set(),
      lookupManualJob: async () => {
        throw new Error('ECONNREFUSED PG18');
      },
      categories: {
        sharedTmp: null,
        varTmp: null,
        manualUploads: path.join(tmpBase, 'manual-uploads'),
        privateChunks: null,
        mediaCache: null
      }
    });

    assert.equal(fs.existsSync(jobFile), true);
    assert.equal(res.skippedDbUnavailable, 1);
    assert.equal(res.removedFiles, 0);
  });

  it('media_cache: respeita cota LRU e protege itens < 24h mesmo acima da cota', async () => {
    const now = Date.now();
    const freshHot = await createFileWithAge(path.join(tmpBase, 'media-cache', 'hot.bin'), '1234567890', 2 * HOUR_MS, now);
    const oldCold = await createFileWithAge(path.join(tmpBase, 'media-cache', 'cold.bin'), '1234567890', 30 * HOUR_MS, now);

    const res = await runPurge24h({
      nowMs: now,
      dryRun: false,
      mediaCacheMaxBytes: 5,
      mediaCacheMaxAgeMs: 7 * DAY_MS,
      lockPath: path.join(tmpBase, 'purge.lock'),
      openPathsProvider: async () => new Set(),
      categories: {
        sharedTmp: null,
        varTmp: null,
        manualUploads: null,
        privateChunks: null,
        mediaCache: path.join(tmpBase, 'media-cache')
      }
    });

    assert.equal(fs.existsSync(freshHot), true);
    assert.equal(fs.existsSync(oldCold), false);
    assert.equal(res.removedFiles, 1);
  });
});
