import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';

function buildCraftedSingleEntryZip(opts: {
  name: string;
  method: number;
  declaredSize: number;
  compData: Uint8Array;
}): Uint8Array {
  const nameBuf = Buffer.from(opts.name, 'utf8');
  // Local file header (30 + nameLen)
  const local = Buffer.alloc(30 + nameBuf.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(opts.method, 8);
  local.writeUInt32LE(opts.compData.length, 18);
  local.writeUInt32LE(opts.declaredSize, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(local, 30);

  const cdOffset = local.length + opts.compData.length;
  const cd = Buffer.alloc(46 + nameBuf.length);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(opts.method, 10);
  cd.writeUInt32LE(opts.compData.length, 20);
  cd.writeUInt32LE(opts.declaredSize, 24);
  cd.writeUInt16LE(nameBuf.length, 28);
  cd.writeUInt32LE(0, 42);
  nameBuf.copy(cd, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return new Uint8Array(Buffer.concat([local, Buffer.from(opts.compData), cd, eocd]));
}

describe('Onda 5C Security Hardening: Archive Bomb & Sharp Guards', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'nox-sec-arch-'));
  });

  afterEach(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  it('rejects nested ZIP bombs where central directory entry.size is forged smaller than real inflated bytes', async () => {
    const { planStagedZipArchive } = await import('$lib/server/manual-upload-archive');
    // Inflates to 6 MB (> 5 MB & ratio > 120x), while declaredSize is forged to 100 bytes
    const zeroPayload = Buffer.alloc(6 * 1024 * 1024, 0);
    const deflated = deflateRawSync(zeroPayload);
    const outerZip = buildCraftedSingleEntryZip({
      name: 'Cap 01.zip',
      method: 8,
      declaredSize: 100,
      compData: deflated
    });

    const p = path.join(tmpDir, 'bomb.zip');
    await fsp.writeFile(p, outerZip);
    await expect(planStagedZipArchive(p, 'bomb.zip', [])).rejects.toThrow();
  });

  it('rejects stored method=0 page entries when compSize exceeds MAX_MANUAL_PAGE_BYTES despite forged small entry.size', async () => {
    const { planStagedZipArchive, openStagedZipLoader, MAX_MANUAL_PAGE_BYTES } = await import(
      '$lib/server/manual-upload-archive'
    );
    const oversized = Buffer.alloc(MAX_MANUAL_PAGE_BYTES + 1024, 0x41);
    const zipBytes = buildCraftedSingleEntryZip({
      name: '001.jpg',
      method: 0,
      declaredSize: 10,
      compData: oversized
    });
    const p = path.join(tmpDir, 'forged-stored.zip');
    await fsp.writeFile(p, zipBytes);
    const planned = await planStagedZipArchive(p, 'forged-stored.zip', []);
    const loader = await openStagedZipLoader(p);
    try {
      await expect(
        loader.loadChapterPages(planned.chapters[0].pages[0].outerEntry, planned.chapters[0].pages)
      ).rejects.toThrow();
    } finally {
      await loader.close();
    }
  });
});

describe('Onda 5C Security Hardening: Job Routes IDOR & Info Exposure', () => {
  it('omits staging_path in job GET and blocks cross-staff chunk/plan/start/cancel access', async () => {
    const queryCalls: string[] = [];
    vi.doMock('$lib/server/manual-upload-worker', () => ({
      ensureManualUploadWorkerBooted: vi.fn(),
      kickManualUploadWorker: vi.fn(),
      cleanupJobStagingDir: vi.fn(async () => {})
    }));
    vi.doMock('$lib/server/postgres', () => ({
      executePostgresSql: vi.fn(async (sql: string) => {
        queryCalls.push(sql);
        if (sql.includes('FROM public.manual_upload_jobs WHERE id')) {
          return {
            rows: [
              {
                id: '11111111-1111-4111-8111-111111111111',
                work_id: '22222222-2222-4222-8222-222222222222',
                created_by: 'owner-user-id',
                status: 'UPLOADING',
                staging_path: '/srv/project-nox/private-storage/manual-uploads/1111',
                source_size_bytes: 1000,
                uploaded_bytes: 0
              }
            ]
          };
        }
        return { rows: [] };
      }),
      withPostgresTransaction: vi.fn(async (_env: any, cb: any) =>
        cb({
          query: vi.fn(async (sql: string) => {
            if (sql.includes('SKIP LOCKED')) return { rows: [] };
            return {
              rows: [{ id: '11111111-1111-4111-8111-111111111111', created_by: 'owner-user-id', status: 'AWAITING_CONFIRM' }]
            };
          })
        })
      )
    }));

    const { GET: getJob } = await import('../src/routes/api/admin/uploads/jobs/[id]/+server');
    const { PUT: putChunk } = await import('../src/routes/api/admin/uploads/jobs/[id]/chunk/+server');
    const { POST: postStart } = await import('../src/routes/api/admin/uploads/jobs/[id]/start/+server');
    const { POST: postCancel } = await import('../src/routes/api/admin/uploads/jobs/[id]/cancel/+server');

    const staffLocals = { user: { id: 'other-editor-id' }, role: 'STAFF_SITE' };

    const getRes = await getJob({
      params: { id: '11111111-1111-4111-8111-111111111111' },
      locals: staffLocals
    } as any);
    expect(getRes.status).toBe(200);
    expect(queryCalls[0].includes('SELECT *')).toBe(false);
    expect(queryCalls[0].includes('staging_path')).toBe(false);

    await expect(
      putChunk({
        params: { id: '11111111-1111-4111-8111-111111111111' },
        url: new URL('https://projectnox.org/x?offset=0'),
        request: new Request('https://projectnox.org/x', { method: 'PUT', body: new Uint8Array([1, 2]) }),
        locals: staffLocals
      } as any)
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      postStart({
        params: { id: '11111111-1111-4111-8111-111111111111' },
        request: new Request('https://projectnox.org/x', { method: 'POST', body: '{}' }),
        locals: staffLocals
      } as any)
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      postCancel({
        params: { id: '11111111-1111-4111-8111-111111111111' },
        locals: staffLocals
      } as any)
    ).rejects.toMatchObject({ status: 403 });
  });
});
