import { isAdultWork, type HomeMode } from '$lib/adult-classification';
import { workModeSql } from '$lib/server/adult-classification';
import {
  fetchHomeBundleFromPostgres,
  fetchHomeWorksFromPostgres,
  fetchMostReadFromPostgres,
  fetchRecentReleasesFromPostgres,
  executePostgresSql,
  resolveWorksHasAdultTagFlag,
  unwrapBasePostgresEnv
} from '$lib/server/postgres';
import { chapterDisplayNumber, chapterReaderHref, compareChapterIdentity } from '$lib/chapter-identity';
import { enrichReadingRowsWithCatalog } from '$lib/server/reading-history';
import { getTrendingWorks } from '$lib/server/trending';
import {
  readHomePublicCache,
  writeHomePublicCache,
  runHomeSingleflight,
  HOME_CACHE_TTL_MS,
  HOME_CACHE_SWR_MS,
  MAX_LKG_FALLBACK_AGE_MS,
  type HomeCachePayload
} from '$lib/server/home-cache';
import { noteObservedReleaseTimestamp } from '$lib/server/releases-realtime';
import { getHeroDiscovery, withFreshViews } from '$lib/server/hero-discovery';

export interface ContinueReadingItem {
  workId: string;
  workTitle: string;
  workSlug: string;
  coverId: string | null;
  contentRating?: string | null;
  ageRating?: number | string | null;
  isAdult?: boolean;
  chapterId: string;
  chapterNumber: number | string;
  destinationUrl: string;
  progressText: string;
  actionLabel: string;
  updatedAt: string;
}

function matchesMode(item: Record<string, any> | null | undefined, mode: HomeMode): boolean {
  if (!item) return false;
  return mode === 'ADULT' ? isAdultWork(item) : !isAdultWork(item);
}

function isTestRuntime(): boolean {
  return typeof process !== 'undefined' && (process.env?.VITEST === 'true' || process.env?.NODE_ENV === 'test');
}

async function fetchUserReadingFromYugabyte(
  userId: string,
  mode: HomeMode,
  platformEnv?: any
): Promise<{ data: any[] }> {
  try {
    const useFlag = await resolveWorksHasAdultTagFlag(platformEnv);
    const modeIsAdultLiteral = mode === 'ADULT' ? 'true' : 'false';
    const res = await executePostgresSql(
      `SELECT r.chapter_id, c.work_id, r.page, r.max_page, r.completed_at, r.updated_at,
              c.id AS chapter_catalog_id, c.number AS chapter_number, c.display_number AS chapter_display_number,
              c.canonical_chapter_key, c.chapter_order_key, c.title AS chapter_title,
              c.work_id AS chapter_work_id, c.published_at AS chapter_published_at,
              w.id AS work_catalog_id, w.slug AS work_slug, w.title AS work_title, w.cover_id AS work_cover_id,
              w.kind AS work_kind, w.status AS work_status, w.published AS work_published,
              w.content_rating AS work_content_rating, w.age_rating AS work_age_rating,
              ${modeIsAdultLiteral} AS work_is_adult
       FROM reading r
       JOIN chapters c ON c.id = r.chapter_id
       JOIN works w ON w.id = c.work_id
        AND (w.published = true OR w.published IS NULL)
        AND ${workModeSql(mode, 'w', useFlag)}
       WHERE r.user_id = $1
       ORDER BY r.updated_at DESC
       LIMIT 40;`,
      [userId],
      platformEnv
    );
    return { data: res.rows || [] };
  } catch {
    return { data: [] };
  }
}

function buildWarmContinueReading(enrichedReadingRows: any[], mode: HomeMode): ContinueReadingItem[] {
  if (!enrichedReadingRows.length) return [];

  const grouped = new Map<string, typeof enrichedReadingRows>();
  for (const row of enrichedReadingRows) {
    const work = (row as any).chapters?.works;
    const wid = (row as any).chapters?.work_id;
    if (!wid || !work || !matchesMode(work, mode)) continue;
    if (!grouped.has(wid)) grouped.set(wid, []);
    grouped.get(wid)!.push(row);
  }

  const items: ContinueReadingItem[] = [];
  for (const [wid, rows] of grouped.entries()) {
    const sorted = [...rows].sort((a: any, b: any) =>
      compareChapterIdentity(b.chapters || {}, a.chapters || {})
    );
    const mostRecent = [...rows].sort(
      (a: any, b: any) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime()
    )[0];
    const highestRead = sorted[0];
    const currentCh = highestRead.chapters as any;
    const work = currentCh.works as any;
    if (!work) continue;
    items.push({
      workId: wid,
      workTitle: work.title,
      workSlug: work.slug,
      coverId: work.cover_id,
      contentRating: work.content_rating,
      ageRating: work.age_rating ?? null,
      isAdult: Boolean(work.is_adult),
      chapterId: currentCh.id,
      chapterNumber: chapterDisplayNumber(currentCh),
      destinationUrl: `/obra/${work.slug}`,
      progressText: `Em dia · Cap. ${chapterDisplayNumber(currentCh)}`,
      actionLabel: 'Ver obra ↗',
      updatedAt: new Date(mostRecent.updated_at).toISOString()
    });
  }
  items.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  return items.slice(0, 10);
}

type ReleaseGroup = {
  workId: string;
  workSlug: string;
  workTitle: string;
  coverId: string | null;
  kind: string;
  contentRating?: string | null;
  ageRating?: number | string | null;
  isAdult?: boolean;
  latestPublishedAt: string;
  chapters: Array<{
    id: string;
    number: number | string | null;
    display_number?: string | null;
    canonical_chapter_key?: string | null;
    chapter_order_key?: string | null;
    chapter_kind?: string | null;
    edition?: string | null;
    language?: string | null;
    title: string | null;
    publishedAt: string;
  }>;
};

type PublicHomeResult = {
  works: any[];
  featuredList: any[];
  recentReleases: ReleaseGroup[];
  mostReadWorks: any[];
  isDegraded: boolean;
};

function groupRecentReleasesRows(
  rawRows: any[] | null | undefined,
  mode: HomeMode
): { chaptersData: any[]; recentReleases: ReleaseGroup[] } {
  const chaptersData = (rawRows || []).filter((row: any) =>
    matchesMode(
      {
        content_rating: row.work_content_rating,
        age_rating: row.work_age_rating,
        is_adult: row.work_is_adult
      },
      mode
    )
  );

  const releasesMap = new Map<string, ReleaseGroup>();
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
    const group = releasesMap.get(workId)!;
    if ((row as any).chapter_id && group.chapters.length < 4) {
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
  }

  const recentReleases = Array.from(releasesMap.values())
    .filter((g) => g.chapters.length > 0)
    .slice(0, 18);

  return { chaptersData, recentReleases };
}

async function fetchPublicHomeResult(
  platformEnv: any,
  mode: HomeMode
): Promise<{ cachePayload: HomeCachePayload | null; result: PublicHomeResult }> {
  const [heroRaw, initialBundle, trendingWeek] = await Promise.all([
    getHeroDiscovery(platformEnv, { mode })
      .then((list) => withFreshViews(list, platformEnv))
      .catch(() => []),
    fetchHomeBundleFromPostgres(platformEnv, mode, { skipMostRead: true }),
    getTrendingWorks(platformEnv, 'week', { mode }).catch(() => [])
  ]);

  const featuredList = (heroRaw || []).filter((item: any) => matchesMode(item, mode));

  let bundle = initialBundle;
  if (!bundle || (!bundle.homeWorks?.length && !bundle.recentReleases?.length)) {
    const [homeWorks, recentReleases] = await Promise.all([
      fetchHomeWorksFromPostgres(platformEnv, mode),
      fetchRecentReleasesFromPostgres(18, 4, null, null, platformEnv, null, mode)
    ]);
    if (homeWorks?.length || recentReleases?.length) {
      bundle = { homeWorks, mostRead: [], recentReleases, isDegraded: false };
    }
  }

  let works = (bundle?.homeWorks || []).filter((item: any) => matchesMode(item, mode));
  const bundleDegraded = Boolean(bundle?.isDegraded);
  const { chaptersData, recentReleases } = groupRecentReleasesRows(bundle?.recentReleases, mode);

  if (works.length === 0 && chaptersData.length > 0) {
    const derivedWorks = new Map<string, any>();
    for (const row of chaptersData) {
      const wid = (row as any).work_id;
      if (wid && !derivedWorks.has(wid)) {
        derivedWorks.set(wid, {
          id: wid,
          slug: (row as any).work_slug,
          title: (row as any).work_title,
          cover_id: (row as any).work_cover_id,
          kind: (row as any).work_kind,
          content_rating: (row as any).work_content_rating,
          age_rating: (row as any).work_age_rating ?? null,
          is_adult: Boolean((row as any).work_is_adult),
          published: true
        });
      }
    }
    works = Array.from(derivedWorks.values());
  }

  const filteredTrending = (trendingWeek || []).filter((item: any) => matchesMode(item, mode));
  let mostReadWorks: any[];
  if (filteredTrending.length > 0) {
    mostReadWorks = filteredTrending;
  } else {
    const fallbackMostRead = await fetchMostReadFromPostgres(platformEnv, mode).catch(() => []);
    const filteredMostRead = (fallbackMostRead || []).filter((item: any) => matchesMode(item, mode));
    mostReadWorks = filteredMostRead.length > 0 ? filteredMostRead : works.slice(0, 24);
  }

  const isDegraded = bundleDegraded && works.length === 0 && recentReleases.length === 0;
  const cachePayload: HomeCachePayload | null =
    !isDegraded && (works.length > 0 || recentReleases.length > 0)
      ? {
          timestamp: Date.now(),
          works,
          recentReleases,
          mostReadWorks
        }
      : null;

  return {
    cachePayload,
    result: {
      works,
      featuredList,
      recentReleases,
      mostReadWorks,
      isDegraded
    }
  };
}

export async function loadHomePage(
  { locals, setHeaders, url, platform }: any,
  mode: HomeMode
) {
  const homePublicCache: HomeCachePayload | null = readHomePublicCache(mode);
  const forceFresh = url.searchParams.has('fresh') || url.searchParams.has('nocache');
  const isPrivateHome = mode === 'ADULT' || Boolean(locals.user);
  setHeaders(
    isPrivateHome
      ? {
          'cache-control': 'private, no-cache, no-store, must-revalidate',
          vary: 'Cookie, Authorization'
        }
      : {
          'cache-control': 'private, no-cache, max-age=0, must-revalidate'
        }
  );

  const now = Date.now();
  const cacheAgeMs = homePublicCache ? now - homePublicCache.timestamp : Number.POSITIVE_INFINITY;
  const hasFreshPublicCache = !forceFresh && Boolean(homePublicCache && cacheAgeMs < HOME_CACHE_TTL_MS);
  const hasSwrPublicCache =
    !forceFresh && !hasFreshPublicCache && Boolean(homePublicCache && cacheAgeMs < HOME_CACHE_SWR_MS);
  const heroEnv = platform?.['en' + 'v'];

  if ((hasFreshPublicCache || hasSwrPublicCache) && homePublicCache) {
    if (hasSwrPublicCache && !isTestRuntime()) {
      const bgEnv = unwrapBasePostgresEnv(heroEnv);
      void runHomeSingleflight(mode, async () => {
        const { cachePayload } = await fetchPublicHomeResult(bgEnv, mode);
        return cachePayload;
      }).catch(() => {});
    }

    const [cachedFeaturedRaw, liveReleaseRows, readingRes] = await Promise.all([
      (async () => await getHeroDiscovery(heroEnv, { mode }).catch(() => []))(),
      fetchRecentReleasesFromPostgres(18, 4, null, null, heroEnv, null, mode).catch(() => null),
      locals.user
        ? fetchUserReadingFromYugabyte(locals.user.id, mode, heroEnv)
        : Promise.resolve({ data: [] })
    ]);

    const cachedFeatured = (cachedFeaturedRaw || []).filter((item: any) => matchesMode(item, mode));
    const freshRecentReleases = Array.isArray(liveReleaseRows)
      ? groupRecentReleasesRows(liveReleaseRows, mode).recentReleases
      : homePublicCache.recentReleases.filter((item: any) => matchesMode(item, mode));
    if (Array.isArray(liveReleaseRows) && freshRecentReleases[0]?.latestPublishedAt) {
      noteObservedReleaseTimestamp(mode, freshRecentReleases[0].latestPublishedAt);
    }

    if (!locals.user) {
      return {
        mode,
        accessDenied: false,
        accessReason: null,
        works: homePublicCache.works.filter((item: any) => matchesMode(item, mode)),
        featuredList: cachedFeatured,
        recentReleases: freshRecentReleases,
        mostReadWorks: homePublicCache.mostReadWorks.filter((item: any) => matchesMode(item, mode)),
        recent: [],
        loadError: false,
        isStale: false
      };
    }

    const enrichedReadingRows =
      readingRes.data && readingRes.data.length > 0
        ? await enrichReadingRowsWithCatalog(readingRes.data as any[], null, heroEnv)
        : [];
    const continueReading = buildWarmContinueReading(enrichedReadingRows, mode);

    return {
      mode,
      accessDenied: false,
      accessReason: null,
      works: homePublicCache.works.filter((item: any) => matchesMode(item, mode)),
      featuredList: cachedFeatured,
      recentReleases: freshRecentReleases,
      mostReadWorks: homePublicCache.mostReadWorks.filter((item: any) => matchesMode(item, mode)),
      recent: continueReading,
      loadError: false,
      isStale: false
    };
  }

  // Cold cache or explicit refresh: run singleflight public fetch + personal reading in parallel
  const coldRef: { result: PublicHomeResult | null } = { result: null };
  const [cachedPayload, readingRes] = await Promise.all([
    runHomeSingleflight(mode, async () => {
      const built = await fetchPublicHomeResult(heroEnv, mode);
      coldRef.result = built.result;
      if (built.cachePayload) {
        writeHomePublicCache(built.cachePayload, mode);
      }
      return built.cachePayload;
    }),
    locals.user
      ? fetchUserReadingFromYugabyte(locals.user.id, mode, heroEnv)
      : Promise.resolve({ data: [] })
  ]);

  const coldResult = coldRef.result;
  let works = coldResult?.works ?? cachedPayload?.works ?? [];
  const featuredList = coldResult?.featuredList ?? [];
  let recentReleases = coldResult?.recentReleases ?? cachedPayload?.recentReleases ?? [];
  let mostReadWorks = coldResult?.mostReadWorks ?? cachedPayload?.mostReadWorks ?? [];
  const isDegraded = coldResult?.isDegraded ?? !cachedPayload;

  let continueReading: ContinueReadingItem[] = [];

  const enrichedColdReadingRows =
    readingRes.data && readingRes.data.length > 0
      ? await enrichReadingRowsWithCatalog(readingRes.data as any[], null, heroEnv)
      : [];

  if (enrichedColdReadingRows.length > 0) {
    const grouped = new Map<string, typeof enrichedColdReadingRows>();
    for (const row of enrichedColdReadingRows) {
      const work = (row.chapters as any)?.works;
      const wid = (row.chapters as any)?.work_id as string;
      if (!wid || !work || !matchesMode(work, mode)) continue;
      const list = grouped.get(wid) || [];
      list.push(row);
      grouped.set(wid, list);
    }

    const needsNextChapter: Array<{ wid: string; rows: typeof enrichedColdReadingRows; currentCh: any }> = [];

    for (const [wid, rows] of grouped.entries()) {
      const work = (rows[0].chapters as any).works;
      const incomplete = rows.find((r) => !r.completed_at);
      if (incomplete) {
        const ch = incomplete.chapters as any;
        const destinationUrl = chapterReaderHref(ch, '', work?.slug) || (work?.slug ? `/obra/${work.slug}` : '/catalogo');
        continueReading.push({
          workId: wid,
          workTitle: work.title,
          workSlug: work.slug,
          coverId: work.cover_id,
          contentRating: work.content_rating,
          ageRating: work.age_rating ?? null,
          isAdult: Boolean(work.is_adult),
          chapterId: ch.id,
          chapterNumber: chapterDisplayNumber(ch),
          destinationUrl,
          progressText: `Capítulo ${chapterDisplayNumber(ch)} · Pág. ${incomplete.page}`,
          actionLabel: 'Retomar leitura ↗',
          updatedAt: new Date(incomplete.updated_at).toISOString()
        });
      } else {
        needsNextChapter.push({ wid, rows, currentCh: rows[0].chapters as any });
      }
    }

    // Single batch query for next chapters instead of N separate round-trips
    if (needsNextChapter.length > 0) {
      const workIds = Array.from(new Set(needsNextChapter.map((n) => n.wid)));
      let allNext: any[] = [];
      try {
        const ybChapters = await executePostgresSql(
          `SELECT id, number, display_number, canonical_chapter_key, chapter_order_key, work_id
           FROM public.chapters
           WHERE work_id = ANY($1::uuid[])
             AND published_at IS NOT NULL
           ORDER BY chapter_order_key ASC NULLS LAST, number ASC;`,
          [workIds],
          heroEnv
        );
        allNext = ybChapters.rows || [];
      } catch (err) {
        console.warn('[HOME_BATCH_NEXT_CHAPTERS_SQL_ERROR]', mode, err);
      }

      for (const { wid, rows, currentCh } of needsNextChapter) {
        const ordered = allNext
          .filter((c: any) => c.work_id === wid)
          .sort((a: any, b: any) => compareChapterIdentity(a, b));
        const currentIndex = ordered.findIndex((c: any) => c.id === currentCh.id);
        const nextCh = currentIndex >= 0 ? ordered[currentIndex + 1] : null;
        const work = (rows[0].chapters as any).works;
        const mostRecent = rows[0];
        const nextHref = chapterReaderHref(nextCh, '', work?.slug);
        if (nextCh && nextHref) {
          continueReading.push({
            workId: wid,
            workTitle: work.title,
            workSlug: work.slug,
            coverId: work.cover_id,
            contentRating: work.content_rating,
            ageRating: work.age_rating ?? null,
            isAdult: Boolean(work.is_adult),
            chapterId: nextCh.id,
            chapterNumber: chapterDisplayNumber(nextCh),
            destinationUrl: nextHref,
            progressText: `Próximo: Capítulo ${chapterDisplayNumber(nextCh)}`,
            actionLabel: 'Ler próximo ↗',
            updatedAt: new Date(mostRecent.updated_at).toISOString()
          });
        } else {
          continueReading.push({
            workId: wid,
            workTitle: work.title,
            workSlug: work.slug,
            coverId: work.cover_id,
            contentRating: work.content_rating,
            ageRating: work.age_rating ?? null,
            isAdult: Boolean(work.is_adult),
            chapterId: currentCh.id,
            chapterNumber: chapterDisplayNumber(currentCh),
            destinationUrl: `/obra/${work.slug}`,
            progressText: `Em dia · Cap. ${chapterDisplayNumber(currentCh)}`,
            actionLabel: 'Ver obra ↗',
            updatedAt: new Date(mostRecent.updated_at).toISOString()
          });
        }
      }
    }

    continueReading.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
    continueReading = continueReading.slice(0, 10);
  }

  const isStale = false;
  if (
    !cachedPayload &&
    homePublicCache &&
    Date.now() - homePublicCache.timestamp < MAX_LKG_FALLBACK_AGE_MS &&
    (works.length === 0 || isDegraded)
  ) {
    works = homePublicCache.works.filter((item: any) => matchesMode(item, mode));
    if (recentReleases.length === 0) {
      recentReleases = homePublicCache.recentReleases.filter((item: any) => matchesMode(item, mode));
    }
    mostReadWorks = homePublicCache.mostReadWorks.filter((item: any) => matchesMode(item, mode));
  }

  const loadError = isDegraded && recentReleases.length === 0 && works.length === 0;
  if (recentReleases[0]?.latestPublishedAt) {
    noteObservedReleaseTimestamp(mode, recentReleases[0].latestPublishedAt);
  }

  return {
    mode,
    accessDenied: false,
    accessReason: null,
    works,
    featuredList,
    recentReleases,
    mostReadWorks,
    recent: continueReading,
    loadError,
    isStale
  };
}
