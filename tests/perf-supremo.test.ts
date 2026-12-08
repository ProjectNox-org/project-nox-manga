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
    expect(b0.readerDomWindowBack).toBe(2);
    expect(b0.readerDomWindowAhead).toBe(3);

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
