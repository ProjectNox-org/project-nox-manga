import { beforeEach, describe, expect, it } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import {
  clearAllStorageReservationsForTest,
  getActiveReservedBytes,
  releaseStorageBudget,
  reserveStorageBudget,
  StorageCapacityError,
  validateSafeStagingSubpath
} from '../src/lib/server/storage-admission';

describe('Storage admission budget & staging guard (VPS-033, VPS-034)', () => {
  beforeEach(() => {
    clearAllStorageReservationsForTest();
    delete process.env.NOX_STORAGE_MIN_FREE_BYTES;
    delete process.env.NOX_STAGING_MAX_BYTES;
    delete process.env.NOX_STAGING_EXPANSION_FACTOR;
  });

  it('rejects simulated ENOSPC / low disk headroom before accepting upload bytes', async () => {
    process.env.NOX_STORAGE_MIN_FREE_BYTES = String(5 * 1024 * 1024); // 5 MB
    await expect(
      reserveStorageBudget({
        reservationId: 'job-enospc',
        rootDir: os.tmpdir(),
        compressedBytes: 4 * 1024 * 1024,
        expansionFactor: 2,
        statfsProvider: async () => ({ freeBytes: 8 * 1024 * 1024, totalBytes: 100 * 1024 * 1024 }),
        dirUsageProvider: async () => 0
      })
    ).rejects.toBeInstanceOf(StorageCapacityError);
    expect(getActiveReservedBytes()).toBe(0);
  });

  it('enforces concurrent reservation accounting and releases cleanly', async () => {
    process.env.NOX_STORAGE_MIN_FREE_BYTES = '1000';
    process.env.NOX_STAGING_MAX_BYTES = '5000';

    const r1 = await reserveStorageBudget({
      reservationId: 'job-1',
      rootDir: '/tmp/nox-test-root',
      compressedBytes: 1000,
      expansionFactor: 2.5, // 2500 B
      statfsProvider: async () => ({ freeBytes: 10_000, totalBytes: 50_000 }),
      dirUsageProvider: async () => 0
    });
    expect(r1.reservedBytes).toBe(2500);

    // Second concurrent job pushes staging over 5000 B (2500 + 3000 = 5500 > 5000)
    await expect(
      reserveStorageBudget({
        reservationId: 'job-2',
        rootDir: '/tmp/nox-test-root',
        compressedBytes: 1200,
        expansionFactor: 2.5,
        statfsProvider: async () => ({ freeBytes: 10_000, totalBytes: 50_000 }),
        dirUsageProvider: async () => 0
      })
    ).rejects.toThrow(/cota segura/i);

    releaseStorageBudget('job-1');
    expect(getActiveReservedBytes()).toBe(0);

    // Now job-2 fits
    const r2 = await reserveStorageBudget({
      reservationId: 'job-2',
      rootDir: '/tmp/nox-test-root',
      compressedBytes: 1200,
      expansionFactor: 2.5,
      statfsProvider: async () => ({ freeBytes: 10_000, totalBytes: 50_000 }),
      dirUsageProvider: async () => 0
    });
    expect(r2.reservedBytes).toBe(3000);
    releaseStorageBudget('job-2');
  });

  it('blocks path traversal and null bytes in staging paths', () => {
    const root = '/srv/project-nox/private-storage/manual-uploads';
    expect(() => validateSafeStagingSubpath(root, '../etc/passwd')).toThrow(/TRAVERSAL/);
    expect(() => validateSafeStagingSubpath(root, '/etc/passwd')).toThrow(/TRAVERSAL/);
    expect(() => validateSafeStagingSubpath(root, 'abc\0def')).toThrow(/INVALID/);
    expect(validateSafeStagingSubpath(root, path.join(root, 'job-1'))).toBe(path.join(root, 'job-1'));
  });
});
