import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

const mocks = vi.hoisted(() => ({
  executePostgresSql: vi.fn(),
  invalidateUserSession: vi.fn(),
  invalidateRankingCache: vi.fn(),
  invalidateObraAuxCache: vi.fn()
}));

vi.mock('$lib/server/postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/server/postgres')>();
  return {
    ...actual,
    executePostgresSql: mocks.executePostgresSql
  };
});

vi.mock('$lib/server/session-cache', () => ({
  invalidateUserSession: mocks.invalidateUserSession
}));

vi.mock('$lib/server/ranking-cache', () => ({
  invalidateRankingCache: mocks.invalidateRankingCache
}));

vi.mock('$lib/server/obra-cache', () => ({
  invalidateObraAuxCache: mocks.invalidateObraAuxCache
}));

vi.mock('$lib/server/db', () => ({
  member: vi.fn()
}));

const { POST: actionPost } = await import('../src/routes/api/action/+server');
const { GET: v1Get, POST: v1Post } = await import('../src/routes/api/v1/[...path]/+server');
const { enrichReadingRowsWithCatalog } = await import('../src/lib/server/reading-history');
const { estimateChapterStorageBytes, groupOfflineChaptersByWork } = await import('../src/lib/offline-storage');

const UID = '11111111-1111-4111-8111-111111111111';
const WID = '22222222-2222-4222-8222-222222222222';
const CH1 = '33333333-3333-4333-8333-333333333331';
const CH2 = '33333333-3333-4333-8333-333333333332';

function makeActionEvent(body: unknown, user: any = { id: UID }) {
  return {
    request: new Request('https://projectnox.org/api/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }),
    locals: { user, role: 'USER', db: {} },
    platform: { env: {} }
  };
}

describe('Manual Mark Read / Unmark Anti-XP & Ledger Immutability', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects unauthenticated or invalid mark_chapters_read requests', async () => {
    await expect(
      actionPost(makeActionEvent({ scope: 'member', action: 'mark_chapters_read', data: { chapterIds: [CH1] } }, null) as any)
    ).rejects.toMatchObject({ status: 401 });

    await expect(
      actionPost(makeActionEvent({ scope: 'member', action: 'mark_chapters_read', data: { chapterIds: ['invalid-id'] } }) as any)
    ).rejects.toMatchObject({ status: 400 });
  });

  it('mark_chapters_read updates reading only with ZERO xp_awards, ZERO members.xp, ZERO chapter_views, ZERO achievements', async () => {
    mocks.executePostgresSql
      .mockResolvedValueOnce({
        rows: [
          { id: CH1, work_id: WID, total_pages: 18 },
          { id: CH2, work_id: WID, total_pages: 22 }
        ],
        rowCount: 2
      })
      .mockResolvedValueOnce({
        rows: [
          { chapter_id: CH1, page: 18, max_page: 18, completed_at: '2026-12-07T00:00:00.000Z' },
          { chapter_id: CH2, page: 22, max_page: 22, completed_at: '2026-12-07T00:00:00.000Z' }
        ],
        rowCount: 2
      });

    const res = await actionPost(
      makeActionEvent({
        scope: 'member',
        action: 'mark_chapters_read',
        data: { chapterIds: [CH1, CH2], workId: WID, xp: 999999 }
      }) as any
    );

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toMatchObject({
      ok: true,
      updatedCount: 2,
      xp_award: null
    });

    const executedSql = mocks.executePostgresSql.mock.calls.map((c) => String(c[0])).join('\n');
    expect(executedSql).toContain('INSERT INTO public.reading');
    expect(executedSql).not.toMatch(/xp_awards|xp_ledger|UPDATE\s+(public\.)?members|chapter_views|evaluate_achievements/i);
    expect(mocks.invalidateRankingCache).not.toHaveBeenCalled();
  });

  it('unmark_chapters_read clears reading state without ever deleting or altering xp_awards', async () => {
    mocks.executePostgresSql.mockResolvedValueOnce({
      rows: [{ chapter_id: CH1 }],
      rowCount: 1
    });

    const resDel = await actionPost(
      makeActionEvent({
        scope: 'member',
        action: 'unmark_chapters_read',
        data: { chapterIds: [CH1] }
      }) as any
    );
    expect(resDel.status).toBe(200);
    expect(await resDel.json()).toMatchObject({ ok: true, updatedCount: 1, xp_award: null });

    const delSql = String(mocks.executePostgresSql.mock.calls[0][0]);
    expect(delSql).toContain('DELETE FROM public.reading');
    expect(delSql).not.toMatch(/xp_awards|xp_ledger|members/i);

    mocks.executePostgresSql.mockClear();
    mocks.executePostgresSql.mockResolvedValueOnce({
      rows: [{ chapter_id: CH1 }],
      rowCount: 1
    });

    const resPreserve = await actionPost(
      makeActionEvent({
        scope: 'member',
        action: 'unmark_chapters_read',
        data: { chapterIds: [CH1], preserveHistory: true }
      }) as any
    );
    expect(resPreserve.status).toBe(200);
    const updSql = String(mocks.executePostgresSql.mock.calls[0][0]);
    expect(updSql).toContain('UPDATE public.reading');
    expect(updSql).toContain('completed_at = NULL');
    expect(updSql).not.toMatch(/xp_awards|xp_ledger|members/i);
  });

  it('prevents XP farming via PGlite ledger immutability when unmarking and re-reading a chapter', async () => {
    const db = new PGlite();
    await db.exec(`
      CREATE TABLE public.members (id uuid PRIMARY KEY, xp integer NOT NULL DEFAULT 0);
      CREATE TABLE public.reading (
        user_id uuid NOT NULL,
        chapter_id uuid NOT NULL,
        page integer NOT NULL DEFAULT 1,
        max_page integer NOT NULL DEFAULT 1,
        started_at timestamptz DEFAULT now(),
        updated_at timestamptz DEFAULT now(),
        completed_at timestamptz,
        PRIMARY KEY (user_id, chapter_id)
      );
      CREATE TABLE public.xp_awards (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL,
        chapter_id uuid NOT NULL,
        work_id uuid NOT NULL,
        amount integer NOT NULL,
        source text NOT NULL DEFAULT 'web',
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT unique_user_chapter_xp UNIQUE (user_id, chapter_id)
      );
      INSERT INTO public.members (id, xp) VALUES ('${UID}', 0);
    `);

    // 1. Legitimate first read grants 150 XP
    await db.query(
      `WITH new_award AS (
         INSERT INTO public.xp_awards (user_id, chapter_id, work_id, amount, source)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 150, 'web')
         ON CONFLICT (user_id, chapter_id) DO NOTHING
         RETURNING user_id, amount
       )
       UPDATE public.members m SET xp = m.xp + na.amount FROM new_award na WHERE m.id = na.user_id;`,
      [UID, CH1, WID]
    );
    await db.query(
      `INSERT INTO public.reading (user_id, chapter_id, page, max_page, completed_at) VALUES ($1::uuid, $2::uuid, 10, 10, now());`,
      [UID, CH1]
    );

    // 2. Manual unmark deletes from reading ONLY; xp_awards stays intact
    await db.query(`DELETE FROM public.reading WHERE user_id = $1::uuid AND chapter_id = $2::uuid;`, [UID, CH1]);

    // 3. Re-reading chapter later hits unique_user_chapter_xp and yields 0 extra XP
    await db.query(
      `WITH new_award AS (
         INSERT INTO public.xp_awards (user_id, chapter_id, work_id, amount, source)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 150, 'web')
         ON CONFLICT (user_id, chapter_id) DO NOTHING
         RETURNING user_id, amount
       )
       UPDATE public.members m SET xp = m.xp + na.amount FROM new_award na WHERE m.id = na.user_id;`,
      [UID, CH1, WID]
    );

    const memberRes = await db.query<{ xp: number }>(`SELECT xp FROM public.members WHERE id = $1::uuid;`, [UID]);
    expect(memberRes.rows[0].xp).toBe(150);
  });
});

describe('N18 History & 500 Resilience + Offline Blob Storage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('guards invalid dates in enrichReadingRowsWithCatalog without throwing RangeError', async () => {
    const rows = await enrichReadingRowsWithCatalog(
      [
        {
          chapter_id: CH1,
          work_id: WID,
          page: 3,
          chapter_catalog_id: CH1,
          chapter_number: '1',
          chapter_published_at: 'invalid-date-string',
          work_catalog_id: WID,
          work_slug: 'obra-teste',
          work_title: 'Obra Teste',
          work_published: true,
          work_age_rating: 18,
          work_is_adult: true
        }
      ],
      null
    );

    expect(rows).toHaveLength(1);
    expect(rows[0].chapters.published_at).toBeNull();
    expect(rows[0].chapters.works.is_adult).toBe(true);
    expect(rows[0].chapters.works.age_rating).toBe(18);
  });

  it('returns degraded safe JSON instead of HTTP 500 on GET /api/v1/history failure and passes page/total in POST /events/read', async () => {
    mocks.executePostgresSql.mockRejectedValueOnce(new Error('Connection timeout'));
    const histRes = await v1Get({
      locals: { user: { id: UID } },
      params: { path: 'history' },
      url: new URL('https://projectnox.org/api/v1/history?page=1'),
      platform: {}
    } as any);

    expect(histRes.status).toBe(200);
    const histBody = await histRes.json();
    expect(histBody).toMatchObject({ data: [], total: 0, degraded: true });

    mocks.executePostgresSql.mockResolvedValueOnce({
      rows: [{ page: 7, max_page: 7, completed_at: null }],
      rowCount: 1
    });
    const postRes = await v1Post({
      locals: { user: { id: UID } },
      params: { path: 'events/read' },
      request: new Request('https://projectnox.org/api/v1/events/read', {
        method: 'POST',
        body: JSON.stringify({ chapterId: CH1, page: 7, total: 20, completed: false })
      }),
      platform: {}
    } as any);

    expect(postRes.status).toBe(200);
    const postBody = await postRes.json();
    expect(postBody).toMatchObject({ ok: true, page: 7, total: 20, completed: false, xp: null });
  });

  it('estimates native Blob and byteLength offline chapters accurately alongside legacy base64', () => {
    const blob = new Blob([new Uint8Array(2048)], { type: 'image/webp' });
    const bytes = estimateChapterStorageBytes({
      chapterId: CH1,
      workId: WID,
      workTitle: 'Obra',
      workSlug: 'obra',
      number: '1',
      title: null,
      pages: [
        { position: 1, mediaId: 'm1', blob, byteLength: 2048, blobUrl: 'blob:https://nox/abc' },
        { position: 2, mediaId: 'm2', byteLength: 1024 }
      ],
      downloadedAt: '2026-12-07T00:00:00.000Z',
      totalPages: 2
    });
    expect(bytes).toBe(3072);

    const groups = groupOfflineChaptersByWork([
      {
        chapterId: CH1,
        workId: WID,
        workTitle: 'Obra',
        workSlug: 'obra',
        number: '1',
        title: null,
        pages: [{ position: 1, mediaId: 'm1', blob, byteLength: 2048 }],
        downloadedAt: '2026-12-07T00:00:00.000Z',
        totalPages: 1
      }
    ]);
    expect(groups[0].isFullyDownloaded).toBe(true);
    expect(groups[0].totalStorageBytes).toBe(2048);
  });
});
