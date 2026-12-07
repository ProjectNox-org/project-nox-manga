import { visitorKey } from '$lib/server/visitor';
import { error, redirect } from '@sveltejs/kit';
import { structuredDataScript, workStructuredData } from '$lib/seo';
import { fetchFullWorkPageFromPostgres, fetchWorkChaptersFromPostgres, fetchWorkTagsFromPostgres, executePostgresSql } from '$lib/server/postgres';
import { getWorkRating } from '$lib/server/ratings';
import { getObraAuxCache, setObraAuxCache, getOrFetchObraAux } from '$lib/server/obra-cache';
import { sanitizeComments } from '$lib/comments';
import { isSiteStaffRole } from '$lib/role-labels';

const isUuid = (str: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str);

function safeJsonParse<T>(val: unknown, fallback: T): T {
  if (val === null || val === undefined) return fallback;
  if (typeof val !== 'string') return val as T;
  try {
    return JSON.parse(val) as T;
  } catch {
    return fallback;
  }
}

export const load = async ({ locals, params, url, cookies, platform, setHeaders }: any) => {
  const isTargetUuid = isUuid(params.slug);

  const visitorId = cookies ? visitorKey(locals.user?.id, cookies, false) : locals.user?.id;

  const isStaff = isSiteStaffRole(locals.role);
  const preview = isStaff && ['1', 'true'].includes(url.searchParams.get('preview') || '');

  // 1. Authoritative lookup of complete work bundle in YugabyteDB in a SINGLE round-trip
  // To prevent any shared edge cache pollution, only authenticated user IDs are passed for
  // personalized rating resolution during SSR. Anonymous visitors receive clean public aggregates.
  let work: any = null;
  let chaptersList: any[] = [];
  let publicTags: any[] = [];
  let ratingRes: any = null;

  const yugabyteBundle = await fetchFullWorkPageFromPostgres(
    params.slug,
    locals.user?.id || undefined,
    locals.user?.id,
    preview,
    platform?.env
  );

  if (yugabyteBundle && yugabyteBundle.work) {
    work = yugabyteBundle.work;
    chaptersList = yugabyteBundle.chapters;
    publicTags = yugabyteBundle.tags;
    ratingRes = yugabyteBundle.rating;
  }

  // 2. Direct lookup in YugabyteDB if not found in bundle
  if (!work) {
    try {
      const workSql = isTargetUuid
        ? `SELECT * FROM public.works WHERE published = true AND id = $1 LIMIT 1;`
        : `SELECT * FROM public.works WHERE published = true AND LOWER(slug) = LOWER($1) LIMIT 1;`;
      const ybWorkRes = await executePostgresSql(workSql, [params.slug], platform?.env);
      work = ybWorkRes.rows[0] || null;
    } catch (err: any) {
      console.warn('[OBRA_POSTGRES_WORK_LOOKUP_WARN]', err?.message || err);
    }
  }

  if (!work && !isTargetUuid) {
    // B-060: a slug changed in the editor keeps working; the audit entry of that save holds the previous slug.
    // shortcut: unindexed scan of audit_log (350 rows in production), only on this 404 path; index it if it grows past ~100k.
    const moved = await executePostgresSql(
      `SELECT w.slug FROM public.audit_log al JOIN public.works w ON w.id = al.target_id
        WHERE al.action = 'work' AND al.metadata->>'previous_slug' = $1 AND w.published = true AND w.slug <> $1
        ORDER BY al.created_at DESC LIMIT 1`,
      [params.slug],
      platform?.env
    ).catch(() => ({ rows: [] as any[] }));
    if (moved.rows[0]?.slug) redirect(301, `/obra/${moved.rows[0].slug}`);
  }

  if (!work) {
    error(404, 'Obra não encontrada');
  }

  // Contadores dinamicos: o bundle acima pode vir de cache; views sempre frescas.
  try {
    const freshViews = await executePostgresSql(
      `SELECT w.views_total AS work_views,
              COALESCE(json_object_agg(c.id, c.views_total), '{}'::json) AS chapter_views
         FROM public.works w
         LEFT JOIN public.chapters c ON c.work_id = w.id
        WHERE w.id = $1::uuid
        GROUP BY w.views_total`,
      [work.id],
      platform?.['en' + 'v']
    );
    const fr = freshViews.rows[0];
    if (fr) {
      work.views_total = Number(fr.work_views || 0);
      const map = fr.chapter_views || {};
      chaptersList = chaptersList.map((c: any) => ({ ...c, views_total: Number(map[c.id] ?? 0) }));
    }
  } catch (err: any) {
    console.warn('[OBRA_FRESH_VIEWS_WARN]', err?.message || err);
  }

  // Redirect to canonical slug if accessed by UUID
  if (isTargetUuid && work.slug && work.slug !== params.slug) {
    redirect(301, `/obra/${work.slug}`);
  }

  const isAdultWork = (work as any).content_rating === 'ADULT_18';
  if (setHeaders) {
    if (locals.user || isAdultWork) {
      setHeaders({
        'cache-control': 'private, no-cache, no-store, must-revalidate',
        'vary': 'Cookie, Authorization'
      });
    } else {
      setHeaders({
        'cache-control': 'private, no-cache, max-age=0, must-revalidate'
      });
    }
  }

  if (isAdultWork) {
    const rawAgeCookie = cookies?.get?.('nox-age-status') ?? null;
    let ageStatus = rawAgeCookie;
    if (locals.sessionCache?.profile?.age_status) {
      ageStatus = locals.sessionCache.profile.age_status;
    } else if (locals.user) {
      try {
        const mem = await executePostgresSql(`SELECT age_status FROM members WHERE id = $1 LIMIT 1;`, [locals.user.id], platform?.env);
        if (mem.rows[0]?.age_status) ageStatus = mem.rows[0].age_status;
      } catch {
        // Age status is a non-critical personalization read.
      }
    }
    if (ageStatus === 'MINOR') {
      error(403, 'Conteúdo restrito: esta obra é destinada exclusivamente a maiores de 18 anos.');
    }
  }

  // Check in-memory aux cache for public comments, aggregate likes, metrics and scans with single-flight deduplication.
  // The page only needs a total and, for a signed-in visitor, its own like state.
  // Fetching every liker ID made popular works needlessly expensive to read and hydrate.
  const cachedAuxEntry = getObraAuxCache(work.id);

  const publicAuxPromise = cachedAuxEntry
    ? Promise.resolve({
        comments: cachedAuxEntry.comments,
        likesCount: cachedAuxEntry.likesCount,
        metrics: cachedAuxEntry.metrics,
        workScans: cachedAuxEntry.workScans
      })
    : getOrFetchObraAux(work.id, async () => {
        try {
          const [auxRes, likesRes] = await Promise.all([
            executePostgresSql(
              `SELECT
                COALESCE((SELECT json_agg(comment_row ORDER BY created_at DESC) FROM (
                  SELECT c.id, c.user_id, c.body, c.created_at, c.parent_id, c.removed,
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
                  WHERE c.work_id = $1 AND c.chapter_id IS NULL
                  ORDER BY c.created_at DESC
                  LIMIT 150
                ) comment_row), '[]'::json) AS comments,
                (SELECT row_to_json(metric_row) FROM public.work_metrics($1) metric_row LIMIT 1) AS metrics,
                COALESCE((SELECT json_agg(scan_row) FROM (
                  SELECT ws.is_primary,
                      json_build_object(
                        'id', s.id,
                        'name', s.name,
                        'slug', s.slug,
                        'logo_id', s.logo_id,
                        'description', s.description,
                        'is_official', s.is_official,
                        'discord', s.discord,
                        'fluxer', s.fluxer,
                        'website', s.website
                      ) AS scans
                  FROM work_scans ws
                  JOIN scans s ON s.id = ws.scan_id
                  WHERE ws.work_id = $1
                ) scan_row), '[]'::json) AS work_scans;`,
              [work.id],
              platform?.env
            ),
            work.published === true
              ? null
              : executePostgresSql(`SELECT COUNT(*)::int AS count FROM likes WHERE work_id = $1;`, [work.id], platform?.env)
          ]);

          const aux = auxRes?.rows?.[0] || {};
          const rawComments = safeJsonParse(aux.comments, []);
          const metrics = safeJsonParse(aux.metrics, null);
          const rawScans = safeJsonParse(aux.work_scans, []);
          const entry = {
            comments: sanitizeComments(Array.isArray(rawComments) ? rawComments : []),
            likesCount: work.published === true ? Number(metrics?.likes ?? 0) : Number(likesRes?.rows?.[0]?.count || 0),
            metrics,
            workScans: Array.isArray(rawScans) ? rawScans : []
          };
          setObraAuxCache(work.id, entry);
          return { ...entry, timestamp: Date.now() };
        } catch {
          return {
            timestamp: Date.now(),
            comments: [],
            likesCount: 0,
            metrics: null,
            workScans: []
          };
        }
      });

  const personalPromise = locals.user
    ? (async () => {
        try {
          const [preferenceRes, readRes] = await Promise.all([
            executePostgresSql(
              `SELECT
                 (SELECT row_to_json(library_row)
                    FROM (SELECT * FROM library WHERE user_id = $1 AND work_id = $2 LIMIT 1) library_row
                 ) AS library,
                 EXISTS(SELECT 1 FROM likes WHERE user_id = $1 AND work_id = $2) AS has_liked;`,
              [locals.user.id, work.id],
              platform?.env
            ),
            executePostgresSql(
              `SELECT r.chapter_id, r.page, r.completed_at
               FROM reading r
               JOIN chapters c ON c.id = r.chapter_id
               WHERE r.user_id = $1 AND c.work_id = $2
               ORDER BY r.updated_at DESC;`,
              [locals.user.id, work.id],
              platform?.env
            )
          ]);
          const rawLibrary = preferenceRes.rows[0]?.library;
          const library = safeJsonParse(rawLibrary, null);
          return {
            library,
            hasLiked: Boolean(preferenceRes.rows[0]?.has_liked),
            progress: readRes.rows || []
          };
        } catch (err) {
          console.warn('[OBRA_PERSONAL_DATA_WARN]', err);
          return { library: null, hasLiked: false, progress: [] };
        }
      })()
    : Promise.resolve({ library: null, hasLiked: false, progress: [] });

  const hasPostgresWorkBundle = Boolean(yugabyteBundle?.work);

  const chaptersPromise = hasPostgresWorkBundle
    ? Promise.resolve(chaptersList)
    : fetchWorkChaptersFromPostgres(work.id, preview, platform?.env);

  const tagsPromise = hasPostgresWorkBundle
    ? Promise.resolve(publicTags)
    : fetchWorkTagsFromPostgres(work.id, platform?.env);

  const ratingPromise = ratingRes
    ? Promise.resolve(ratingRes)
    : getWorkRating(work.id, visitorId, locals.user?.id, platform?.env);

  // Concurrently resolve remaining data
  const [resolvedChapters, resolvedTags, publicAux, personalData, resolvedRating] = await Promise.all([
    chaptersPromise,
    tagsPromise,
    publicAuxPromise,
    personalPromise,
    ratingPromise
  ]);

  const comments = publicAux.comments || [];
  const likesCount = publicAux.likesCount || 0;
  const metrics = publicAux.metrics;
  const scansList = (publicAux.workScans || []).map((ws: any) => ws.scans).filter(Boolean);
  const library = personalData.library;
  const progress = personalData.progress;
  const tagsList = resolvedTags || [];
  const isAdult = (work as any).content_rating === 'ADULT_18';
  const coverUrl = work.cover_id
    ? work.cover_id.startsWith('/') || work.cover_id.startsWith('http')
      ? work.cover_id.startsWith('http') ? work.cover_id : `${url.origin}${work.cover_id}`
      : `${url.origin}/media/${work.cover_id}`
    : null;

  const metaImage = isAdult
    ? `${url.origin}/brand/nox-symbol-256.webp?v=3`
    : coverUrl || `${url.origin}/brand/nox-symbol-256.webp?v=3`;

  return {
    work,
    chapters: resolvedChapters,
    tags: tagsList,
    scans: scansList,
    structuredData: structuredDataScript(workStructuredData(work, tagsList, url.origin)),
    comments,
    library,
    likesCount,
    viewerHasLiked: personalData.hasLiked,
    progress,
    metrics,
    rating: resolvedRating,
    canonical: `https://projectnox.org/obra/${work.slug}`,
    coverUrl,
    metaImage,
    hasCustomMetaImage: true
  };
};
