import { json } from '@sveltejs/kit';
import { verifyMihonAuth } from '$lib/server/mihon';
import { fetchRecentReleaseTimelineFromPostgres } from '$lib/server/postgres';
import { getOrLoadCachedReleases, RELEASES_API_CACHE_TTL_MS, type ReleaseCacheMode } from '$lib/server/releases-api-cache';

export const GET = async ({ request, url, platform }: any) => {
  const rawMode = (url.searchParams.get('mode') || 'NORMAL').trim().toUpperCase();
  const mode: 'NORMAL' | 'ADULT' = rawMode === 'ADULT' ? 'ADULT' : 'NORMAL';

  if (mode === 'ADULT') {
    const auth = await verifyMihonAuth(request, platform?.env);
    if (!auth.authenticated || auth.ageStatus !== 'ADULT') {
      return json(
        { error: 'Conteúdo adulto (+18) requer conta Project Nox elegível.', releases: [], has_more: false },
        {
          status: 403,
          headers: { 'Cache-Control': 'private, no-store', Vary: 'Authorization' }
        }
      );
    }
  }

  const limit = Math.min(48, Math.max(1, Number.parseInt(url.searchParams.get('limit') || '24', 10) || 24));
  const cursorTime = url.searchParams.get('cursor_time') || null;
  const cursorId = url.searchParams.get('cursor_id') || null;
  const rawKind = (url.searchParams.get('kind') || '').trim().toUpperCase();
  const kind = rawKind && rawKind !== 'ALL' ? rawKind : null;
  const cacheMode: ReleaseCacheMode = mode === 'ADULT' ? 'ADULT' : 'NORMAL';

  const rows = (await getOrLoadCachedReleases(
    JSON.stringify(['mihon-v1', limit, cursorTime, cursorId, kind, mode]),
    cacheMode,
    () => fetchRecentReleaseTimelineFromPostgres(limit, cursorTime, cursorId, platform?.env, kind, mode),
    RELEASES_API_CACHE_TTL_MS
  )) as any[];

  const mediaBaseUrl = (platform?.env?.MEDIA_CDN_URL || '').replace(/\/+$/, '') || url.origin;
  const worksMap = new Map<string, any>();

  for (const row of rows || []) {
    if (!row?.work_id || worksMap.has(row.work_id)) continue;
    worksMap.set(row.work_id, {
      id: row.work_id,
      slug: row.work_slug,
      title: row.work_title,
      kind: row.work_kind || 'UNKNOWN',
      content_rating: row.work_content_rating || 'GENERAL',
      age_rating: row.work_age_rating ?? null,
      is_adult: Boolean(row.work_is_adult),
      cover_url: row.work_cover_id ? `${mediaBaseUrl}/media/${row.work_cover_id}` : null,
      latest_published_at: row.latest_published_at || row.chapter_published_at || null
    });
  }

  const lastRow = rows.length > 0 ? rows[rows.length - 1] : null;
  return json(
    {
      ok: true,
      mode,
      works: Array.from(worksMap.values()),
      has_more: rows.length === limit,
      next_cursor_time: lastRow?.chapter_published_at || null,
      next_cursor_id: lastRow?.chapter_id || null
    },
    {
      headers:
        mode === 'ADULT'
          ? { 'Cache-Control': 'private, no-store', Vary: 'Authorization' }
          : { 'Cache-Control': 'public, max-age=30, s-maxage=60, stale-while-revalidate=120' }
    }
  );
};
