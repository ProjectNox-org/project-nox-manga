import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

vi.mock('$lib/server/postgres', () => ({
  withPostgresReadSession: async (_env: any, fn: (e: any) => Promise<any>) => fn(_env),
  executePostgresSql: vi.fn(async (sql: string) => {
    if (sql.includes('FROM public.chapters ch')) {
      return {
        rows: [
          {
            work_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            published: true,
            content_rating: 'ADULT_18',
            block_mode: null
          }
        ]
      };
    }
    if (sql.includes('FROM public.works WHERE id')) {
      return {
        rows: [
          {
            id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            published: true,
            content_rating: 'GENERAL'
          }
        ]
      };
    }
    if (sql.includes('FROM public.comments c')) {
      return {
        rows: [
          {
            id: 'c1',
            user_id: 'u1',
            body: 'primeiro',
            created_at: '2026-12-01T10:00:00Z',
            parent_id: null,
            removed: false,
            members: { username: 'leitor' },
            comment_likes: []
          },
          {
            id: 'c2',
            user_id: 'u2',
            body: 'removido',
            created_at: '2026-12-01T09:00:00Z',
            parent_id: null,
            removed: true,
            members: { username: 'mod' },
            comment_likes: []
          },
          {
            id: 'c3',
            user_id: 'u3',
            body: 'terceiro',
            created_at: '2026-12-01T08:00:00Z',
            parent_id: null,
            removed: false,
            members: { username: 'leitor2' },
            comment_likes: []
          }
        ]
      };
    }
    return { rows: [] };
  })
}));

import {
  computeInitialPerfTier,
  getAdaptiveBudget,
  getPerfTier,
  resetPerfTierForTests,
  stepDownPerfTier,
  subscribePerfTier
} from '$lib/perf-tier';
import {
  coverVariantUrl,
  resolveCoverSrcSet,
  resolveCoverUrl,
  resolveMediaResizeUrl
} from '$lib/covers';
import { GET as getPaginatedComments } from '../src/routes/api/comments/+server';

const rootDir = process.cwd();

function mockBrowserEnv(opts: {
  deviceMemory?: number;
  hardwareConcurrency?: number;
  effectiveType?: string;
  downlink?: number;
  saveData?: boolean;
  reducedMotion?: boolean;
  innerWidth?: number;
  coarse?: boolean;
}) {
  const dataset: Record<string, string> = {};
  vi.stubGlobal('document', {
    documentElement: { dataset }
  });
  vi.stubGlobal('window', {
    innerWidth: opts.innerWidth ?? 1280,
    matchMedia: (q: string) => ({
      matches:
        (q.includes('prefers-reduced-motion') && Boolean(opts.reducedMotion)) ||
        (q.includes('pointer: coarse') && Boolean(opts.coarse))
    })
  });
  vi.stubGlobal('navigator', {
    deviceMemory: opts.deviceMemory,
    hardwareConcurrency: opts.hardwareConcurrency,
    connection: opts.effectiveType || opts.saveData || opts.downlink
      ? {
          effectiveType: opts.effectiveType ?? '4g',
          downlink: opts.downlink ?? 10,
          saveData: Boolean(opts.saveData)
        }
      : undefined
  });
  return { dataset };
}

describe('Adaptive Perf Tier Engine', () => {
  beforeEach(() => {
    resetPerfTierForTests();
  });

  afterEach(() => {
    resetPerfTierForTests();
    vi.unstubAllGlobals();
  });

  it('assigns Tier 0 to 1GB RAM / saveData / 2G devices', () => {
    mockBrowserEnv({ deviceMemory: 1, hardwareConcurrency: 4, effectiveType: '4g' });
    expect(computeInitialPerfTier()).toBe(0);
    const b0 = getAdaptiveBudget(0);
    expect(b0.allowParticles).toBe(false);
    expect(b0.allowBackdropBlur).toBe(false);
    expect(b0.readerDomWindowBack).toBe(1);
    expect(b0.readerDomWindowAhead).toBe(2);

    resetPerfTierForTests();
    mockBrowserEnv({ deviceMemory: 8, hardwareConcurrency: 8, saveData: true });
    expect(computeInitialPerfTier()).toBe(0);
    expect(getAdaptiveBudget(0).gifAutoPlay).toBe(false);
  });

  it('infers conservative fallback when deviceMemory is absent (Firefox / Safari)', () => {
    mockBrowserEnv({
      deviceMemory: undefined,
      hardwareConcurrency: 2,
      effectiveType: '4g',
      innerWidth: 390,
      coarse: true
    });
    expect(computeInitialPerfTier()).toBe(0);

    resetPerfTierForTests();
    mockBrowserEnv({
      deviceMemory: undefined,
      hardwareConcurrency: 4,
      effectiveType: undefined,
      innerWidth: 390,
      coarse: true
    });
    expect(computeInitialPerfTier()).toBe(2);

    resetPerfTierForTests();
    mockBrowserEnv({
      deviceMemory: undefined,
      hardwareConcurrency: 8,
      effectiveType: undefined,
      innerWidth: 1440,
      coarse: false
    });
    expect(computeInitialPerfTier()).toBe(3);
  });

  it('steps down tier cleanly and notifies subscribers', () => {
    const { dataset } = mockBrowserEnv({
      deviceMemory: 8,
      hardwareConcurrency: 8,
      effectiveType: '4g',
      downlink: 15,
      innerWidth: 1440
    });
    expect(getPerfTier()).toBe(3);
    expect(dataset.perfTier).toBe('3');

    const seen: number[] = [];
    const unsub = subscribePerfTier((tier) => seen.push(tier));
    expect(stepDownPerfTier()).toBe(2);
    expect(stepDownPerfTier()).toBe(1);
    expect(stepDownPerfTier()).toBe(0);
    expect(stepDownPerfTier()).toBe(0);
    unsub();

    expect(seen).toEqual([2, 1, 0]);
    expect(dataset.perfTier).toBe('0');
  });
});

describe('Responsive Cover Resolvers & SW Bypass', () => {
  it('generates micro, list, card, hero, srcset and resize URLs accurately', () => {
    const id = '12345678-1234-4123-8123-1234567890ab';
    expect(resolveCoverUrl(id, 'micro')).toBe(`/media/${id}?v=4&w=192`);
    expect(resolveCoverUrl(id, 'list')).toBe(`/media/${id}?v=4&w=192`);
    expect(resolveCoverUrl(id, 'card')).toBe(`/media/${id}?v=4&w=325`);
    expect(resolveCoverUrl(id, 'hero')).toBe(`/media/${id}?v=4&w=650`);
    expect(resolveCoverSrcSet(id)).toBe(
      `/media/${id}?v=4&w=192 192w, /media/${id}?v=4&w=325 325w, /media/${id}?v=4&w=650 650w`
    );
    expect(resolveMediaResizeUrl(`/media/${id}`, 96)).toBe(`/media/${id}?v=4&w=96`);
    expect(coverVariantUrl(id, 960)).toBe(`/media/${id}?v=4&w=960`);
  });

  it('preserves SW /midia/ bypass and private/revocation security invariants', () => {
    const sw = fs.readFileSync(path.join(rootDir, 'src/service-worker.ts'), 'utf8');
    expect(sw).toContain("url.pathname.startsWith('/midia/')");
    expect(sw).toContain('const isCoverVariantOrThumb =');
    expect(sw).toContain("CACHE_MEDIA = 'nox-media-v2'");
    expect(sw).toContain('PURGE_MEDIA');
    expect(sw).toContain("!cc.includes('private') && !cc.includes('no-store')");
  });
});

describe('Paginated /api/comments endpoint guards', () => {
  it('blocks MINOR/unknown users on ADULT_18 chapters and serves sanitized paginated comments', async () => {
    const chapterUuid = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const reqDenied = {
      url: new URL(`http://localhost/api/comments?chapterId=${chapterUuid}&offset=0&limit=2`),
      locals: { user: null, sessionCache: null },
      cookies: { get: () => null },
      setHeaders: vi.fn(),
      platform: {}
    } as any;
    const deniedRes = await getPaginatedComments(reqDenied);
    expect(deniedRes.status).toBe(403);

    const setHeaders = vi.fn();
    const reqAdult = {
      url: new URL(`http://localhost/api/comments?chapterId=${chapterUuid}&offset=0&limit=2`),
      locals: { user: null, sessionCache: { profile: { age_status: 'ADULT' } } },
      cookies: { get: () => 'ADULT' },
      setHeaders,
      platform: {}
    } as any;
    const okRes = await getPaginatedComments(reqAdult);
    expect(okRes.status).toBe(200);
    const body = await okRes.json();
    expect(body.hasMore).toBe(true);
    expect(body.comments.map((c: any) => c.id)).toEqual(['c1']);
    expect(setHeaders).toHaveBeenCalledWith(
      expect.objectContaining({
        'cache-control': 'private, no-cache, no-store, must-revalidate'
      })
    );
  });
});

describe('Static Lançamentos on page + Event-Invalidated Shared Server Cache', () => {
  it('removes continuous client realtime updates while using event-invalidated shared caches and no-store browser headers', () => {
    const recentComp = fs.readFileSync(path.join(rootDir, 'src/lib/components/RecentReleases.svelte'), 'utf8');
    expect(recentComp).not.toContain('stale-notice');
    expect(recentComp).not.toContain('cache temporário');
    expect(recentComp).not.toContain('connectReleasesRealtime');

    const lancPage = fs.readFileSync(path.join(rootDir, 'src/routes/lancamentos/+page.svelte'), 'utf8');
    expect(lancPage).not.toContain('connectReleasesRealtime');
    expect(lancPage).toContain('export const snapshot');

    const homeLoader = fs.readFileSync(path.join(rootDir, 'src/lib/server/home-loader.ts'), 'utf8');
    expect(homeLoader).not.toContain('isStale: hasSwrPublicCache');
    expect(homeLoader).toContain('fetchRecentReleasesFromPostgres(18, 4, null, null, platformEnv, null, mode)');
    expect(homeLoader).toContain('recentReleases: cachedRecentReleases');

    const lancCache = fs.readFileSync(path.join(rootDir, 'src/lib/server/lancamentos-cache.ts'), 'utf8');
    expect(lancCache).toContain('export const LANCAMENTOS_PAGE1_TTL_MS = 60_000');

    const apiCache = fs.readFileSync(path.join(rootDir, 'src/lib/server/releases-api-cache.ts'), 'utf8');
    expect(apiCache).toContain('export const RELEASES_API_CACHE_TTL_MS = 60_000');
  });

  it('prevents HeroCarousel overlap via single-node CSS animation, keyed side cards and perf-tier adaptation', () => {
    const hero = fs.readFileSync(path.join(rootDir, 'src/lib/components/HeroCarousel.svelte'), 'utf8');
    expect(hero).not.toContain('in:fade');
    expect(hero).not.toContain('out:fade');
    expect(hero).not.toContain('decoding="sync"');
    expect(hero).toContain('{#key prevWork.id}');
    expect(hero).toContain('{#key nextWork.id}');
    expect(hero).toContain('decodedHeroCache');
    expect(hero).toContain('subscribePerfTier');
    expect(hero).toContain('isMobileViewport');
  });

  it('keeps Admin dashboard and panels live (zero stale TTL) while deduplicating queries and resizing media', () => {
    const adminLayoutSrv = fs.readFileSync(path.join(rootDir, 'src/routes/admin/+layout.server.ts'), 'utf8');
    expect(adminLayoutSrv).toContain("depends?.('admin:layout')");
    expect(adminLayoutSrv).toContain('ADMIN_LAYOUT_COUNTS_TTL_MS = 0');
    expect(adminLayoutSrv).toContain('FILTER');

    const adminDashSrv = fs.readFileSync(path.join(rootDir, 'src/routes/admin/+page.server.ts'), 'utf8');
    expect(adminDashSrv).toContain("depends?.('admin:dashboard')");
    expect(adminDashSrv).not.toContain('ADMIN_STALE_TTL_MS');

    const healthSrv = fs.readFileSync(path.join(rootDir, 'src/routes/admin/health/+page.server.ts'), 'utf8');
    expect(healthSrv).not.toContain('HEALTH_STALE_TTL_MS');
    expect(healthSrv).toContain('if (flight) return flight;');

    const ticketsSrv = fs.readFileSync(path.join(rootDir, 'src/routes/admin/tickets/+page.server.ts'), 'utf8');
    expect(ticketsSrv).toContain("depends?.('admin:tickets')");
    expect(ticketsSrv).toContain('reports_counts');

    const adminUrlsSrv = fs.readFileSync(path.join(rootDir, 'src/lib/server/admin-urls.ts'), 'utf8');
    expect(adminUrlsSrv).toContain("if (clean === 'novo')");

    const gestaoView = fs.readFileSync(path.join(rootDir, 'src/routes/admin/gestao/+page.svelte'), 'utf8');
    expect(gestaoView).toContain('{#if !isMobileGestao}');
    expect(gestaoView).not.toContain('invalidateAll');
  });

  it('enforces Reader Page-1-first gate, isomorphic adaptive variant plan, server-side warm hook, and resilient PG LISTEN keepalive', async () => {
    const reader = fs.readFileSync(path.join(rootDir, 'src/lib/components/Reader.svelte'), 'utf8');
    expect(reader).toContain('initialPageReady');
    expect(reader).toContain('isFirstPriority');
    expect(reader).toContain('resolveReaderMediaUrl');
    expect(reader).toContain("version: 'V7'");

    const readerPage = fs.readFileSync(path.join(rootDir, 'src/lib/components/ReaderPage.svelte'), 'utf8');
    expect(readerPage).toContain('resolveReaderMediaUrl');
    expect(readerPage).toContain('forceOriginal');
    expect(readerPage).toContain("fetchpriority={isFirstPriority ? 'high' : 'auto'}");

    const lerSrv = fs.readFileSync(path.join(rootDir, 'src/routes/ler/[id]/+page.server.ts'), 'utf8');
    expect(lerSrv).toContain('warmChapterPagesInBackground');
    expect(lerSrv).toContain('resolveSsrReaderImagePlan');

    const pagesApi = fs.readFileSync(path.join(rootDir, 'src/routes/api/chapters/[id]/pages/+server.ts'), 'utf8');
    expect(pagesApi).toContain('warmChapterPagesInBackground');
    expect(pagesApi).toContain('warmOnly');

    const hooksCode = fs.readFileSync(path.join(rootDir, 'src/hooks.server.ts'), 'utf8');
    expect(hooksCode).toContain('Accept-CH');
    expect(hooksCode).toContain('nox_reader_prefs');
    expect(hooksCode).toContain('nox_net_hint');

    const swCode = fs.readFileSync(path.join(rootDir, 'src/service-worker.ts'), 'utf8');
    expect(swCode).toContain('isReaderPageVariant');

    const cluster = fs.readFileSync(path.join(rootDir, 'infra/vps/serve-cluster.mjs'), 'utf8');
    expect(cluster).toContain("idle_session_timeout = '0'");
    expect(cluster).toContain("op: 'RESYNC', mode: 'ALL'");

    const rt = fs.readFileSync(path.join(rootDir, 'src/lib/server/releases-realtime.ts'), 'utf8');
    expect(rt).toContain('RESYNC');

    const { resolveSsrReaderImagePlan, resolveReaderMediaUrl, computeClientReaderVariantWidth } = await import(
      '../src/lib/reader-media'
    );
    expect(resolveReaderMediaUrl('', '11111111-1111-4111-8111-111111111111', 540)).toBe(
      '/media/11111111-1111-4111-8111-111111111111?v=4&w=540'
    );
    expect(
      resolveSsrReaderImagePlan({
        headers: { 'save-data': 'on', ect: '2g' },
        imageQuality: 'auto',
        isAdultChapter: false
      })
    ).toEqual({
      variantWidth: 540,
      isSlowNetwork: true,
      preloadCount: 1,
      ssrVarySensitive: true
    });
    expect(
      resolveSsrReaderImagePlan({
        headers: { 'user-agent': 'Firefox/132.0 Mobile' },
        netHintCookie: JSON.stringify({ kbps: 1200, w: 750 }),
        imageQuality: 'auto',
        isAdultChapter: false
      }).variantWidth
    ).toBe(750);
    expect(
      resolveSsrReaderImagePlan({
        headers: { 'save-data': 'on' },
        imageQuality: 'original',
        isAdultChapter: false
      }).variantWidth
    ).toBe(0);
    expect(
      computeClientReaderVariantWidth({
        imageQuality: 'auto',
        perfBudget: {
          tier: 0,
          isConstrainedNetwork: true,
          isUltraSlowNetwork: true,
          saveData: true,
          prefersReducedMotion: false,
          allowParticles: false,
          allowBackdropBlur: false,
          allowHeavySvgAnimations: false,
          gifAutoPlay: false,
          gifDefaultPosterInLists: true,
          readerDomWindowBack: 1,
          readerDomWindowAhead: 2,
          readerDecodeWindow: 2,
          readerPrefetchLookahead: 20,
          readerPrefetchConcurrency: 1,
          readerAdultBlobLru: 12,
          readerNextChapterPages: 0,
          readerPreloadRootMargin: '600px 0px'
        },
        measuredKbps: 250,
        viewportWidth: 360
      })
    ).toBe(540);
  });
});
