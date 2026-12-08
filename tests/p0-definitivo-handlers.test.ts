import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  executedSql: [] as Array<{ sql: string; params: any[] }>,
  fetchCatalogCalls: [] as any[],
  ageStatus: 'MINOR' as 'ADULT' | 'MINOR' | null,
  storedId: '11111111-1111-4111-8111-111111111111'
}));

vi.mock('$lib/server/postgres', async () => {
  return {
    executePostgresSql: vi.fn(async (sql: string, params: any[] = []) => {
      state.executedSql.push({ sql, params });
      if (sql.includes('FROM public.trending_works') || sql.includes('LEFT JOIN cur')) {
        return {
          rows: [
            {
              id: 'w1',
              title: 'Work 1',
              slug: 'work-1',
              views_count: 100,
              period_views: 5
            }
          ],
          rowCount: 1
        };
      }
      return { rows: [], rowCount: 0 };
    }),
    fetchCatalogFromPostgres: vi.fn(async (opts: any) => {
      state.fetchCatalogCalls.push(opts);
      return {
        works: [{ id: 'w-res', title: 'Sample', slug: 'sample' }],
        count: 1,
        hasMore: false
      };
    }),
    resolveWorksHasAdultTagFlag: vi.fn(async () => true),
    unwrapBasePostgresEnv: (env: any) => env
  };
});

vi.mock('$lib/server/media', () => ({
  RateLimitError: class RateLimitError extends Error {},
  storeImage: vi.fn(async () => ({ id: state.storedId }))
}));

vi.mock('$lib/server/age-access', () => ({
  resolveServerAgeStatus: vi.fn(async () => state.ageStatus),
  isAdultAccessAuthorized: (s: string | null) => s === 'ADULT'
}));

import { POST as uploadScanMedia } from '../src/routes/scan/media/upload/+server';
import { GET as getWorks } from '../src/routes/api/works/+server';
import { getTrendingWorks } from '../src/lib/server/trending';

describe('P0 Definitivo — Route Handlers & Trending SQL Behavior', () => {
  beforeEach(() => {
    state.executedSql.length = 0;
    state.fetchCatalogCalls.length = 0;
    state.ageStatus = 'MINOR';
  });

  it('Bug #1: POST /scan/media/upload returns structured JSON 401 when unauthenticated and accepts candidate logo without scan_id', async () => {
    const unauthRes = await uploadScanMedia({
      request: new Request('https://projectnox.org/scan/media/upload', { method: 'POST' }),
      locals: { user: null, role: null },
      url: new URL('https://projectnox.org/scan/media/upload'),
      platform: {}
    } as any);

    expect(unauthRes.status).toBe(401);
    const unauthBody = await unauthRes.json();
    expect(unauthBody.ok).toBe(false);
    expect(unauthBody.code).toBe('UNAUTHENTICATED');

    const form = new FormData();
    form.set('purpose', 'scan_candidate_logo');
    form.set('file', new File([new Uint8Array([137, 80, 78, 71])], 'logo.png', { type: 'image/png' }));

    const okRes = await uploadScanMedia({
      request: new Request('https://projectnox.org/scan/media/upload', {
        method: 'POST',
        body: form
      }),
      locals: { user: { id: '22222222-2222-4222-8222-222222222222' }, role: 'MEMBER' },
      url: new URL('https://projectnox.org/scan/media/upload?purpose=scan_candidate_logo'),
      platform: {}
    } as any);

    expect(okRes.status).toBe(200);
    const okBody = await okRes.json();
    expect(okBody.ok).toBe(true);
    expect(okBody.id).toBe(state.storedId);
  });

  it('Bug #4: GET /api/works?tag=adulto-18 automatically enables adultOptIn while enforcing age gate', async () => {
    state.ageStatus = 'MINOR';
    const gatedRes = await getWorks({
      url: new URL('https://projectnox.org/api/works?tag=adulto-18'),
      locals: { user: null },
      cookies: { get: () => null },
      platform: {}
    } as any);

    expect(gatedRes.status).toBe(403);
    const gatedJson = await gatedRes.json();
    expect(gatedJson.ageGateRequired).toBe(true);
    expect(state.fetchCatalogCalls).toHaveLength(0);

    state.ageStatus = 'ADULT';
    const adultOkRes = await getWorks({
      url: new URL('https://projectnox.org/api/works?tag=adulto-18'),
      locals: { user: { id: '33333333-3333-4333-8333-333333333333' } },
      cookies: { get: () => null },
      platform: {}
    } as any);

    expect(adultOkRes.status).toBe(200);
    expect(state.fetchCatalogCalls).toHaveLength(1);
    expect(state.fetchCatalogCalls[0].includeAdult).toBe(true);
  });

  it('Bug #4: GET /api/works with normal tag excludes adult works when adult param is absent', async () => {
    const normalRes = await getWorks({
      url: new URL('https://projectnox.org/api/works?tag=acao'),
      locals: { user: null },
      cookies: { get: () => null },
      platform: {}
    } as any);

    expect(normalRes.status).toBe(200);
    expect(state.fetchCatalogCalls).toHaveLength(1);
    expect(state.fetchCatalogCalls[0].includeAdult).toBeUndefined();
    expect(state.fetchCatalogCalls[0].tag).toBe('acao');
  });

  it('§06: getTrendingWorks uses LEFT JOIN cur so sparse periods still fill even rows', async () => {
    const works = await getTrendingWorks({} as any, 'week', { limit: 18, mode: 'NORMAL' });
    expect(works.length).toBeGreaterThan(0);
    const trendingQuery = state.executedSql.find((q) => q.sql.includes('LEFT JOIN cur'));
    expect(trendingQuery).toBeDefined();
    expect(trendingQuery?.sql).not.toContain('INNER JOIN cur');
  });
});
