import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetchPaginatedReleasesFromPostgres: vi.fn(),
  fetchMediaMetadataFromPostgres: vi.fn(),
  executePostgresSql: vi.fn(async () => ({ rows: [], rowCount: 0 })),
  invalidateMediaMetadataCache: vi.fn(),
  isMediaRevoked: vi.fn(async () => false),
  purgeMediaVariants: vi.fn(async () => {}),
  downloadByBot: new Map<string, ReturnType<typeof vi.fn>>()
}));

vi.mock('$lib/server/postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/server/postgres')>();
  return {
    ...actual,
    fetchPaginatedReleasesFromPostgres: mocks.fetchPaginatedReleasesFromPostgres,
    fetchMediaMetadataFromPostgres: mocks.fetchMediaMetadataFromPostgres,
    executePostgresSql: mocks.executePostgresSql,
    invalidateMediaMetadataCache: mocks.invalidateMediaMetadataCache
  };
});

vi.mock('$lib/server/media-revocation', () => ({
  classifyMediaAccess: vi.fn(() => ({ isPublic: true, category: 'PUBLIC', reason: null })),
  isMediaRevoked: mocks.isMediaRevoked,
  purgeMediaVariants: mocks.purgeMediaVariants
}));

vi.mock('$lib/server/storage-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/server/storage-router')>();
  return {
    ...actual,
    resolveBotDownloadClient: vi.fn((botRef: string) => {
      const normalized = actual.normalizeBotReference(botRef);
      if (normalized === 'OVERFLOW_STORAGE') {
        throw new Error('Credenciais ausentes para OVERFLOW_STORAGE');
      }
      let fn = mocks.downloadByBot.get(normalized);
      if (!fn) {
        fn = vi.fn();
        mocks.downloadByBot.set(normalized, fn);
      }
      return { download: fn, botRef: normalized };
    })
  };
});

import { retainClientAssets } from '../scripts/retain-client-assets.mjs';
import { invalidateLancamentosCache, LANCAMENTOS_PAGE1_TTL_MS } from '../src/lib/server/lancamentos-cache';
import { load as loadLancamentos } from '../src/routes/lancamentos/+page.server';
import { telegramStorage, TelegramStorageError } from '../src/lib/server/telegram';
import { GET as getMedia } from '../src/routes/media/[id]/+server';

function streamOf(bytes: Uint8Array) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    }
  });
}

describe('SITE-003 immutable asset retention across Cloudflare and Node deploys', () => {
  it('retains recent builds into both .svelte-kit/cloudflare and build/client targets and supports external history dir', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nox-asset-retention-'));
    const retainedExternal = path.join(tmp, 'shared-history');
    process.env.NOX_RETAINED_ASSETS_DIR = retainedExternal;

    try {
      const currentApp = path.join(tmp, '.svelte-kit/output/client/_app');
      fs.mkdirSync(path.join(currentApp, 'immutable'), { recursive: true });
      fs.writeFileSync(path.join(currentApp, 'version.json'), JSON.stringify({ version: 'build-v1' }));
      fs.writeFileSync(path.join(currentApp, 'immutable/entry.v1.js'), 'export const v = 1;');
      retainClientAssets('save', tmp);

      // Simulate fresh v2 deploy clearing previous output dirs while Node build/client exists
      fs.rmSync(path.join(tmp, '.svelte-kit'), { recursive: true, force: true });
      fs.mkdirSync(path.join(tmp, 'build/client/_app/immutable'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'build/client/_app/version.json'), JSON.stringify({ version: 'build-v2' }));
      fs.writeFileSync(path.join(tmp, 'build/client/_app/immutable/entry.v2.js'), 'export const v = 2;');
      retainClientAssets('save', tmp);
      retainClientAssets('restore', tmp);

      expect(fs.readFileSync(path.join(tmp, '.svelte-kit/cloudflare/_app/immutable/entry.v1.js'), 'utf8')).toBe('export const v = 1;');
      expect(fs.readFileSync(path.join(tmp, 'build/client/_app/immutable/entry.v1.js'), 'utf8')).toBe('export const v = 1;');
      expect(fs.readFileSync(path.join(tmp, 'build/client/_app/immutable/entry.v2.js'), 'utf8')).toBe('export const v = 2;');
    } finally {
      delete process.env.NOX_RETAINED_ASSETS_DIR;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('wires SvelteKit version update navigation and chunk preload recovery in +layout.svelte', () => {
    const layoutSrc = fs.readFileSync(path.resolve('src/routes/+layout.svelte'), 'utf8');
    expect(layoutSrc).toContain('beforeNavigate');
    expect(layoutSrc).toContain('updated.current');
    expect(layoutSrc).toContain('vite:preloadError');
    expect(layoutSrc).toContain('nox_chunk_reload_at');
  });
});

describe('SITE-003 /lancamentos freshness, single-flight efficiency and invalidation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateLancamentosCache();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-29T03:00:00Z'));
  });

  it('serves shared server-cached releases with single-flight, no-store browser cache, and instant invalidation on publish', async () => {
    let dbVersion = 1;
    let sqlQueries = 0;
    let resolveFirstFlight!: (v: any) => void;
    let firstCall = true;
    mocks.fetchPaginatedReleasesFromPostgres.mockImplementation(async () => {
      sqlQueries += 1;
      const version = dbVersion;
      if (firstCall) {
        firstCall = false;
        return new Promise((resolve) => {
          resolveFirstFlight = resolve;
        });
      }
      return {
        releases: [{ workId: 'w1', workSlug: `obra-v${version}`, workTitle: 'Obra', chapters: [] }],
        totalWorks: 100,
        totalPages: 5,
        currentPage: 1,
        pageSize: 24
      };
    });

    const headersLog: Record<string, string>[] = [];
    const makeEvent = () => ({
      url: new URL('https://projectnox.org/lancamentos'),
      platform: { env: {} },
      setHeaders: (h: Record<string, string>) => headersLog.push(h)
    });

    // 10 concurrent visitors share 1 in-flight DB query (zero stampede)
    const burstPromise = Promise.all(Array.from({ length: 10 }, () => loadLancamentos(makeEvent())));
    await Promise.resolve();
    resolveFirstFlight({
      releases: [{ workId: 'w1', workSlug: 'obra-v1', workTitle: 'Obra', chapters: [] }],
      totalWorks: 100,
      totalPages: 5,
      currentPage: 1,
      pageSize: 24
    });
    const burst = await burstPromise;
    expect(sqlQueries).toBe(1);
    expect(burst[0].releases[0].workSlug).toBe('obra-v1');
    expect(headersLog[0]['cache-control']).toBe('private, no-cache, no-store, must-revalidate');
    expect(mocks.fetchPaginatedReleasesFromPostgres).toHaveBeenCalledWith(1, 24, 4, {}, null, 0);
    expect(LANCAMENTOS_PAGE1_TTL_MS).toBeGreaterThan(0);

    // Subsequent sequential request before publication reuses shared server cache (0 extra DB queries)
    dbVersion = 2;
    const cachedNext = await loadLancamentos(makeEvent());
    expect(cachedNext.releases[0].workSlug).toBe('obra-v1');
    expect(sqlQueries).toBe(1);

    // Publication event immediately invalidates shared cache so next navigation gets fresh releases
    invalidateLancamentosCache();
    dbVersion = 3;
    const invalidated = await loadLancamentos(makeEvent());
    expect(invalidated.releases[0].workSlug).toBe('obra-v3');
    expect(sqlQueries).toBe(2);

    vi.useRealTimers();
  });
});

describe('SITE-004 /media/[id] Telegram status preservation, fallback and DB failure safety', () => {
  const MEDIA_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.downloadByBot.clear();
  });

  it('preserves HTTP status and retry-after when Telegram file download returns non-OK', async () => {
    const transport = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/getFile')) {
        return new Response(
          JSON.stringify({ ok: true, result: { file_path: 'documents/file_1.bin', file_size: 4 } }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('rate limited', { status: 429, headers: { 'retry-after': '2' } });
    });

    const storage = telegramStorage('dummy-token', '-1001234', transport as any);
    let caught: unknown;
    try {
      await storage.download('BQACAgEAAxkBAAIB');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(TelegramStorageError);
    expect(caught).toMatchObject({ stage: 'file', status: 429, retryAfter: 2 });
  });

  it('recovers from primary bot mismatch (400) via alternate bot and heals bot_reference without violating PRODUCTION_STORAGE isolation', async () => {
    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    mocks.fetchMediaMetadataFromPostgres.mockResolvedValue({
      id: MEDIA_ID,
      provider: 'telegram',
      storage_ready: true,
      status: 'ACTIVE',
      access_class: 'PUBLIC',
      purpose: 'chapter_page',
      bot_reference: 'MANGA_STORAGE_01',
      mime: 'image/jpeg',
      bytes: jpegBytes.byteLength,
      sha256: 'abc123',
      provider_key: 'BQACAgEAAxkBAAIC'
    });

    mocks.downloadByBot.set(
      'MANGA_STORAGE_01',
      vi.fn(async () => {
        throw new TelegramStorageError('http', 400);
      })
    );
    mocks.downloadByBot.set('MANGA_STORAGE_2', vi.fn(async () => streamOf(jpegBytes)));

    const res = await getMedia({
      locals: {},
      params: { id: MEDIA_ID },
      request: new Request(`https://projectnox.org/media/${MEDIA_ID}`),
      cookies: { getAll: () => [] }
    } as any);

    expect(res.status).toBe(200);
    expect(mocks.downloadByBot.get('MANGA_STORAGE_01')).toHaveBeenCalledTimes(1);
    expect(mocks.downloadByBot.get('MANGA_STORAGE_2')).toHaveBeenCalledTimes(1);
    expect(mocks.executePostgresSql).toHaveBeenCalledWith(
      'UPDATE media SET bot_reference = $1 WHERE id = $2;',
      ['MANGA_STORAGE_2', MEDIA_ID],
      undefined
    );

    // PRODUCTION_STORAGE remains strictly fail-closed and never falls back to public manga bots
    mocks.downloadByBot.clear();
    mocks.fetchMediaMetadataFromPostgres.mockResolvedValue({
      id: MEDIA_ID,
      provider: 'telegram',
      storage_ready: true,
      status: 'ACTIVE',
      access_class: 'PUBLIC',
      purpose: 'production',
      bot_reference: 'PRODUCTION_STORAGE',
      mime: 'image/jpeg',
      bytes: jpegBytes.byteLength,
      sha256: 'abc123',
      provider_key: 'BQACAgEAAxkBAAIC'
    });
    mocks.downloadByBot.set(
      'PRODUCTION_STORAGE',
      vi.fn(async () => {
        throw new TelegramStorageError('http', 400);
      })
    );
    const prodFail = await getMedia({
      locals: {},
      params: { id: MEDIA_ID },
      request: new Request(`https://projectnox.org/media/${MEDIA_ID}`),
      cookies: { getAll: () => [] }
    } as any);
    expect(prodFail.status).toBe(502);
    expect(mocks.downloadByBot.has('MANGA_STORAGE_01')).toBe(false);
    expect(mocks.downloadByBot.has('MANGA_STORAGE_2')).toBe(false);
  });

  it('returns HTTP 503 no-store instead of false 404 when Yugabyte metadata lookup fails transiently', async () => {
    mocks.fetchMediaMetadataFromPostgres.mockRejectedValueOnce(new Error('Yugabyte timeout'));

    const res = await getMedia({
      locals: {},
      params: { id: MEDIA_ID },
      request: new Request(`https://projectnox.org/media/${MEDIA_ID}`),
      cookies: { getAll: () => [] }
    } as any);

    expect(res.status).toBe(503);
    expect(res.headers.get('Cache-Control')).toContain('no-store');
  });
});
