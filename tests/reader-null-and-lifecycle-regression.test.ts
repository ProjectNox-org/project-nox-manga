import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  executeYugabyteSql: vi.fn(async (_sql?: string, _params?: any[], _env?: any): Promise<{ rows: any[]; rowCount: number }> => ({ rows: [], rowCount: 0 })),
  readerChapter: vi.fn(async () => ({ data: null as any })),
  readerContent: vi.fn(async (): Promise<{ data: { pages: any[]; siblings: any[] } }> => ({ data: { pages: [], siblings: [] } })),
  readerPreviewTarget: vi.fn(async () => ({ data: null as any })),
  readerPreviewWork: vi.fn(async () => ({ data: null as any })),
  createNotification: vi.fn(async (_payload?: any) => {})
}));

vi.mock('$lib/server/yugabyte', () => ({
  executeYugabyteSql: mocks.executeYugabyteSql,
  withYugabyteReadSession: vi.fn(async (_env: any, fn: (env: any) => Promise<any>) => fn(_env))
}));

vi.mock('$lib/server/reader-editorial', () => ({
  readerChapter: mocks.readerChapter,
  readerContent: mocks.readerContent,
  readerPreviewTarget: mocks.readerPreviewTarget,
  readerPreviewWork: mocks.readerPreviewWork,
  isChapterSlugDuplicateInWork: vi.fn(async () => false)
}));

vi.mock('$lib/server/home-cache', () => ({
  invalidateHomePublicCache: vi.fn()
}));

vi.mock('$lib/server/trending', () => ({
  invalidateTrendingCache: vi.fn()
}));

vi.mock('$lib/server/notifications', () => ({
  createNotification: mocks.createNotification
}));

vi.mock('$lib/server/mentions', () => ({
  dispatchMentions: vi.fn(async () => {})
}));

vi.mock('$lib/server/session-cache', () => ({
  invalidateUserSession: vi.fn()
}));

vi.mock('$lib/server/ranking-cache', () => ({
  invalidateRankingCache: vi.fn()
}));

vi.mock('$lib/server/obra-cache', () => ({
  invalidateObraAuxCache: vi.fn()
}));

vi.mock('$lib/server/admin-cache', () => ({
  invalidateAdminCatalogCaches: vi.fn(),
  invalidateAdminStaffCache: vi.fn()
}));

vi.mock('$lib/server/comment-rate-limit', () => ({
  checkCommentPostLimit: vi.fn(async () => 'allowed')
}));

vi.mock('$lib/server/db', () => ({
  member: vi.fn((locals: any) => {
    if (!locals?.user) {
      const err = new Error('Não autenticado') as Error & { status: number };
      err.status = 401;
      throw err;
    }
  })
}));

import { chapterReaderHref, normalizeChapterRouteId, normalizeChapterUuid } from '../src/lib/chapter-identity';
import { load as loadReader } from '../src/routes/ler/[id]/+page.server';
import { GET as getChapterPages } from '../src/routes/api/chapters/[id]/pages/+server';
import { POST as postChapterView } from '../src/routes/api/chapters/[id]/view/+server';
import { POST as postAction } from '../src/routes/api/action/+server';

const VALID_WORK_ID = '11111111-1111-4111-8111-111111111111';
const VALID_CH1_ID = '22222222-2222-4222-8222-222222222222';
const VALID_CH2_ID = '33333333-3333-4333-8333-333333333333';
const MISSING_CH_ID = '44444444-4444-4444-8444-444444444444';

describe('chapter route id validation and safe href generation', () => {
  it('rejects null, undefined, literal "null"/"undefined", and path-breaking ids', () => {
    for (const bad of [null, undefined, '', '   ', 'null', 'NULL', 'undefined', 'NaN', 'false', '../foo', 'a/b', 'a?b']) {
      expect(normalizeChapterRouteId(bad)).toBeNull();
      expect(chapterReaderHref(bad)).toBeNull();
      expect(normalizeChapterUuid(bad)).toBeNull();
    }
  });

  it('preserves valid UUIDs and local fixture identifiers for href generation while enforcing strict UUIDs for DB queries', () => {
    expect(chapterReaderHref(VALID_CH1_ID)).toBe(`/ler/${VALID_CH1_ID}`);
    expect(chapterReaderHref(VALID_CH1_ID, '#comment-1')).toBe(`/ler/${VALID_CH1_ID}#comment-1`);
    expect(chapterReaderHref('qa-first')).toBe('/ler/qa-first');
    expect(normalizeChapterUuid(VALID_CH1_ID)).toBe(VALID_CH1_ID);
    expect(normalizeChapterUuid('qa-first')).toBeNull();
  });
});

describe('/ler/[id] server load invalid and edge cases', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(['null', 'undefined', 'NaN'])(
    'returns HTTP 404 for invalid chapter literal %j without hitting YugabyteDB',
    async (badId) => {
      await expect(
        loadReader({
          locals: { user: null, role: null, sessionCache: null },
          params: { id: badId },
          url: new URL(`https://projectnox.org/ler/${badId}`),
          cookies: { get: () => undefined },
          setHeaders: vi.fn(),
          platform: { env: {} }
        } as any)
      ).rejects.toMatchObject({ status: 404 });

      expect(mocks.readerChapter).not.toHaveBeenCalled();
      expect(mocks.executeYugabyteSql).not.toHaveBeenCalled();
    }
  );

  it.each(['not-a-uuid', '12345'])(
    'returns HTTP 404 for malformed non-UUID %j in production runtime without hitting YugabyteDB',
    async (badId) => {
      vi.stubEnv('VITEST', '');
      try {
        await expect(
          loadReader({
            locals: { user: null, role: null, sessionCache: null },
            params: { id: badId },
            url: new URL(`https://projectnox.org/ler/${badId}`),
            cookies: { get: () => undefined },
            setHeaders: vi.fn(),
            platform: { env: {} }
          } as any)
        ).rejects.toMatchObject({ status: 404 });

        expect(mocks.readerChapter).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    }
  );

  it('converts PostgreSQL 22P02 invalid UUID errors into HTTP 404 instead of HTTP 500', async () => {
    const pgErr = Object.assign(new Error('invalid input syntax for type uuid: "bad"'), { code: '22P02' });
    mocks.readerChapter.mockRejectedValueOnce(pgErr);

    await expect(
      loadReader({
        locals: { user: null, role: null, sessionCache: null },
        params: { id: 'bad-id-reached-db' },
        url: new URL('https://projectnox.org/ler/bad-id-reached-db'),
        cookies: { get: () => undefined },
        setHeaders: vi.fn(),
        platform: { env: {} }
      } as any)
    ).rejects.toMatchObject({ status: 404 });
  });

  it('returns HTTP 404 (never 500) for a valid nonexistent UUID', async () => {
    mocks.readerChapter.mockResolvedValueOnce({ data: null });
    mocks.executeYugabyteSql.mockResolvedValueOnce({ rows: [], rowCount: 0 });

    await expect(
      loadReader({
        locals: { user: null, role: null, sessionCache: null },
        params: { id: MISSING_CH_ID },
        url: new URL(`https://projectnox.org/ler/${MISSING_CH_ID}`),
        cookies: { get: () => undefined },
        setHeaders: vi.fn(),
        platform: { env: {} }
      } as any)
    ).rejects.toMatchObject({ status: 404 });
  });

  it('prevents self-redirect loops when chapter_redirects points to the same UUID', async () => {
    mocks.readerChapter.mockResolvedValueOnce({ data: null });
    mocks.executeYugabyteSql.mockResolvedValueOnce({ rows: [{ new_id: MISSING_CH_ID }], rowCount: 1 });

    await expect(
      loadReader({
        locals: { user: null, role: null, sessionCache: null },
        params: { id: MISSING_CH_ID },
        url: new URL(`https://projectnox.org/ler/${MISSING_CH_ID}`),
        cookies: { get: () => undefined },
        setHeaders: vi.fn(),
        platform: { env: {} }
      } as any)
    ).rejects.toMatchObject({ status: 404 });
  });

  it('returns HTTP 404 when a chapter is blocked as DELETED_ADMIN or UNPUBLISHED_FOR_REVISION', async () => {
    const work = { id: VALID_WORK_ID, title: 'Obra', slug: 'obra', kind: 'MANGA', published: true, content_rating: 'GENERAL' };
    const ch = {
      id: VALID_CH1_ID,
      work_id: VALID_WORK_ID,
      number: 1,
      display_number: '1',
      title: 'Cap 1',
      published_at: '2026-11-28T00:00:00Z',
      works: work
    };
    mocks.readerChapter.mockResolvedValueOnce({ data: ch });
    mocks.executeYugabyteSql.mockResolvedValueOnce({ rows: [{ mode: 'DELETED_ADMIN' }], rowCount: 1 });

    await expect(
      loadReader({
        locals: { user: null, role: null, sessionCache: null },
        params: { id: VALID_CH1_ID },
        url: new URL(`https://projectnox.org/ler/${VALID_CH1_ID}`),
        cookies: { get: () => undefined },
        setHeaders: vi.fn(),
        platform: { env: {} }
      } as any)
    ).rejects.toMatchObject({ status: 404 });
  });

  it('loads a valid chapter with null previous/next when it is the only chapter', async () => {
    const work = { id: VALID_WORK_ID, title: 'Obra Única', slug: 'obra-unica', kind: 'MANGA', published: true, content_rating: 'GENERAL' };
    const ch = {
      id: VALID_CH1_ID,
      work_id: VALID_WORK_ID,
      number: 1,
      display_number: '1',
      title: 'Cap 1',
      published_at: '2026-11-28T00:00:00Z',
      works: work
    };
    mocks.readerChapter.mockResolvedValueOnce({ data: ch });
    mocks.readerContent.mockResolvedValueOnce({
      data: {
        pages: [{ position: 1, media_id: VALID_CH2_ID, width: 800, height: 1200 }],
        siblings: [ch]
      }
    });

    const { _loadReaderByChapterId } = await import('../src/routes/ler/[id]/+page.server');
    const data = await _loadReaderByChapterId({
      locals: { user: null, role: null, sessionCache: null },
      url: new URL('https://projectnox.org/ler/obra-unica/capitulo-1'),
      cookies: { get: () => undefined },
      setHeaders: vi.fn(),
      platform: { env: {} }
    } as any, VALID_CH1_ID, true);

    expect(data.chapter.id).toBe(VALID_CH1_ID);
    expect(data.previous).toBeNull();
    expect(data.next).toBeNull();
    expect(data.siblings).toHaveLength(1);
  });
});

describe('chapter API endpoints and comment notifications reject literal "null" ids', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('GET /api/chapters/null/pages returns 404 without querying YugabyteDB', async () => {
    const res = await getChapterPages({
      params: { id: 'null' },
      locals: { user: null, role: null },
      cookies: { get: () => undefined },
      platform: { env: {} },
      request: new Request('https://projectnox.org/api/chapters/null/pages')
    } as any);

    expect(res.status).toBe(404);
    expect(mocks.readerChapter).not.toHaveBeenCalled();
  });

  it('POST /api/chapters/null/view returns 400 without querying YugabyteDB', async () => {
    const res = await postChapterView({
      params: { id: 'null' },
      locals: { user: null },
      request: new Request('https://projectnox.org/api/chapters/null/view', { method: 'POST' }),
      getClientAddress: () => '127.0.0.1',
      platform: { env: {} },
      cookies: { set: vi.fn() }
    } as any);

    expect(res.status).toBe(400);
    expect(mocks.executeYugabyteSql).not.toHaveBeenCalled();
  });

  it('POST /api/action comment reply never emits /ler/null when chapter_id is "null"', async () => {
    mocks.executeYugabyteSql.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO comments')) {
        return {
          rows: [{ id: '55555555-5555-4555-8555-555555555555', user_id: VALID_WORK_ID, work_id: VALID_WORK_ID, chapter_id: null, parent_id: '66666666-6666-4666-8666-666666666666', body: 'oi', removed: false, created_at: new Date().toISOString() }],
          rowCount: 1
        };
      }
      if (sql.includes('FROM works WHERE id')) {
        return { rows: [{ slug: 'obra-teste', title: 'Obra Teste' }], rowCount: 1 };
      }
      if (sql.includes('SELECT user_id, body FROM comments')) {
        return { rows: [{ user_id: '77777777-7777-4777-8777-777777777777', body: 'pai' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });

    await postAction({
      request: new Request('https://projectnox.org/api/action', {
        method: 'POST',
        body: JSON.stringify({
          scope: 'member',
          action: 'comment',
          data: {
            work_id: VALID_WORK_ID,
            chapter_id: 'null',
            parent_id: '66666666-6666-4666-8666-666666666666',
            body: 'Resposta teste'
          }
        })
      }),
      locals: {
        user: { id: VALID_WORK_ID },
        sessionCache: { profile: { display_name: 'Tester', username: 'tester' } }
      },
      platform: { env: {} }
    } as any);

    expect(mocks.createNotification).toHaveBeenCalled();
    const callArg = mocks.createNotification.mock.calls[0]?.[0] as { deepLink?: string } | undefined;
    expect(callArg?.deepLink).toBeTruthy();
    expect(callArg?.deepLink).not.toContain('/ler/null');
    expect(callArg?.deepLink).toContain('/obra/obra-teste');
  });
});

describe('Svelte lifecycle hygiene guards', () => {
  it('Reader.svelte guards onDestroy and flushSaveProgress against SSR execution', () => {
    const readerSrc = readFileSync(new URL('../src/lib/components/Reader.svelte', import.meta.url), 'utf8');
    const onDestroyMatch = readerSrc.match(/onDestroy\(\(\)\s*=>\s*\{[\s\S]*?\n\s*\}\);/);
    expect(onDestroyMatch).not.toBeNull();
    expect(onDestroyMatch![0]).toContain('if (!browser) return;');

    const flushMatch = readerSrc.match(/async function flushSaveProgress[\s\S]*?if\s*\([^\n]*sending[^\n]*\)\s*return;/);
    expect(flushMatch).not.toBeNull();
    expect(flushMatch![0]).toContain('!browser');
  });

  it('obra/[slug]/+page.svelte never calls onDestroy inside onMount', () => {
    const obraSrc = readFileSync(new URL('../src/routes/obra/[slug]/+page.svelte', import.meta.url), 'utf8');
    expect(obraSrc).not.toMatch(/onMount\([\s\S]*onDestroy\(/);
  });
});
