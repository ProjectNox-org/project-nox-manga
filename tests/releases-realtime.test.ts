import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  clearReleasesApiCacheForTests,
  getOrLoadCachedReleases
} from '../src/lib/server/releases-api-cache';
import {
  handleReleaseChangeEvent,
  resetReleasesRealtimeForTests,
  subscribeReleaseEvents,
  MAX_RELEASE_SSE_SUBSCRIBERS
} from '../src/lib/server/releases-realtime';
import {
  getOrRunLancamentosFlight,
  readLancamentosCache,
  writeLancamentosCache
} from '../src/lib/server/lancamentos-cache';
import { readHomePublicCache, writeHomePublicCache } from '../src/lib/server/home-cache';
import { mergeIncrementalReleases } from '../src/lib/releases-realtime-client';
import { GET as streamGet } from '../src/routes/api/releases/stream/+server';

describe('Real-Time Event-Driven Releases (§Priority Addendum)', () => {
  beforeEach(() => {
    resetReleasesRealtimeForTests();
    clearReleasesApiCacheForTests();
  });

  afterEach(() => {
    resetReleasesRealtimeForTests();
    clearReleasesApiCacheForTests();
  });

  it('selectively invalidates NORMAL vs ADULT caches on publication event without wiping unrelated mode', async () => {
    writeHomePublicCache({ timestamp: Date.now(), works: [], recentReleases: [{ workId: 'n1' }], mostReadWorks: [] }, 'NORMAL');
    writeHomePublicCache({ timestamp: Date.now(), works: [], recentReleases: [{ workId: 'a1' }], mostReadWorks: [] }, 'ADULT');

    await getOrRunLancamentosFlight('1_ALL', async (gen) => {
      const payload = { releases: [{ workId: 'n1' }], totalWorks: 1, totalPages: 1, currentPage: 1, pageSize: 24 };
      writeLancamentosCache('1_ALL', payload, gen);
      return payload;
    });

    await getOrLoadCachedReleases('norm-k', 'NORMAL', async () => [{ workId: 'n1' }]);
    await getOrLoadCachedReleases('adult-k', 'ADULT', async () => [{ workId: 'a1' }]);

    // Shared server cache holds page-1 /lancamentos & /api/releases until invalidation
    expect(readLancamentosCache('1_ALL', 1)).not.toBeNull();
    expect(readHomePublicCache('NORMAL')).not.toBeNull();
    expect(readHomePublicCache('ADULT')).not.toBeNull();

    // Publish an ADULT chapter -> only ADULT home/api state invalidates; NORMAL caches stay intact
    handleReleaseChangeEvent({ op: 'INSERT', mode: 'ADULT', workId: 'a2', workSlug: 'adult-2', chapterId: 'c-a2' });
    expect(readHomePublicCache('ADULT')).toBeNull();
    expect(readHomePublicCache('NORMAL')).not.toBeNull();
    expect(readLancamentosCache('1_ALL', 1)).not.toBeNull();

    // Subsequent API reads: NORMAL hits shared cache (0 reload), ADULT invalidated fetches fresh data
    const normalReload = vi.fn(async () => [{ workId: 'n1-live' }]);
    const adultReload = vi.fn(async () => [{ workId: 'a2-fresh' }]);
    expect(await getOrLoadCachedReleases('norm-k', 'NORMAL', normalReload)).toEqual([{ workId: 'n1' }]);
    expect(normalReload).toHaveBeenCalledTimes(0);
    expect(await getOrLoadCachedReleases('adult-k', 'ADULT', adultReload)).toEqual([{ workId: 'a2-fresh' }]);
    expect(adultReload).toHaveBeenCalledTimes(1);

    // Publish a NORMAL chapter -> invalidates NORMAL home, /lancamentos, and NORMAL API caches
    handleReleaseChangeEvent({ op: 'INSERT', mode: 'NORMAL', workId: 'n2', workSlug: 'norm-2', chapterId: 'c-n2' });
    expect(readHomePublicCache('NORMAL')).toBeNull();
    expect(readLancamentosCache('1_ALL', 1)).toBeNull();
    const normalAfterEvt = vi.fn(async () => [{ workId: 'n2-fresh' }]);
    expect(await getOrLoadCachedReleases('norm-k', 'NORMAL', normalAfterEvt)).toEqual([{ workId: 'n2-fresh' }]);
    expect(normalAfterEvt).toHaveBeenCalledTimes(1);
  });

  it('enforces 403 on SSE ?mode=ADULT for unverified visitors and streams ready + release events', async () => {
    const blocked = await streamGet({
      url: new URL('https://projectnox.org/api/releases/stream?mode=ADULT'),
      locals: {},
      cookies: { get: () => undefined },
      platform: {},
      request: new Request('https://projectnox.org/api/releases/stream?mode=ADULT'),
      setHeaders: vi.fn()
    });
    expect(blocked.status).toBe(403);

    const ac = new AbortController();
    const okRes = await streamGet({
      url: new URL('https://projectnox.org/api/releases/stream?mode=NORMAL'),
      locals: {},
      cookies: { get: () => undefined },
      platform: {},
      request: new Request('https://projectnox.org/api/releases/stream?mode=NORMAL', { signal: ac.signal }),
      setHeaders: vi.fn()
    });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('content-type')).toContain('text/event-stream');
    expect(okRes.headers.get('x-accel-expires')).toBe('0');

    const reader = okRes.body!.getReader();
    const decoder = new TextDecoder();
    const firstChunk = await reader.read();
    expect(decoder.decode(firstChunk.value)).toContain('event: ready');

    handleReleaseChangeEvent({ op: 'INSERT', mode: 'NORMAL', workSlug: 'nova-obra', chapterId: 'ch-1' });
    const secondChunk = await reader.read();
    const text2 = decoder.decode(secondChunk.value);
    expect(text2).toContain('event: release');
    expect(text2).toContain('nova-obra');

    ac.abort();
    await reader.cancel().catch(() => {});
  });

  it('bounds SSE subscriber capacity safely with 503 Retry-After', async () => {
    const unsubs: Array<() => void> = [];
    for (let i = 0; i < MAX_RELEASE_SSE_SUBSCRIBERS; i += 1) {
      const u = subscribeReleaseEvents('NORMAL', () => {});
      if (u) unsubs.push(u);
    }
    expect(unsubs).toHaveLength(MAX_RELEASE_SSE_SUBSCRIBERS);

    const res = await streamGet({
      url: new URL('https://projectnox.org/api/releases/stream?mode=NORMAL'),
      locals: {},
      cookies: { get: () => undefined },
      platform: {},
      request: new Request('https://projectnox.org/api/releases/stream?mode=NORMAL'),
      setHeaders: vi.fn()
    });
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('5');

    for (const u of unsubs) u();
  });

  it('merges incremental release items without duplicates and keeps newest chapter first', () => {
    const current = [
      {
        workId: 'w1',
        workSlug: 'w-1',
        workTitle: 'Obra 1',
        coverId: null,
        kind: 'MANGA',
        latestPublishedAt: '2026-12-08T01:00:00Z',
        chapters: [{ id: 'c1', number: 1, publishedAt: '2026-12-08T01:00:00Z' }]
      },
      {
        workId: 'w2',
        workSlug: 'w-2',
        workTitle: 'Obra 2',
        coverId: null,
        kind: 'MANHWA',
        latestPublishedAt: '2026-12-08T02:00:00Z',
        chapters: [{ id: 'c2', number: 10, publishedAt: '2026-12-08T02:00:00Z' }]
      }
    ];
    const incoming = [
      {
        workId: 'w1',
        workSlug: 'w-1',
        workTitle: 'Obra 1',
        coverId: null,
        kind: 'MANGA',
        latestPublishedAt: '2026-12-08T03:00:00Z',
        chapters: [{ id: 'c1b', number: 2, publishedAt: '2026-12-08T03:00:00Z' }]
      }
    ];

    const merged = mergeIncrementalReleases(current, incoming, 24);
    expect(merged).toHaveLength(2);
    expect(merged[0].workId).toBe('w1');
    expect(merged[0].chapters.map((c) => c.id)).toEqual(['c1b', 'c1']);
    expect(merged[1].workId).toBe('w2');
  });

  it('excludes / and /lancamentos from Nginx X-Accel-Expires micro-cache in hooks.server.ts and keeps client releases static', () => {
    const src = readFileSync('src/hooks.server.ts', 'utf8');
    expect(src).toContain("path !== '/'");
    expect(src).toContain("!path.startsWith('/lancamentos')");
    expect(src).not.toContain('public, max-age=30, s-maxage=30, stale-while-revalidate=60');

    const recentComp = readFileSync('src/lib/components/RecentReleases.svelte', 'utf8');
    expect(recentComp).not.toContain('connectReleasesRealtime');
    expect(recentComp).not.toContain('EventSource');

    const lancPage = readFileSync('src/routes/lancamentos/+page.svelte', 'utf8');
    expect(lancPage).not.toContain('connectReleasesRealtime');
    expect(lancPage).not.toContain('hasNewerPage1Banner');
    expect(lancPage).toContain('export const snapshot');
  });
});
