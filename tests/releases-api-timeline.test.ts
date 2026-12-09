import { expect, it, vi } from 'vitest';

vi.mock('$env/dynamic/private', () => ({ env: {} }));
vi.mock('$env/dynamic/public', () => ({ env: {} }));

import * as yugabyte from '../src/lib/server/postgres';
import { clearReleasesApiCacheForTests, getOrLoadCachedReleases } from '../src/lib/server/releases-api-cache';
import { GET } from '../src/routes/api/releases/+server';

it('keeps every timeline chapter for a work and cursors from the final chapter', async () => {
  const rows = Array.from({ length: 5 }, (_, index) => ({
    work_id: '11111111-1111-4111-8111-111111111111',
    work_slug: 'one-piece',
    work_title: 'One Piece',
    work_cover_id: null,
    work_kind: 'MANGA',
    work_content_rating: 'GENERAL',
    latest_published_at: `2026-09-28T00:0${5 - index}:00Z`,
    chapter_id: `00000000-0000-4000-8000-00000000000${index + 1}`,
    chapter_number: index + 1,
    chapter_display_number: String(index + 1),
    canonical_chapter_key: `default:${index + 1}`,
    chapter_order_key: String(index + 1),
    chapter_kind: 'CHAPTER',
    chapter_edition: null,
    chapter_language: 'pt-BR',
    chapter_title: null,
    chapter_published_at: `2026-09-28T00:0${5 - index}:00Z`
  }));
  vi.spyOn(yugabyte, 'fetchRecentReleaseTimelineFromPostgres').mockResolvedValue(rows as any);

  const response = await GET({
    url: new URL('https://manga.project-nox.test/api/releases?limit=5'),
    platform: { env: {} }
  } as any);
  const json = await response.json();

  expect(json.releases).toHaveLength(1);
  expect(json.releases[0].chapters).toHaveLength(5);
  expect(json.hasMore).toBe(true);
  expect(json.nextCursorTime).toBe(rows[4].chapter_published_at);
  expect(json.nextCursorId).toBe(rows[4].chapter_id);
});

it('caches /api/releases in shared server store across identical requests and invalidates on publish event', async () => {
  clearReleasesApiCacheForTests();
  const fetchSpy = vi.spyOn(yugabyte, 'fetchRecentReleaseTimelineFromPostgres').mockResolvedValue([]);

  // Repeated identical requests before any publish hit shared server cache once while sending no-store to browser
  const res1 = await GET({
    url: new URL('https://manga.project-nox.test/api/releases?cursorId=uuid-seq&cursorTime=2026-11-05T00:00:00Z&limit=10'),
    platform: { env: {} }
  } as any);
  const res2 = await GET({
    url: new URL('https://manga.project-nox.test/api/releases?cursorId=uuid-seq&cursorTime=2026-11-05T00:00:00Z&limit=10'),
    platform: { env: {} }
  } as any);
  expect(res1.status).toBe(200);
  expect(res2.status).toBe(200);
  expect(fetchSpy).toHaveBeenCalledTimes(1);

  const { handleReleaseChangeEvent } = await import('../src/lib/server/releases-realtime');
  handleReleaseChangeEvent({ op: 'INSERT', mode: 'NORMAL', workId: 'w-new', chapterId: 'c-new' });
  await GET({
    url: new URL('https://manga.project-nox.test/api/releases?cursorId=uuid-seq&cursorTime=2026-11-05T00:00:00Z&limit=10'),
    platform: { env: {} }
  } as any);
  expect(fetchSpy).toHaveBeenCalledTimes(2);

  // Bounded cache store capacity (100 max entries)
  const loaderSpy = vi.fn(async () => []);
  for (let i = 0; i < 120; i++) {
    await getOrLoadCachedReleases(`lru-${i}`, 'NORMAL', loaderSpy, 10_000);
  }
  expect(loaderSpy).toHaveBeenCalledTimes(120);

  await getOrLoadCachedReleases('lru-115', 'NORMAL', loaderSpy, 10_000);
  expect(loaderSpy).toHaveBeenCalledTimes(120);

  await getOrLoadCachedReleases('lru-0', 'NORMAL', loaderSpy, 10_000);
  expect(loaderSpy).toHaveBeenCalledTimes(121);
});
