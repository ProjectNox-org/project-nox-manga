import { json } from '@sveltejs/kit';
import { parseOptionalHomeMode } from '$lib/adult-classification';
import { isAdultAccessAuthorized, resolveServerAgeStatus } from '$lib/server/age-access';
import { fetchRecentReleaseTimelineFromPostgres } from '$lib/server/postgres';
import {
  getOrLoadCachedReleases,
  RELEASES_API_CACHE_TTL_MS,
  type ReleaseCacheMode
} from '$lib/server/releases-api-cache';
import { getReleaseRealtimeState, noteObservedReleaseTimestamp } from '$lib/server/releases-realtime';

export const GET = async ({ url, locals, cookies, platform, setHeaders }: any) => {
  const cursorTime = url.searchParams.get('cursorTime') || null;
  const cursorId = url.searchParams.get('cursorId') || null;
  const rawKind = url.searchParams.get('kind');
  const kind = rawKind && rawKind.toUpperCase() !== 'ALL' ? rawKind.toUpperCase() : null;
  const limit = Math.min(48, Math.max(1, parseInt(url.searchParams.get('limit') || '15', 10)));
  const mode = parseOptionalHomeMode(url.searchParams.get('mode'));
  const cacheMode: ReleaseCacheMode = mode === 'ADULT' ? 'ADULT' : 'NORMAL';

  if (mode === 'ADULT') {
    const ageStatus = await resolveServerAgeStatus(locals, cookies, platform?.env);
    if (!isAdultAccessAuthorized(ageStatus)) {
      if (setHeaders) {
        setHeaders({
          'cache-control': 'private, no-store, no-cache, must-revalidate',
          vary: 'Cookie, Authorization'
        });
      }
      return json(
        { error: 'Conteúdo restrito a maiores de 18 anos', releases: [], hasMore: false },
        {
          status: 403,
          headers: {
            'cache-control': 'private, no-store, no-cache, must-revalidate',
            vary: 'Cookie, Authorization'
          }
        }
      );
    }
  }

  const isProbe = limit === 1 && !cursorTime && !cursorId && !kind && !mode;
  const probeTtlMs = 300_000;
  const cacheKey = mode
    ? JSON.stringify([limit, cursorTime, cursorId, kind, mode])
    : JSON.stringify([limit, cursorTime, cursorId, kind]);
  const chaptersData = (await getOrLoadCachedReleases(
    cacheKey,
    cacheMode,
    () =>
      mode
        ? fetchRecentReleaseTimelineFromPostgres(limit, cursorTime, cursorId, platform?.env, kind, mode)
        : fetchRecentReleaseTimelineFromPostgres(limit, cursorTime, cursorId, platform?.env, kind),
    isProbe ? probeTtlMs : RELEASES_API_CACHE_TTL_MS
  )) as any[];

  const releasesMap = new Map();
  for (const row of chaptersData) {
    const workId = (row as any).work_id as string;
    if (!workId) continue;
    if (!releasesMap.has(workId)) {
      releasesMap.set(workId, {
        workId,
        workSlug: (row as any).work_slug || '',
        workTitle: (row as any).work_title || '',
        coverId: (row as any).work_cover_id || null,
        kind: (row as any).work_kind || 'UNKNOWN',
        contentRating: (row as any).work_content_rating || null,
        ageRating: (row as any).work_age_rating ?? null,
        isAdult: Boolean((row as any).work_is_adult),
        latestPublishedAt: (row as any).latest_published_at || '',
        chapters: []
      });
    }
    const group = releasesMap.get(workId);
    group.chapters.push({
      id: (row as any).chapter_id,
      number: (row as any).chapter_number,
      display_number: (row as any).chapter_display_number,
      canonical_chapter_key: (row as any).canonical_chapter_key,
      chapter_order_key: (row as any).chapter_order_key,
      chapter_kind: (row as any).chapter_kind,
      edition: (row as any).chapter_edition,
      language: (row as any).chapter_language,
      title: (row as any).chapter_title,
      publishedAt: (row as any).chapter_published_at || ''
    });
  }

  const releases = Array.from(releasesMap.values());
  if (releases.length > 0 && !cursorTime) {
    noteObservedReleaseTimestamp(cacheMode, releases[0].latestPublishedAt);
  }
  const rtState = getReleaseRealtimeState(cacheMode);

  if (setHeaders) {
    setHeaders(
      mode === 'ADULT'
        ? {
            'cache-control': 'private, no-cache, no-store, must-revalidate',
            vary: 'Cookie, Authorization'
          }
        : isProbe
          ? {
              'cache-control': 'public, max-age=300, s-maxage=300, stale-while-revalidate=600'
            }
          : {
              'cache-control': 'private, no-cache, max-age=0, must-revalidate',
              vary: 'Cookie, Authorization, Accept'
            }
    );
  }

  return json({
    releases,
    hasMore: chaptersData.length === limit,
    nextCursorTime: chaptersData.length > 0 ? chaptersData[chaptersData.length - 1].chapter_published_at : null,
    nextCursorId: chaptersData.length > 0 ? chaptersData[chaptersData.length - 1].chapter_id : null,
    latestPublishedAt: releases[0]?.latestPublishedAt || rtState.latestPublishedAt,
    seq: rtState.seq
  });
};
