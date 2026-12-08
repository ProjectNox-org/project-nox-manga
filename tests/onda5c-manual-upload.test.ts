import { describe, expect, it, vi, beforeEach } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { zipSync } from 'fflate';
import { encode as encodePng } from 'fast-png';
import jpeg from 'jpeg-js';
import { planStagedZipArchive, openStagedZipLoader } from '$lib/server/manual-upload-archive';
import { ensureChapterPageWebp, isChapterImagePurpose } from '$lib/server/manual-upload-webp';
import { isRealWebpMagic } from '$lib/server/scan-chapter-publisher';
import { formatReadableChapterLabel } from '$lib/server/importer-snapshot';

function makeSamplePng(): Uint8Array {
  const rgba = new Uint8Array(4 * 4 * 4).fill(200);
  rgba[0] = 255;
  rgba[1] = 20;
  rgba[2] = 90;
  rgba[3] = 255;
  return new Uint8Array(encodePng({ width: 4, height: 4, data: rgba, channels: 4 }));
}

function makeSampleJpeg(): Uint8Array {
  const rgba = new Uint8Array(4 * 4 * 4).fill(180);
  return new Uint8Array(jpeg.encode({ width: 4, height: 4, data: rgba }, 85).data);
}

describe('Onda 5C: Mandatory WebP & Purpose Isolation', () => {
  it('converts PNG and JPEG chapter pages to real RIFF....WEBP bytes', async () => {
    const pngRes = await ensureChapterPageWebp(makeSamplePng());
    expect(pngRes.converted).toBe(true);
    expect(pngRes.pages.length).toBe(1);
    expect(pngRes.pages[0].mime).toBe('image/webp');
    expect(isRealWebpMagic(pngRes.pages[0].bytes)).toBe(true);

    const jpgRes = await ensureChapterPageWebp(makeSampleJpeg());
    expect(jpgRes.converted).toBe(true);
    expect(jpgRes.pages[0].mime).toBe('image/webp');
    expect(isRealWebpMagic(jpgRes.pages[0].bytes)).toBe(true);
  });

  it('keeps cosmetics, avatars, banners, and animated GIF purposes untouched', async () => {
    expect(isChapterImagePurpose('cosmetic')).toBe(false);
    expect(isChapterImagePurpose('avatar')).toBe(false);
    expect(isChapterImagePurpose('banner')).toBe(false);
    expect(isChapterImagePurpose('profile_banner')).toBe(false);
    expect(isChapterImagePurpose('staff_manual')).toBe(true);
    expect(isChapterImagePurpose('staff_chapter')).toBe(true);
    expect(isChapterImagePurpose('scan_chapter')).toBe(true);

    // Reject GIF as static manga page
    const fakeGif = new Uint8Array(32);
    fakeGif.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00], 0);
    await expect(ensureChapterPageWebp(fakeGif)).rejects.toThrow();
  });
});

describe('Onda 5C: Folder & Nested ZIP Archive Planner', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'nox-onda5c-zip-'));
  });

  it('plans folder chapters, nested chapter ZIPs, existing chapters, and empty drafts cleanly', async () => {
    const png = makeSamplePng();
    const jpg = makeSampleJpeg();
    const nestedCap2 = zipSync({ '001.jpg': jpg, '002.png': png }, { level: 0 });
    const nestedCap51 = zipSync({ '01.png': png }, { level: 0 });

    const parentZip = zipSync(
      {
        'Capitulo 01/001.png': png,
        'Cap 02.zip': nestedCap2,
        'Capitulo 03/001.jpg': jpg,
        'Cap 51.cbz': nestedCap51
      },
      { level: 0 }
    );

    const zipPath = path.join(tmpDir, 'lote.zip');
    await fsp.writeFile(zipPath, parentZip);

    const existing = [
      {
        id: '11111111-1111-4111-8111-111111111111',
        number: '3',
        display_number: '3',
        chapter_kind: 'chapter',
        published_at: null,
        page_count: 0
      },
      {
        id: '22222222-2222-4222-8222-222222222222',
        number: '51',
        display_number: '51',
        chapter_kind: 'chapter',
        published_at: '2026-01-01T00:00:00Z',
        page_count: 10
      }
    ];

    const plan = await planStagedZipArchive(zipPath, 'lote.zip', existing);
    expect(plan.chapters.map((c) => c.displayNumber)).toEqual(['1', '2', '3', '51']);
    expect(plan.chapters[0].planStatus).toBe('new');
    expect(plan.chapters[0].sourceKind).toBe('folder');
    expect(plan.chapters[1].planStatus).toBe('new');
    expect(plan.chapters[1].sourceKind).toBe('nested_zip');
    expect(plan.chapters[2].planStatus).toBe('empty_draft');
    expect(plan.chapters[3].planStatus).toBe('existing');

    const loader = await openStagedZipLoader(zipPath);
    try {
      const cap2 = plan.chapters[1];
      const pages = await loader.loadChapterPages(cap2.pages[0].outerEntry, cap2.pages);
      expect(pages.length).toBe(2);
      expect(pages[0].name).toBe('001.jpg');
    } finally {
      await loader.close();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects traversal paths and dangerous executables inside archives', async () => {
    const evilZip = zipSync({ 'Capitulo 01/../../etc/passwd.exe': new Uint8Array([1, 2, 3, 4]) }, { level: 0 });
    const zipPath = path.join(tmpDir, 'evil.zip');
    await fsp.writeFile(zipPath, evilZip);
    await expect(planStagedZipArchive(zipPath, 'evil.zip', [])).rejects.toThrow();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });
});

describe('Onda 5C: Importer Readable Chapter Label', () => {
  it('never leaks raw n|000000000116|...|cap%C3%ADtulo%20116 strings to the UI', () => {
    expect(formatReadableChapterLabel('n|000000000116|000000000000|||cap%C3%ADtulo%20116')).toBe('116');
    expect(formatReadableChapterLabel('n|000000000010|500000000000|5||extra')).toBe('10.5');
    expect(formatReadableChapterLabel('116')).toBe('116');
  });
});

describe('Onda 5C: Multi-Shard Intra-Request 429 Failover', () => {
  it('automatically fails over to another healthy bot/shard on Telegram 429 without bubbling RateLimitError', async () => {
    vi.resetModules();

    const uploadCalls: string[] = [];
    const shardResultCalls: Array<{ shardId: string; success: boolean; statusCode: number | null }> = [];
    const deletedMediaIds: string[] = [];

    vi.doMock('$env/dynamic/private', () => ({
      env: {
        TELEGRAM_BOT_TOKEN: 'tok-staff',
        TELEGRAM_CHAT_STAFF_STORAGE: '-1001',
        TELEGRAM_BOT_MANGA_STORAGE_03: 'tok-m3',
        TELEGRAM_CHAT_MANGA_STORAGE_03: '-1003'
      }
    }));

    vi.doMock('$lib/server/dev-telegram', () => ({
      devFakeTelegramEnabled: () => false,
      devTelegramTransport: fetch
    }));

    vi.doMock('$lib/server/telegram', () => {
      class TelegramStorageError extends Error {
        constructor(
          readonly stage = 'file',
          readonly status?: number,
          readonly retryAfter?: number
        ) {
          super('tg error');
        }
      }
      return {
        TelegramStorageError,
        telegramStorage: (token: string) => ({
          async upload() {
            uploadCalls.push(token);
            if (token === 'tok-staff') {
              throw new TelegramStorageError('http', 429, 9);
            }
            return {
              fileId: 'file-ok-123',
              messageId: '999',
              chatId: '-1003',
              uniqueFileId: 'uniq-123'
            };
          },
          async deleteMessage() {
            return true;
          }
        })
      };
    });

    vi.doMock('$lib/server/postgres', () => ({
      executePostgresSql: vi.fn(async (sql: string, params: any[] = []) => {
        if (sql.includes('select_optimal_storage_shard')) {
          return {
            rows: [
              {
                shard_id: 's-1',
                pool_id: 'p-staff',
                backend: 'TELEGRAM',
                bot_reference: 'STAFF_STORAGE',
                channel_id: '-1001',
                display_name: 'Nox Staff Storage 001',
                write_status: 'HEALTHY',
                is_overflow: false
              }
            ]
          };
        }
        if (sql.includes('FROM public.storage_shards s') && sql.includes('NOT (s.id = ANY')) {
          return {
            rows: [
              {
                shard_id: 's-4',
                pool_id: 'p-staff',
                backend: 'telegram',
                bot_reference: 'MANGA_STORAGE_03',
                channel_id: '-1003',
                display_name: 'Nox Staff Storage 004',
                write_status: 'HEALTHY',
                is_overflow: false
              }
            ]
          };
        }
        if (sql.includes('record_shard_upload_result')) {
          const isSuccess = sql.includes(', true,');
          shardResultCalls.push({
            shardId: params[0],
            success: isSuccess,
            statusCode: isSuccess ? null : (params[2] ?? null)
          });
          return { rows: [] };
        }
        if (sql.includes('DELETE FROM public.media WHERE id = $1')) {
          deletedMediaIds.push(params[0]);
          return { rows: [] };
        }
        return { rows: [] };
      })
    }));

    const { uploadToStorageSupremo } = await import('$lib/server/storage-router');
    const webpRes = await ensureChapterPageWebp(makeSamplePng());

    const stored = await uploadToStorageSupremo({
      bytes: webpRes.pages[0].bytes,
      mime: 'image/webp',
      purpose: 'staff_manual',
      userId: '732fbe87-5040-41fb-9983-0aedb2af44c8'
    });

    expect(uploadCalls).toEqual(['tok-staff', 'tok-m3']);
    expect(shardResultCalls).toEqual([
      { shardId: 's-1', success: false, statusCode: 429 },
      { shardId: 's-4', success: true, statusCode: null }
    ]);
    expect(deletedMediaIds.length).toBe(1);
    expect(stored.botReference).toBe('MANGA_STORAGE_03');
    expect(stored.shardId).toBe('s-4');
  });

  it('prefers dedicated shards for STAFF_STORAGE and clears cooldown state on flushPendingShardStats', async () => {
    vi.resetModules();

    const executedSql: Array<{ sql: string; params: any[] }> = [];
    const uploadTokens: string[] = [];

    vi.doMock('$env/dynamic/private', () => ({
      env: {
        TELEGRAM_BOT_TOKEN: 'tok-staff',
        TELEGRAM_CHAT_STAFF_STORAGE: '-1001',
        TELEGRAM_BOT_MANGA_STORAGE_03: 'tok-m3',
        TELEGRAM_CHAT_MANGA_STORAGE_03: '-1003'
      }
    }));

    vi.doMock('$lib/server/dev-telegram', () => ({
      devFakeTelegramEnabled: () => false,
      devTelegramTransport: fetch
    }));

    vi.doMock('$lib/server/telegram', () => {
      class TelegramStorageError extends Error {}
      return {
        TelegramStorageError,
        telegramStorage: (token: string) => ({
          async upload() {
            uploadTokens.push(token);
            return {
              fileId: 'file-dedicated-1',
              messageId: '777',
              chatId: '-1001',
              uniqueFileId: 'uniq-dedicated-1'
            };
          },
          async deleteMessage() {
            return true;
          }
        })
      };
    });

    vi.doMock('$lib/server/postgres', () => ({
      executePostgresSql: vi.fn(async (sql: string, params: any[] = []) => {
        executedSql.push({ sql, params });
        if (sql.includes('select_optimal_storage_shard')) {
          return {
            rows: [
              {
                shard_id: 's-dedicated-one',
                pool_id: 'p-staff',
                backend: 'TELEGRAM',
                bot_reference: 'STAFF_STORAGE',
                channel_id: '-1001',
                display_name: 'Nox Staff Dedicated 01',
                write_status: 'HEALTHY',
                is_overflow: false
              }
            ]
          };
        }
        if (sql.includes('FROM public.storage_shards s') && sql.includes('JOIN public.storage_pools p')) {
          return {
            rows: [
              {
                shard_id: 's-shared-zero',
                pool_id: 'p-staff',
                backend: 'TELEGRAM',
                bot_reference: 'MANGA_STORAGE_03',
                channel_id: '-1003',
                display_name: 'Nox Staff Shared 003',
                write_status: 'HEALTHY',
                reserved: false,
                active_uploads: 0,
                weight: 100,
                is_overflow: false
              },
              {
                shard_id: 's-dedicated-one',
                pool_id: 'p-staff',
                backend: 'TELEGRAM',
                bot_reference: 'STAFF_STORAGE',
                channel_id: '-1001',
                display_name: 'Nox Staff Dedicated 01',
                write_status: 'HEALTHY',
                reserved: true,
                active_uploads: 0,
                weight: 120,
                is_overflow: false
              }
            ]
          };
        }
        return { rows: [] };
      })
    }));

    const { uploadBatchPageToTelegram, flushPendingShardStats } = await import('$lib/server/storage-router');
    const webpRes = await ensureChapterPageWebp(makeSamplePng());
    const stored = await uploadBatchPageToTelegram({
      bytes: webpRes.pages[0].bytes,
      mime: 'image/webp',
      purpose: 'staff_manual',
      userId: '00000000-0000-4000-8000-000000000001'
    });

    await flushPendingShardStats();

    expect(stored.shardId).toBe('s-dedicated-one');
    expect(uploadTokens).toEqual(['tok-staff']);
    const flushUpdate = executedSql.find((entry) => entry.sql.includes('UPDATE public.storage_shards'));
    expect(flushUpdate).toBeTruthy();
    expect(flushUpdate!.sql).toContain("write_status = 'HEALTHY'");
    expect(flushUpdate!.sql).toContain('cooldown_until = NULL');
    expect(flushUpdate!.sql).toContain('recent_failures = 0');
  });
});
