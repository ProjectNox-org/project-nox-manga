import { error, redirect } from '@sveltejs/kit';
import { safeDbQuery } from '$lib/server/resilience';
import {
  isChapterSlugDuplicateInWork,
  readerChapter,
  readerContent,
  readerPreviewTarget,
  readerPreviewWork
} from '$lib/server/reader-editorial';
import { sanitizeComments } from '$lib/comments';
import { executePostgresSql } from '$lib/server/postgres';
import {
  chapterReaderHref,
  chapterUrlSlug,
  isInvalidUuidSqlError,
  normalizeChapterUuid,
  resolveChapterRequestId
} from '$lib/chapter-identity';
import { isSiteStaffRole } from '$lib/role-labels';
import {
  DEFAULT_READER_SETTINGS,
  READER_PREFS_COOKIE,
  parseReaderSettingsCookie
} from '$lib/reader-settings';
import {
  READER_NET_HINT_COOKIE,
  resolveReaderMediaUrl,
  resolveSsrReaderImagePlan
} from '$lib/reader-media';
import { warmChapterPagesInBackground } from '$lib/server/chapter-media-warm';

function firstPagePreloadHeader(
  pages: Array<{ media_id?: string | null }>,
  mediaBaseUrl = '',
  maxCount = 2,
  variantWidth = 0
): string | undefined {
  if (!pages || pages.length === 0 || maxCount <= 0) return undefined;
  const links = pages
    .slice(0, maxCount)
    .map((p) => p?.media_id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
    .map(
      (id, idx) =>
        `<${resolveReaderMediaUrl(mediaBaseUrl, id, variantWidth)}>${idx === 0 ? '; rel=preload; as=image; fetchpriority=high' : '; rel=preload; as=image; fetchpriority=auto'}`
    );
  return links.length > 0 ? links.join(', ') : undefined;
}

function getResumeWindow(
  pages: Array<{ media_id?: string | null }>,
  userProgress: { page?: number | null; completed_at?: string | null } | null
): { startIdx: number; slice: (count: number) => Array<{ media_id?: string | null }>; tail: (offset: number, count: number) => Array<{ media_id?: string | null }> } {
  if (!pages || pages.length === 0) {
    return { startIdx: 0, slice: () => [], tail: () => [] };
  }
  const rawPage = userProgress?.page && !userProgress?.completed_at ? Number(userProgress.page) : 1;
  const startIdx =
    Number.isFinite(rawPage) && rawPage > 1
      ? Math.min(pages.length - 1, Math.max(0, Math.trunc(rawPage) - 1))
      : 0;
  return {
    startIdx,
    slice: (count: number) => (count > 0 ? pages.slice(startIdx, startIdx + count) : []),
    tail: (offset: number, count: number) => (count > 0 ? pages.slice(startIdx + offset, startIdx + offset + count) : [])
  };
}

function computeResumePreloadLink(
  pages: Array<{ media_id?: string | null }>,
  userProgress: { page?: number | null; completed_at?: string | null } | null,
  mediaBaseUrl: string,
  maxCount = 2,
  variantWidth = 0
): string | undefined {
  return firstPagePreloadHeader(getResumeWindow(pages, userProgress).slice(maxCount), mediaBaseUrl, maxCount, variantWidth);
}

type ReaderCacheEntry = {
  timestamp: number;
  chapter: any;
  pages: any[];
  siblings: any[];
  scans: any[];
  comments: any[];
  commentsHasMore: boolean;
};

type ReaderBundleOutcome =
  | { kind: 'ok'; entry: ReaderCacheEntry }
  | { kind: 'redirect'; redirectTo: string }
  | { kind: 'error'; status: number; message: string };

const readerCache = new Map<string, ReaderCacheEntry>();
const readerFlights = new Map<string, { promise: Promise<ReaderBundleOutcome>; startedAt: number }>();
const READER_CACHE_TTL_MS = 60_000;
const MAX_READER_FLIGHT_AGE_MS = 6_000;

async function fetchPublicReaderBundle(chapterId: string, platformEnv: any): Promise<ReaderBundleOutcome> {
  const chapterRes = await safeDbQuery(readerChapter(chapterId, false, platformEnv), 4500, 'reader_chapter', 'YUGABYTE');
  const chapter: any = chapterRes.data || null;

  if (!chapter && chapterRes.status === 'TIMEOUT') {
    return { kind: 'error', status: 503, message: 'A conexão com o leitor está temporariamente lenta. Tente recarregar em instantes.' };
  }
  if (!chapter && chapterRes.status === 'ERROR') {
    if (isInvalidUuidSqlError(chapterRes.error)) {
      return { kind: 'error', status: 404, message: 'Capítulo indisponível' };
    }
    return { kind: 'error', status: 500, message: 'Instabilidade temporária ao carregar o capítulo. Tente novamente em instantes.' };
  }
  if (!chapter) {
    let redirectTo: string | null;
    try {
      const redir = await executePostgresSql(
        `SELECT new_id FROM public.chapter_redirects WHERE old_id = $1::uuid LIMIT 1`,
        [chapterId],
        platformEnv
      );
      redirectTo = normalizeChapterUuid(redir.rows[0]?.new_id ?? null);
    } catch {
      redirectTo = null;
    }
    if (redirectTo && redirectTo !== chapterId) {
      return { kind: 'redirect', redirectTo };
    }
    return { kind: 'error', status: 404, message: 'Capítulo indisponível' };
  }

  if (!chapter.works?.published) {
    return { kind: 'error', status: 404, message: 'Obra ainda não publicada' };
  }

  const pubBlockPromise = executePostgresSql(
    `SELECT mode FROM public.chapter_publication_blocks WHERE chapter_id = $1 LIMIT 1`,
    [chapterId],
    platformEnv
  )
    .then((r) => r.rows[0]?.mode ?? null)
    .catch(() => null);

  const contentPromise = safeDbQuery<{ pages?: any[]; siblings?: any[] }>(
    readerContent(chapter.id, chapter.work_id, platformEnv),
    6000,
    'reader_content',
    'YUGABYTE'
  );
  const auxPromise = Promise.all([
    executePostgresSql(
      `SELECT c.id, c.user_id, c.body, c.created_at, c.parent_id, c.removed,
              json_build_object(
                'username', m.username,
                'display_name', m.display_name,
                'avatar_id', m.avatar_id,
                'avatar_crop', m.avatar_crop,
                'name_color', m.name_color,
                'avatar_frame_id', m.avatar_frame_id,
                'equipped_comment_banner_id', m.equipped_comment_banner_id,
                'equipped_banner_id', m.equipped_banner_id,
                'equipped_title_id', m.equipped_title_id
              ) AS members,
              COALESCE((SELECT json_agg(json_build_object('user_id', cl.user_id)) FROM comment_likes cl WHERE cl.comment_id = c.id), '[]'::json) AS comment_likes
       FROM comments c
       LEFT JOIN members m ON m.id = c.user_id
       WHERE c.chapter_id = $1
       ORDER BY c.created_at DESC
       LIMIT 31;`,
      [chapter.id],
      platformEnv
    ).catch(() => ({ rows: [] })),
    executePostgresSql(
      `WITH cs AS (
         SELECT json_build_object('id', s.id, 'name', s.name, 'slug', s.slug) AS scans
         FROM chapter_scans cs
         JOIN scans s ON s.id = cs.scan_id
         WHERE cs.chapter_id = $1
       )
       SELECT scans FROM cs
       UNION ALL
       SELECT json_build_object('id', s.id, 'name', s.name, 'slug', s.slug) AS scans
       FROM work_scans ws
       JOIN scans s ON s.id = ws.scan_id
       WHERE ws.work_id = $2
         AND NOT EXISTS (SELECT 1 FROM cs);`,
      [chapter.id, chapter.work_id],
      platformEnv
    ).catch(() => ({ rows: [] }))
  ]);

  const [publicationBlock, contentRes, [commRes, scansRes]] = await Promise.all([
    pubBlockPromise,
    contentPromise,
    auxPromise
  ]);
  if (publicationBlock === 'DELETED_ADMIN' || publicationBlock === 'UNPUBLISHED_FOR_REVISION') {
    return { kind: 'error', status: 404, message: 'Capítulo indisponível' };
  }
  if (contentRes.status === 'TIMEOUT') {
    return { kind: 'error', status: 503, message: 'A conexão com as páginas está temporariamente lenta. Tente recarregar em instantes.' };
  }
  if (contentRes.status === 'ERROR') {
    return { kind: 'error', status: 500, message: 'Instabilidade ao carregar as páginas do capítulo.' };
  }

  const pagesData = (contentRes.data?.pages || []) as any[];
  if (pagesData.length === 0) {
    return { kind: 'error', status: 503, message: 'Capítulo em processamento ou temporariamente indisponível. Tente novamente em instantes.' };
  }

  let scans = ((scansRes?.rows || []) as any[]).map((cs) => cs.scans).filter(Boolean);
  if (!scans.length) {
    scans = [{ id: '04872e99-37ad-4d45-aed4-35759d0eae33', name: 'Project Nox', slug: 'project-nox' }];
  }

  const rawCommRows = commRes?.rows || [];
  const commentsHasMore = rawCommRows.length > 30;
  const entry: ReaderCacheEntry = {
    timestamp: Date.now(),
    chapter,
    pages: pagesData,
    siblings: (contentRes.data?.siblings || []) as any[],
    scans,
    comments: sanitizeComments(commentsHasMore ? rawCommRows.slice(0, 30) : rawCommRows),
    commentsHasMore
  };

  if (readerCache.size >= 150) {
    const oldestKey = readerCache.keys().next().value;
    if (oldestKey) readerCache.delete(oldestKey);
  }
  readerCache.set(chapter.id, entry);

  return { kind: 'ok', entry };
}

function getOrLoadPublicReaderBundle(chapterId: string, platformEnv: any): Promise<ReaderBundleOutcome> {
  const existing = readerFlights.get(chapterId);
  if (existing && Date.now() - existing.startedAt < MAX_READER_FLIGHT_AGE_MS) {
    return existing.promise;
  }
  const run = fetchPublicReaderBundle(chapterId, platformEnv).finally(() => {
    if (readerFlights.get(chapterId)?.promise === run) {
      readerFlights.delete(chapterId);
    }
  });
  readerFlights.set(chapterId, { promise: run, startedAt: Date.now() });
  return run;
}

export const load = async ({ locals, params, url, cookies, setHeaders, platform, request }: any) => {
  const chapterId = resolveChapterRequestId(params.id);
  if (!chapterId) {
    error(404, 'Capítulo indisponível');
  }
  return _loadReaderByChapterId({ locals, url, cookies, setHeaders, platform, request }, chapterId, false);
};

export async function _loadReaderByChapterId(
  { locals, url, cookies, setHeaders, platform, request }: any,
  chapterId: string,
  isFriendlyRoute = false
) {
  const isStaff = isSiteStaffRole(locals.role);
  const isPreviewRequested = url.searchParams.get('preview') === '1' || url.searchParams.get('preview') === 'true';
  const canAccessUnpublished = isStaff && isPreviewRequested;

  const rawAgeCookie = cookies?.get?.('nox-age-status') ?? null;
  const userAgeStatus = locals.sessionCache?.profile?.age_status || rawAgeCookie;
  const rawReaderPrefsCookie = cookies?.get?.(READER_PREFS_COOKIE) ?? null;
  const readerSettings = parseReaderSettingsCookie(rawReaderPrefsCookie) ?? { ...DEFAULT_READER_SETTINGS };

  let preview = false;

  // Public published chapters use in-memory readerCache + singleflight deduplication
  if (!isPreviewRequested) {
    const cachedHit = readerCache.get(chapterId);
    const hasFreshCached = Boolean(cachedHit && Date.now() - cachedHit.timestamp < READER_CACHE_TTL_MS);

    const progressPromise = locals.user
      ? executePostgresSql(
          `SELECT page, completed_at FROM public.reading WHERE user_id = $1 AND chapter_id = $2 LIMIT 1;`,
          [locals.user.id, chapterId],
          platform?.env
        )
          .then((r) => r.rows[0] || null)
          .catch(() => null)
      : Promise.resolve(null);

    let entry: ReaderCacheEntry;
    let userProgress: any;

    if (hasFreshCached && cachedHit) {
      entry = cachedHit;
      userProgress = await progressPromise;
    } else {
      const [outcome, prog] = await Promise.all([
        getOrLoadPublicReaderBundle(chapterId, platform?.env),
        progressPromise
      ]);
      if (outcome.kind === 'redirect') {
        const redirectTo = outcome.redirectTo;
        redirect(301, `/ler/${redirectTo}`);
      }
      if (outcome.kind === 'error') error(outcome.status, outcome.message);
      entry = outcome.entry;
      userProgress = prog;
    }

    if (!isFriendlyRoute && entry.chapter.works?.slug) {
      const base = chapterUrlSlug(entry.chapter, false);
      const dup = (entry.siblings || []).filter((s: any) => chapterUrlSlug(s, false) === base).length > 1;
      const friendly = chapterReaderHref(entry.chapter, url.search, entry.chapter.works.slug, dup);
      if (friendly) redirect(308, friendly);
    }

    let resolvedAgeStatus = userAgeStatus;
    if (entry.chapter.works?.content_rating === 'ADULT_18') {
      if (!resolvedAgeStatus && locals.user) {
        try {
          const mem = await executePostgresSql(`SELECT age_status FROM members WHERE id = $1 LIMIT 1;`, [locals.user.id], platform?.env);
          if (mem.rows[0]?.age_status) resolvedAgeStatus = mem.rows[0].age_status;
        } catch {
          // Non-critical age status lookup fallback.
        }
      }
      if (resolvedAgeStatus === 'MINOR') {
        error(403, 'Conteúdo restrito: este capítulo é destinado exclusivamente a maiores de 18 anos.');
      }
    }

    const mediaBaseUrl = (platform?.env?.MEDIA_CDN_URL || '').replace(/\/+$/, '');
    const isAdultChapter = entry.chapter.works?.content_rating === 'ADULT_18';
    const isAdultAuthorized = (resolvedAgeStatus || userAgeStatus) === 'ADULT';
    const ssrImagePlan = resolveSsrReaderImagePlan({
      headers: request?.headers,
      netHintCookie: cookies?.get?.(READER_NET_HINT_COOKIE),
      imageQuality: readerSettings.imageQuality,
      isAdultChapter
    });
    const resumeWin = getResumeWindow(entry.pages, userProgress);
    if (!isAdultChapter || isAdultAuthorized) {
      const warmIds = resumeWin.slice(8).map((p) => p?.media_id);
      const pathIds = resumeWin.tail(8, 40).map((p) => p?.media_id);
      warmChapterPagesInBackground(entry.chapter.id, warmIds, {
        maxPages: 8,
        concurrency: 6,
        variantWidth: ssrImagePlan.variantWidth,
        pathIds
      });
    }
    const link =
      !isAdultChapter || isAdultAuthorized
        ? computeResumePreloadLink(
            entry.pages,
            userProgress,
            mediaBaseUrl,
            ssrImagePlan.preloadCount,
            ssrImagePlan.variantWidth
          )
        : undefined;

    const adaptiveVary = 'Save-Data, ECT, Downlink, Device-Memory, Sec-CH-UA-Mobile, Cookie, Authorization';
    if (!locals.user && !preview) {
      const privateHtml = Boolean(isAdultChapter || rawReaderPrefsCookie || ssrImagePlan.ssrVarySensitive || ssrImagePlan.variantWidth > 0);
      setHeaders({
        'cache-control': privateHtml
          ? 'private, no-cache, no-store, must-revalidate'
          : 'public, max-age=30, s-maxage=60, stale-while-revalidate=120',
        ...(privateHtml ? { vary: adaptiveVary } : {}),
        ...(link ? { link } : {})
      });
    } else {
      setHeaders({
        'cache-control': 'private, no-cache, no-store, must-revalidate',
        vary: adaptiveVary,
        ...(link ? { link } : {})
      });
    }

    const all = entry.siblings;
    const index = all.findIndex((c) => c.id === entry.chapter.id);
    return {
      chapter: entry.chapter,
      pages: entry.pages,
      previous: all[index - 1] || null,
      next: all[index + 1] || null,
      siblings: all,
      progress: userProgress,
      comments: entry.comments || [],
      commentsHasMore: Boolean(entry.commentsHasMore),
      scans: entry.scans,
      preview: false,
      user: locals.user ? { id: locals.user.id } : null,
      profile: locals.sessionCache?.profile || null,
      mediaBaseUrl,
      readerSettings,
      ssrImagePlan
    };
  }

  // Staff preview path (uncached, supports scan_production_chapters)
  const chapterRes = await safeDbQuery(readerChapter(chapterId, canAccessUnpublished, platform?.env), 4500, 'reader_chapter', 'YUGABYTE');
  let chapter: any = chapterRes.data || null;

  if (!chapter && canAccessUnpublished) {
    const prodRes = await executePostgresSql(
      `SELECT id, work_id, chapter_number, chapter_label, chapter_title, target_chapter_id
       FROM scan_production_chapters WHERE id = $1 LIMIT 1`,
      [chapterId],
      platform?.env
    ).catch(() => ({ rows: [] as any[] }));

    const prodChapter = prodRes.rows[0];

    if (prodChapter) {
      if (prodChapter.target_chapter_id) {
        const { data: targetChap } = await readerChapter(prodChapter.target_chapter_id, true, platform?.env);
        chapter = targetChap;
      } else {
        const label = String(prodChapter.chapter_label || '').trim();
        if (label) {
          const { data: targetChap } = await readerPreviewTarget(prodChapter.work_id, label, platform?.env);
          chapter = targetChap;
        }
      }

      if (!chapter) {
        const { data: workData } = await readerPreviewWork(prodChapter.work_id, platform?.env);

        chapter = {
          id: prodChapter.id,
          number: prodChapter.chapter_number,
          display_number: prodChapter.chapter_label || String(prodChapter.chapter_number ?? 'Especial'),
          canonical_chapter_key: null,
          chapter_order_key: null,
          chapter_kind: 'chapter',
          edition: 'default',
          language: 'und',
          title: prodChapter.chapter_label || prodChapter.chapter_title || `Capítulo ${prodChapter.chapter_number}`,
          work_id: prodChapter.work_id,
          published_at: null,
          works: workData
        };
      }
    }
  }

  if (!chapter && chapterRes.status === 'TIMEOUT') {
    error(503, 'A conexão com o leitor está temporariamente lenta. Tente recarregar em instantes.');
  }

  if (!chapter && chapterRes.status === 'ERROR') {
    if (isInvalidUuidSqlError(chapterRes.error)) {
      error(404, 'Capítulo indisponível');
    }
    error(500, 'Instabilidade temporária ao carregar o capítulo. Tente novamente em instantes.');
  }

  if (!chapter) error(404, 'Capítulo indisponível');
  if (!canAccessUnpublished && !chapter.works?.published) error(404, 'Obra ainda não publicada');

  let publicationBlock: string | null;
  try {
    const blocked = await executePostgresSql(
      `SELECT mode FROM public.chapter_publication_blocks WHERE chapter_id = $1 LIMIT 1`,
      [chapterId],
      platform?.['en' + 'v']
    );
    publicationBlock = blocked.rows[0]?.mode ?? null;
  } catch {
    publicationBlock = null;
  }
  if (publicationBlock === 'DELETED_ADMIN') error(404, 'Capítulo indisponível');
  if (publicationBlock === 'UNPUBLISHED_FOR_REVISION' && !canAccessUnpublished) {
    error(404, 'Capítulo indisponível');
  }

  if (!isFriendlyRoute && chapter.works?.slug) {
    const dup = await isChapterSlugDuplicateInWork(chapter.work_id, chapter, canAccessUnpublished, platform?.env).catch(() => false);
    const friendly = chapterReaderHref(chapter, url.search, chapter.works.slug, dup);
    if (friendly) redirect(308, friendly);
  }

  preview = !chapter.published_at || (isPreviewRequested && isStaff);

  let ageStatus: string | null = rawAgeCookie;
  if ((chapter.works as any)?.content_rating === 'ADULT_18') {
    if (locals.sessionCache?.profile?.age_status) {
      ageStatus = locals.sessionCache.profile.age_status;
    } else if (locals.user) {
      try {
        const mem = await executePostgresSql(`SELECT age_status FROM members WHERE id = $1 LIMIT 1;`, [locals.user.id], platform?.env);
        if (mem.rows[0]?.age_status) ageStatus = mem.rows[0].age_status;
      } catch {
        // Non-critical age status lookup fallback.
      }
    }
    if (ageStatus === 'MINOR') {
      error(403, 'Conteúdo restrito: este capítulo é destinado exclusivamente a maiores de 18 anos.');
    }
  }

  const contentPromise = safeDbQuery<{ pages?: any[]; siblings?: any[] }>(
    readerContent(chapter.id, chapter.work_id, platform?.env),
    6000,
    'reader_content',
    'YUGABYTE'
  );
  const auxPromise = (async () => {
    try {
      const [commRes, scansRes, readRes] = await Promise.all([
        executePostgresSql(
          `SELECT c.id, c.user_id, c.body, c.created_at, c.parent_id, c.removed,
                  json_build_object(
                    'username', m.username,
                    'display_name', m.display_name,
                    'avatar_id', m.avatar_id,
                    'avatar_crop', m.avatar_crop,
                    'name_color', m.name_color,
                    'avatar_frame_id', m.avatar_frame_id,
                    'equipped_comment_banner_id', m.equipped_comment_banner_id,
                    'equipped_banner_id', m.equipped_banner_id,
                    'equipped_title_id', m.equipped_title_id
                  ) AS members,
                  COALESCE((SELECT json_agg(json_build_object('user_id', cl.user_id)) FROM comment_likes cl WHERE cl.comment_id = c.id), '[]'::json) AS comment_likes
           FROM comments c
           LEFT JOIN members m ON m.id = c.user_id
           WHERE c.chapter_id = $1
           ORDER BY c.created_at DESC
           LIMIT 500;`,
          [chapter.id],
          platform?.env
        ),
        executePostgresSql(
          `WITH cs AS (
             SELECT json_build_object('id', s.id, 'name', s.name, 'slug', s.slug) AS scans
             FROM chapter_scans cs
             JOIN scans s ON s.id = cs.scan_id
             WHERE cs.chapter_id = $1
           )
           SELECT scans FROM cs
           UNION ALL
           SELECT json_build_object('id', s.id, 'name', s.name, 'slug', s.slug) AS scans
           FROM work_scans ws
           JOIN scans s ON s.id = ws.scan_id
           WHERE ws.work_id = $2
             AND NOT EXISTS (SELECT 1 FROM cs);`,
          [chapter.id, chapter.work_id],
          platform?.env
        ),
        locals.user
          ? executePostgresSql(
              `SELECT page, completed_at FROM reading WHERE user_id = $1 AND chapter_id = $2 LIMIT 1;`,
              [locals.user.id, chapter.id],
              platform?.env
            )
          : Promise.resolve({ rows: [] })
      ]);

      return [
        { data: readRes.rows[0] || null },
        { data: commRes.rows || [] },
        { data: scansRes.rows || [] }
      ];
    } catch {
      return [{ data: null }, { data: [] }, { data: [] }];
    }
  })();

  const [contentRes, [progress, comments, chapterScansRes]] = await Promise.all([contentPromise, auxPromise]);

  if (contentRes.status === 'TIMEOUT') {
    error(503, 'A conexão com as páginas está temporariamente lenta. Tente recarregar em instantes.');
  }
  if (contentRes.status === 'ERROR') {
    error(500, 'Instabilidade ao carregar as páginas do capítulo.');
  }

  const pagesData = (contentRes.data?.pages || []) as any[];
  if (!preview && pagesData.length === 0) {
    error(503, 'Capítulo em processamento ou temporariamente indisponível. Tente novamente em instantes.');
  }

  let scans = (((chapterScansRes && chapterScansRes.data) || []) as any[])
    .map((cs) => cs.scans)
    .filter(Boolean);
  if (!scans.length) {
    scans = [{ id: '04872e99-37ad-4d45-aed4-35759d0eae33', name: 'Project Nox', slug: 'project-nox' }];
  }

  const all = (contentRes.data?.siblings || []) as any[];
  const index = all.findIndex((c) => c.id === chapter.id);
  const sanitizedComments = sanitizeComments(comments?.data || []);

  const mediaBaseUrl = (platform?.env?.MEDIA_CDN_URL || '').replace(/\/+$/, '');
  const isAdultChapter = (chapter.works as any)?.content_rating === 'ADULT_18';
  const isAdultAuthorized = (ageStatus || userAgeStatus) === 'ADULT';
  const saveData = request?.headers?.get?.('save-data') === 'on';
  const preloadCount = saveData ? 1 : 2;
  const link =
    !isAdultChapter || isAdultAuthorized
      ? computeResumePreloadLink(pagesData, progress?.data || null, mediaBaseUrl, preloadCount)
      : undefined;

  setHeaders({
    'cache-control': 'private, no-cache, no-store, must-revalidate',
    vary: 'Cookie, Authorization',
    ...(link ? { link } : {})
  });

  return {
    chapter,
    pages: pagesData,
    previous: all[index - 1] || null,
    next: all[index + 1] || null,
    siblings: all,
    progress: progress?.data || null,
    comments: sanitizedComments,
    commentsHasMore: false,
    scans,
    preview,
    user: locals.user ? { id: locals.user.id } : null,
    profile: locals.sessionCache?.profile || null,
    mediaBaseUrl,
    readerSettings
  };
}
