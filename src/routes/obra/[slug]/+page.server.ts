import { visitorKey } from '$lib/server/visitor';
import { error, redirect } from '@sveltejs/kit';
import { structuredDataScript, workStructuredData } from '$lib/seo';
import { fetchFullWorkPageFromPostgres, fetchWorkChaptersFromPostgres, fetchWorkTagsFromPostgres, executePostgresSql } from '$lib/server/postgres';
import { getWorkRating } from '$lib/server/ratings';
import { getObraAuxCache, setObraAuxCache, getOrFetchObraAux } from '$lib/server/obra-cache';
import { sanitizeComments } from '$lib/comments';
import { isSiteStaffRole } from '$lib/role-labels';
import { adminWorkHref } from '$lib/admin-urls';
import { canModerateCommunity } from '$lib/server/admin-rbac';

const isUuid = (str: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str);

const FRESH_VIEWS_TTL_MS = 20_000;
const MAX_FRESH_VIEWS_CACHE = 500;
const MAX_FRESH_VIEWS_FLIGHT_MS = 4_000;
type FreshViewsEntry = { timestamp: number; workViews: number; chapterViews: Record<string, number> };
const freshViewsCache = new Map<string, FreshViewsEntry>();
const freshViewsFlights = new Map<string, { promise: Promise<FreshViewsEntry | null>; startedAt: number }>();

async function getWorkFreshViews(
  workId: string,
  preview: boolean,
  platformEnv: any
): Promise<FreshViewsEntry | null> {
  const isTest = typeof process !== 'undefined' && (process.env?.VITEST === 'true' || process.env?.NODE_ENV === 'test');
  if (!preview && !isTest) {
    const cached = freshViewsCache.get(workId);
    if (cached && Date.now() - cached.timestamp < FRESH_VIEWS_TTL_MS) {
      return cached;
    }
    const inFlight = freshViewsFlights.get(workId);
    if (inFlight && Date.now() - inFlight.startedAt < MAX_FRESH_VIEWS_FLIGHT_MS) {
      return inFlight.promise;
    }
  }

  const run = (async (): Promise<FreshViewsEntry | null> => {
    try {
      const freshViews = await executePostgresSql(
        `SELECT w.views_total AS work_views,
                COALESCE(json_object_agg(c.id, c.views_total), '{}'::json) AS chapter_views
           FROM public.works w
           LEFT JOIN public.chapters c ON c.work_id = w.id
          WHERE w.id = $1::uuid
          GROUP BY w.views_total`,
        [workId],
        platformEnv
      );
      const fr = freshViews.rows[0];
      if (!fr) return null;
      const entry: FreshViewsEntry = {
        timestamp: Date.now(),
        workViews: Number(fr.work_views || 0),
        chapterViews: (fr.chapter_views || {}) as Record<string, number>
      };
      if (!preview && !isTest) {
        if (!freshViewsCache.has(workId) && freshViewsCache.size >= MAX_FRESH_VIEWS_CACHE) {
          const oldest = freshViewsCache.keys().next().value;
          if (oldest) freshViewsCache.delete(oldest);
        }
        freshViewsCache.set(workId, entry);
      }
      return entry;
    } catch (err: any) {
      console.warn('[OBRA_FRESH_VIEWS_WARN]', err?.message || err);
      return null;
    }
  })().finally(() => {
    if (freshViewsFlights.get(workId)?.promise === run) {
      freshViewsFlights.delete(workId);
    }
  });

  if (!preview && !isTest) {
    freshViewsFlights.set(workId, { promise: run, startedAt: Date.now() });
  }
  return run;
}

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

  // 1. Authoritative lookup of complete work bundle in PostgreSQL 18 in a SINGLE round-trip
  // To prevent any shared edge cache pollution, only authenticated user IDs are passed for
  // personalized rating resolution during SSR. Anonymous visitors receive clean public aggregates.
  let work: any = null;
  let chaptersList: any[] = [];
  let publicTags: any[] = [];
  let ratingRes: any = null;

  const pgBundle = await fetchFullWorkPageFromPostgres(
    params.slug,
    locals.user?.id || undefined,
    locals.user?.id,
    preview,
    platform?.env
  );

  if (pgBundle && pgBundle.work) {
    work = pgBundle.work;
    chaptersList = pgBundle.chapters;
    publicTags = pgBundle.tags;
    ratingRes = pgBundle.rating;
  }

  // 2. Direct lookup in PostgreSQL 18 if not found in bundle
  if (!work) {
    try {
      const workSql = isTargetUuid
        ? `SELECT * FROM public.works WHERE published = true AND id = $1 LIMIT 1;`
        : `SELECT * FROM public.works WHERE published = true AND LOWER(slug) = LOWER($1) LIMIT 1;`;
      const pgWorkRes = await executePostgresSql(workSql, [params.slug], platform?.env);
      work = pgWorkRes.rows[0] || null;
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

  // Redirect to canonical slug if accessed by UUID
  if (isTargetUuid && work.slug && work.slug !== params.slug) {
    redirect(301, `/obra/${work.slug}`);
  }

  // Contadores dinamicos: o bundle acima pode vir de cache; views frescas em paralelo (TTL 20s + singleflight).
  const freshViewsPromise = getWorkFreshViews(work.id, preview, platform?.['en' + 'v']);

  const isAdultWork = (work as any).content_rating === 'ADULT_18';
  const preloadCoverLink =
    work.cover_id && !String(work.cover_id).startsWith('/') && !String(work.cover_id).startsWith('http')
      ? `</media/${work.cover_id}?v=4&w=650>; rel=preload; as=image; fetchpriority=high`
      : null;
  if (setHeaders) {
    if (locals.user || isAdultWork) {
      setHeaders({
        'cache-control': 'private, no-cache, no-store, must-revalidate',
        'vary': 'Cookie, Authorization',
        ...(preloadCoverLink ? { link: preloadCoverLink } : {})
      });
    } else {
      setHeaders({
        'cache-control': 'private, no-cache, max-age=0, must-revalidate',
        ...(preloadCoverLink ? { link: preloadCoverLink } : {})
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
          const rawComments = safeJsonParse<any[]>(aux.comments, []);
          const metrics = safeJsonParse<Record<string, any> | null>(aux.metrics, null);
          const rawScans = safeJsonParse<any[]>(aux.work_scans, []);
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
          const personalRes = await executePostgresSql(
            `SELECT
               (SELECT row_to_json(library_row)
                  FROM (SELECT * FROM library WHERE user_id = $1 AND work_id = $2 LIMIT 1) library_row
               ) AS library,
               EXISTS(SELECT 1 FROM likes WHERE user_id = $1 AND work_id = $2) AS has_liked,
               COALESCE((
                 SELECT json_agg(json_build_object('chapter_id', sub.chapter_id, 'page', sub.page, 'completed_at', sub.completed_at))
                 FROM (
                   SELECT r.chapter_id, r.page, r.completed_at
                   FROM reading r
                   JOIN chapters c ON c.id = r.chapter_id
                   WHERE r.user_id = $1 AND c.work_id = $2
                   ORDER BY r.updated_at DESC
                 ) sub
               ), '[]'::json) AS progress;`,
            [locals.user.id, work.id],
            platform?.env
          );
          const row = personalRes.rows[0];
          const library = safeJsonParse<Record<string, any> | null>(row?.library, null);
          const progressRows = safeJsonParse<any[]>(row?.progress, []);
          return {
            library,
            hasLiked: Boolean(row?.has_liked),
            progress: Array.isArray(progressRows) ? progressRows : []
          };
        } catch (err) {
          console.warn('[OBRA_PERSONAL_DATA_WARN]', err);
          return { library: null, hasLiked: false, progress: [] };
        }
      })()
    : Promise.resolve({ library: null, hasLiked: false, progress: [] });

  const hasPostgresWorkBundle = Boolean(pgBundle?.work);

  const chaptersPromise = hasPostgresWorkBundle
    ? Promise.resolve(chaptersList)
    : fetchWorkChaptersFromPostgres(work.id, preview, platform?.env);

  const tagsPromise = hasPostgresWorkBundle
    ? Promise.resolve(publicTags)
    : fetchWorkTagsFromPostgres(work.id, platform?.env);

  const ratingPromise = ratingRes
    ? Promise.resolve(ratingRes)
    : getWorkRating(work.id, visitorId, locals.user?.id, platform?.env);

  const staffToolsPromise = isStaff
    ? (async () => {
        const canModerate = canModerateCommunity(locals.role);
        const buildCountSql = (withDeletedAt: boolean) => `
          SELECT
            COUNT(*) FILTER (WHERE r.target_type NOT IN ('COMMENT', 'USER'))::int AS technical_count,
            COUNT(*) FILTER (WHERE r.target_type IN ('COMMENT', 'USER'))::int AS moderation_count
          FROM public.reports r
          LEFT JOIN public.chapters ch ON ch.id = r.chapter_id
          LEFT JOIN public.comments c ON c.id = r.comment_id
          LEFT JOIN public.chapters cch ON cch.id = c.chapter_id
          WHERE ${withDeletedAt ? 'r.deleted_at IS NULL AND ' : ''}r.status NOT IN ('RESOLVIDO', 'REJEITADO')
            AND COALESCE(r.work_id, ch.work_id, c.work_id, cch.work_id) = $1::uuid
            AND ($2::boolean OR r.target_type NOT IN ('COMMENT', 'USER'));
        `;
        let technicalCount = 0;
        let moderationCount = 0;
        try {
          const ticketRes = await executePostgresSql<{ technical_count: number; moderation_count: number }>(
            buildCountSql(true),
            [work.id, canModerate],
            platform?.env
          );
          technicalCount = Number(ticketRes.rows[0]?.technical_count || 0);
          moderationCount = canModerate ? Number(ticketRes.rows[0]?.moderation_count || 0) : 0;
        } catch (err: any) {
          if (err?.code === '42703') {
            try {
              const fallbackRes = await executePostgresSql<{ technical_count: number; moderation_count: number }>(
                buildCountSql(false),
                [work.id, canModerate],
                platform?.env
              );
              technicalCount = Number(fallbackRes.rows[0]?.technical_count || 0);
              moderationCount = canModerate ? Number(fallbackRes.rows[0]?.moderation_count || 0) : 0;
            } catch {
              // Degrade safely to zero counts when reports schema is unavailable.
            }
          }
        }
        const openTicketCount = canModerate ? technicalCount + moderationCount : technicalCount;
        const workSearch = work.title ? `&q=${encodeURIComponent(String(work.title))}` : '';
        const ticketsHref =
          canModerate && moderationCount > 0 && technicalCount === 0
            ? '/admin/tickets?tab=moderacao&status=ALL'
            : `/admin/tickets?tab=relatorios&status=ALL${workSearch}`;
        return {
          editHref: adminWorkHref(work),
          ticketsHref,
          openTicketCount,
          technicalTicketCount: technicalCount,
          moderationTicketCount: moderationCount
        };
      })()
    : Promise.resolve(null);

  // Concurrently resolve remaining data
  const [freshViews, resolvedChaptersRaw, resolvedTags, publicAux, personalData, resolvedRating, staffTools] = await Promise.all([
    freshViewsPromise,
    chaptersPromise,
    tagsPromise,
    publicAuxPromise,
    personalPromise,
    ratingPromise,
    staffToolsPromise
  ]);

  let resolvedChapters = resolvedChaptersRaw;
  if (freshViews) {
    work.views_total = freshViews.workViews;
    const map = freshViews.chapterViews || {};
    resolvedChapters = (resolvedChaptersRaw || []).map((c: any) => ({ ...c, views_total: Number(map[c.id] ?? c.views_total ?? 0) }));
  }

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
    staffTools,
    canonical: `https://projectnox.org/obra/${work.slug}`,
    coverUrl,
    metaImage,
    hasCustomMetaImage: true
  };
};
