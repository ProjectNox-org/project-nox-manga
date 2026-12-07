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

function firstPagePreloadHeader(pages: Array<{ media_id?: string | null }>, mediaBaseUrl = ''): string | undefined {
  const prefix = mediaBaseUrl ? mediaBaseUrl.replace(/\/+$/, '') : '';
  const links = pages
    .slice(0, 2)
    .map((page) => page.media_id)
    .filter((mediaId): mediaId is string => Boolean(mediaId && /^[0-9a-f-]{36}$/i.test(mediaId)))
    .map((mediaId) => `<${prefix}/media/${mediaId}>; rel=preload; as=image; fetchpriority=high`);
  return links.length ? links.join(', ') : undefined;
}


type ReaderCacheEntry = {
  timestamp: number;
  chapter: any;
  pages: any[];
  siblings: any[];
  scans: any[];
  comments: any[];
};

const readerCache = new Map<string, ReaderCacheEntry>();
const READER_CACHE_TTL_MS = 60_000;

export const load = async ({ locals, params, url, cookies, setHeaders, platform }: any) => {
  const chapterId = resolveChapterRequestId(params.id);
  if (!chapterId) {
    error(404, 'Capítulo indisponível');
  }
  return _loadReaderByChapterId({ locals, url, cookies, setHeaders, platform }, chapterId, false);
};

export async function _loadReaderByChapterId(
  { locals, url, cookies, setHeaders, platform }: any,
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

  // Instant in-memory reader cache for published chapters (served to all readers, including staff, unless explicit preview requested)
  if (!isPreviewRequested && readerCache.has(chapterId)) {
    const cached = readerCache.get(chapterId)!;
    if (Date.now() - cached.timestamp < READER_CACHE_TTL_MS) {
      if (!isFriendlyRoute && cached.chapter.works?.slug) {
        const base = chapterUrlSlug(cached.chapter, false);
        const dup = (cached.siblings || []).filter((s: any) => chapterUrlSlug(s, false) === base).length > 1;
        const friendly = chapterReaderHref(cached.chapter, url.search, cached.chapter.works.slug, dup);
        if (friendly) redirect(308, friendly);
      }
      let resolvedAgeStatus = userAgeStatus;
      if (!resolvedAgeStatus && locals.user) {
        try {
          const mem = await executePostgresSql(`SELECT age_status FROM members WHERE id = $1 LIMIT 1;`, [locals.user.id], platform?.env);
          if (mem.rows[0]?.age_status) resolvedAgeStatus = mem.rows[0].age_status;
        } catch {
          // Non-critical age status lookup fallback.
        }
      }
      if (cached.chapter.works?.content_rating === 'ADULT_18' && resolvedAgeStatus === 'MINOR') {
        error(403, 'Conteúdo restrito: este capítulo é destinado exclusivamente a maiores de 18 anos.');
      }
      let userProgress = null;
      if (locals.user) {
        try {
          const pRes = await executePostgresSql(
            `SELECT page, completed_at FROM public.reading WHERE user_id = $1 AND chapter_id = $2 LIMIT 1;`,
            [locals.user.id, chapterId],
            platform?.env
          );
          userProgress = pRes.rows[0] || null;
        } catch {
          userProgress = null;
        }
      }
      const cachedComments = cached.comments || [];

      const mediaBaseUrl = (platform?.env?.MEDIA_CDN_URL || '').replace(/\/+$/, '');
      const isAdultCached = cached.chapter.works?.content_rating === 'ADULT_18';
      const isAdultAuthorized = (resolvedAgeStatus || userAgeStatus) === 'ADULT';
      const link = !isAdultCached || isAdultAuthorized ? firstPagePreloadHeader(cached.pages, mediaBaseUrl) : undefined;

      if (!locals.user) {
        setHeaders({
          'cache-control': isAdultCached || rawReaderPrefsCookie
            ? 'private, no-cache, no-store, must-revalidate'
            : 'public, max-age=30, s-maxage=60, stale-while-revalidate=120',
          ...(isAdultCached || rawReaderPrefsCookie ? { 'vary': 'Cookie, Authorization' } : {}),
          ...(link ? { link } : {})
        });
      } else {
        setHeaders({
          'cache-control': 'private, no-cache, no-store, must-revalidate',
          'vary': 'Cookie, Authorization',
          ...(link ? { link } : {})
        });
      }

      const all = cached.siblings;
      const index = all.findIndex((c) => c.id === chapterId);
      return {
        chapter: cached.chapter,
        pages: cached.pages,
        previous: all[index - 1] || null,
        next: all[index + 1] || null,
        siblings: all,
        progress: userProgress,
        comments: cachedComments,
        scans: cached.scans,
        preview: false,
        user: locals.user ? { id: locals.user.id } : null,
        profile: locals.sessionCache?.profile || null,
        mediaBaseUrl,
        readerSettings
      };
    }
  }

  const chapterRes = await safeDbQuery(readerChapter(chapterId, canAccessUnpublished, platform?.env), 4500, 'reader_chapter', 'YUGABYTE');
  let chapter: any = chapterRes.data || null;

  // If not found directly in chapters and staff is accessing, check scan_production_chapters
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

  if (!chapter) {
    // Capitulos legados consolidados continuam resolvendo por UUID antigo.
    let redirectTo: string | null;
    try {
      const redir = await executePostgresSql(
        `SELECT new_id FROM public.chapter_redirects WHERE old_id = $1::uuid LIMIT 1`,
        [chapterId],
        platform?.['en' + 'v']
      );
      redirectTo = normalizeChapterUuid(redir.rows[0]?.new_id ?? null);
    } catch {
      redirectTo = null;
    }
    if (redirectTo && redirectTo !== chapterId) redirect(301, `/ler/${redirectTo}`);
  }
  if (!chapter) error(404, 'Capítulo indisponível');
  if (!canAccessUnpublished && !chapter.works?.published) error(404, 'Obra ainda não publicada');

  // Capítulos excluídos/despublicados por administração não podem ser lidos pela URL pública.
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

  // Preview mode is active ONLY for unpublished chapters or when staff explicitly requests preview (?preview=1)
  const preview = !chapter.published_at || (isPreviewRequested && isStaff);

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
  // 1. Fetch core chapter pages with dedicated timeout and resilience
  const contentPromise = safeDbQuery(readerContent(chapter.id, chapter.work_id, platform?.env), 6000, 'reader_content', 'YUGABYTE');
  const pagesPromise = contentPromise.then(result => ({ ...result, data: result.data?.pages }));
  const siblingsPromise = contentPromise.then(result => ({ ...result, data: result.data?.siblings }));

  // 3. Auxiliary metadata (comments, scans, reading progress)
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
        { data: scansRes.rows || [] },
        { data: [] }
      ];
    } catch {
      return [{ data: null }, { data: [] }, { data: [] }, { data: [] }];
    }
  })();

  const [pagesRes, siblingsRes, [progress, comments, chapterScansRes, workScansRes]] = await Promise.all([
    pagesPromise,
    siblingsPromise,
    auxPromise
  ]);

  if (pagesRes.status === 'TIMEOUT') {
    error(503, 'A conexão com as páginas está temporariamente lenta. Tente recarregar em instantes.');
  }

  if (pagesRes.status === 'ERROR') {
    error(500, 'Instabilidade ao carregar as páginas do capítulo.');
  }

  const pagesData = (pagesRes.data || []) as any[];

  // If chapter is published but has 0 pages returned, throw 503 so it re-attempts rather than showing an empty black box
  if (!preview && pagesData.length === 0) {
    error(503, 'Capítulo em processamento ou temporariamente indisponível. Tente novamente em instantes.');
  }

  let scans = (((chapterScansRes && chapterScansRes.data) || []) as any[])
    .map((cs) => cs.scans)
    .filter(Boolean);
  if (!scans.length) {
    scans = (((workScansRes && workScansRes.data) || []) as any[])
      .map((s: any) => s.scans)
      .filter(Boolean);
  }
  if (!scans.length) {
    scans = [{ id: '04872e99-37ad-4d45-aed4-35759d0eae33', name: 'Project Nox', slug: 'project-nox' }];
  }

  const all = (siblingsRes.data || []) as any[];
  const index = all.findIndex((c) => c.id === chapter.id);
  const sanitizedComments = sanitizeComments(comments?.data || []);

  if (!preview && chapter && pagesData.length > 0) {
    if (readerCache.size >= 150) {
      const oldestKey = readerCache.keys().next().value;
      if (oldestKey) readerCache.delete(oldestKey);
    }
    readerCache.set(chapter.id, {
      timestamp: Date.now(),
      chapter,
      pages: pagesData,
      siblings: all,
      scans,
      comments: sanitizedComments
    });
  }

  const mediaBaseUrl = (platform?.env?.MEDIA_CDN_URL || '').replace(/\/+$/, '');
  const isAdultChapter = (chapter.works as any)?.content_rating === 'ADULT_18';
  const isAdultAuthorized = (ageStatus || userAgeStatus) === 'ADULT';
  const link = !isAdultChapter || isAdultAuthorized ? firstPagePreloadHeader(pagesData, mediaBaseUrl) : undefined;
  if (!locals.user && !preview) {
    setHeaders({
      'cache-control': isAdultChapter || rawReaderPrefsCookie
        ? 'private, no-cache, no-store, must-revalidate'
        : 'public, max-age=30, s-maxage=60, stale-while-revalidate=120',
      ...(isAdultChapter || rawReaderPrefsCookie ? { 'vary': 'Cookie, Authorization' } : {}),
      ...(link ? { link } : {})
    });
  } else {
    setHeaders({
      'cache-control': 'private, no-cache, no-store, must-revalidate',
      'vary': 'Cookie, Authorization',
      ...(link ? { link } : {})
    });
  }

  return {
    chapter,
    pages: pagesData,
    previous: all[index - 1] || null,
    next: all[index + 1] || null,
    siblings: all,
    progress: progress?.data || null,
    comments: sanitizedComments,
    scans,
    preview,
    user: locals.user ? { id: locals.user.id } : null,
    profile: locals.sessionCache?.profile || null,
    mediaBaseUrl,
    readerSettings
  };
};
