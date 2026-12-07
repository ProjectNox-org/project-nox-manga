import { error } from '@sveltejs/kit';
import { executePostgresSql, withPostgresReadSession } from '$lib/server/postgres';

const snapshots = new Map<string, { timestamp: number; payload: any }>();
const inFlight = new Map<string, Promise<any>>();
const ADMIN_STALE_TTL_MS = 180_000;



const loadProductionSnapshot = async (locals: App.Locals, platform: App.Platform | undefined) => {
  return await withPostgresReadSession(
    platform?.env,
    async (sessionEnv) => {
      // A failed query yields null (shown as "—") and is never cached; it used to become 0 (B02-023).
      let metricsFailed = false;
      const safeSql = async (sql: string, params: unknown[] = []): Promise<any[] | null> => {
        try {
          const res = await executePostgresSql(sql, params, sessionEnv);
          return res.rows || [];
        } catch (err: any) {
          metricsFailed = true;
          console.error('[ADMIN_DASHBOARD_SQL_FAIL]', err?.message || err);
          return null;
        }
      };

      const [
        worksCntRows,
        chaptersEstRows,
        recentPublishedRows,
        recentWorksRows,
        tagsCntRows,
        draftsRows,
      ] = await Promise.all([
        safeSql(`SELECT COUNT(*)::int AS cnt, COUNT(*) FILTER (WHERE published)::int AS published FROM public.works`),
        // Exact counts (≈0.3 s on PG18, behind the 3-min snapshot cache): the pg_class estimate counted drafts
        // (395,095 shown vs 379,748 published on 2026-12-03) and the drafts card was capped by the LIMIT 8 list.
        safeSql(
          `SELECT COUNT(*) FILTER (WHERE published_at IS NOT NULL)::int AS published,
                  COUNT(*) FILTER (WHERE published_at IS NULL AND origin = 'MANUAL')::int AS drafts
           FROM public.chapters`,
        ),
        safeSql(
          `SELECT c.id, c.number, c.display_number, c.canonical_chapter_key, c.chapter_order_key,
                  c.chapter_kind, c.edition, c.language, c.title, c.published_at,
                  w.id AS w_id, w.title AS w_title, w.slug AS w_slug, w.cover_id AS w_cover_id
           FROM public.chapters c
           LEFT JOIN public.works w ON w.id = c.work_id
           WHERE c.published_at IS NOT NULL
           ORDER BY c.published_at DESC
           LIMIT 6`,
        ),
        safeSql(
          `SELECT id, title, slug, kind, status, published, cover_id, updated_at
           FROM public.works
           ORDER BY updated_at DESC NULLS LAST
           LIMIT 5`,
        ),
        safeSql(`SELECT COUNT(*)::int AS cnt FROM public.tags`),
        safeSql(
          `SELECT c.id, c.number, c.display_number, c.canonical_chapter_key, c.chapter_order_key,
                  c.chapter_kind, c.edition, c.language, c.title, c.created_at,
                  w.id AS w_id, w.title AS w_title, w.slug AS w_slug, w.cover_id AS w_cover_id
           FROM public.chapters c
           LEFT JOIN public.works w ON w.id = c.work_id
           WHERE c.published_at IS NULL AND c.origin = $1
           ORDER BY c.created_at DESC
           LIMIT 8`,
          ['MANUAL'],
        ),
      ]);

      return {
        metricsUnavailable: metricsFailed,
        fetchedAt: new Date().toISOString(),
        works: worksCntRows?.[0]?.cnt ?? null,
        worksPublished: worksCntRows?.[0]?.published ?? null,
        chapters: chaptersEstRows?.[0]?.published ?? null,
        draftsCount: chaptersEstRows?.[0]?.drafts ?? null,
        tagsCount: tagsCntRows?.[0]?.cnt ?? null,
        drafts: (draftsRows ?? []).map((r: any) => ({
          id: r.id,
          number: r.number,
          display_number: r.display_number,
          canonical_chapter_key: r.canonical_chapter_key,
          chapter_order_key: r.chapter_order_key,
          chapter_kind: r.chapter_kind,
          edition: r.edition,
          language: r.language,
          title: r.title,
          created_at: r.created_at,
          works: r.w_id
            ? { id: r.w_id, title: r.w_title, slug: r.w_slug, cover_id: r.w_cover_id }
            : null,
        })),
        recentPublished: (recentPublishedRows ?? []).map((r: any) => ({
          id: r.id,
          number: r.number,
          display_number: r.display_number,
          canonical_chapter_key: r.canonical_chapter_key,
          chapter_order_key: r.chapter_order_key,
          chapter_kind: r.chapter_kind,
          edition: r.edition,
          language: r.language,
          title: r.title,
          published_at: r.published_at,
          works: r.w_id
            ? { id: r.w_id, title: r.w_title, slug: r.w_slug, cover_id: r.w_cover_id }
            : null,
        })),
        recentWorks: recentWorksRows ?? [],
      };
    },
    3,
  );
};

export const load = async ({
  locals,
  platform,
}: {
  locals: App.Locals;
  platform?: App.Platform;
}) => {
  // Original origin/main roles. GERENTE is a Scan-internal role, not a site role; do not admit it here.
  if (!locals.user || !['ADMIN', 'MODERATOR', 'STAFF_SITE', 'EDITOR'].includes(locals.role || '')) {
    throw error(403, 'Acesso restrito à equipe');
  }

  const key = `role:${locals.role}`;
  const now = Date.now();
  const cached = snapshots.get(key);
  if (cached) {
    const age = now - cached.timestamp;
    if (age < ADMIN_STALE_TTL_MS) return cached.payload;
  }

  const existing = inFlight.get(key);
  if (existing) return existing;

  const pending = loadProductionSnapshot(locals, platform)
    .then((payload) => {
      if (!payload.metricsUnavailable) {
        if (snapshots.size >= 50) snapshots.delete(snapshots.keys().next().value!);
        snapshots.set(key, { timestamp: Date.now(), payload });
      }
      return payload;
    })
    .finally(() => inFlight.delete(key));
  inFlight.set(key, pending);
  return pending;
};
