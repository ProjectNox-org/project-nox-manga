import { json } from '@sveltejs/kit';
import { executeYugabyteSql } from '$lib/server/yugabyte';
import { withSingleFlightCache } from '$lib/server/admin-cache';
import { SITE_STAFF_ROLES } from '$lib/role-labels';

const ALLOWED: readonly string[] = SITE_STAFF_ROLES;
const store = new Map();
const flights = new Map();

// A gap is an Importer V3 (lite) chapter task not yet DONE whose order key sits behind the
// newest published chapter of the same work: the reader sees a hole. The legacy
// importer_work_health / importer_chapter_manifest tables are no longer written in production.
// shortcut: full scan of tasks + chapters (~1.2 s on PG18, 2026-12-03), cached 5 min; move to an Importer-written summary table if it grows.
const GAPS_SQL = `
WITH last_pub AS (
  SELECT work_id, max(chapter_order_key) AS max_key FROM public.chapters GROUP BY work_id
), gaps AS (
  SELECT t.work_id, t.state, t.reason, t.payload->>'displayNumber' AS dn, t.payload->>'orderKey' AS ok
  FROM public.importer_lite_tasks t
  JOIN last_pub lp ON lp.work_id = t.work_id
  WHERE t.task_type = 'IMPORT_CHAPTER' AND t.state <> 'DONE' AND (t.payload->>'orderKey') < lp.max_key
    -- ~30% of stale tasks are chapters already published via another task/source (PG18, 2026-12-03).
    -- Two NOT EXISTS (not one OR) so each probe uses an index.
    AND NOT EXISTS (SELECT 1 FROM public.chapters c WHERE c.work_id = t.work_id AND c.canonical_chapter_key = t.chapter_key)
    AND NOT EXISTS (SELECT 1 FROM public.chapters c WHERE c.work_id = t.work_id AND c.chapter_order_key = t.payload->>'orderKey')
)
SELECT g.work_id, w.title, w.slug,
       count(*)::int AS total,
       (count(*) FILTER (WHERE g.state = 'BLOCKED'))::int AS blocked,
       (count(*) FILTER (WHERE g.state IN ('RUNNING', 'RETRY_WAIT')))::int AS recovering,
       (count(*) FILTER (WHERE g.state = 'READY'))::int AS queued,
       mode() WITHIN GROUP (ORDER BY g.reason) FILTER (WHERE g.state = 'BLOCKED') AS top_reason,
       (array_agg(g.dn ORDER BY g.ok))[1:8] AS first_missing,
       (count(*) OVER ())::int AS works_with_gaps,
       (sum(count(*)) OVER ())::int AS total_gaps,
       (sum(count(*) FILTER (WHERE g.state = 'BLOCKED')) OVER ())::int AS total_blocked
FROM gaps g
JOIN public.works w ON w.id = g.work_id
GROUP BY g.work_id, w.title, w.slug
ORDER BY blocked DESC, total DESC
LIMIT 60`;

export const GET = async ({ locals, platform }: any) => {
  if (!locals.user || !ALLOWED.includes(locals.role || '')) {
    return json({ error: 'Seu cargo não tem acesso às lacunas do Importer.' }, { status: 403 });
  }
  try {
    const payload = await withSingleFlightCache(store, flights, 'gaps', 5 * 60_000, async () => {
      const { rows } = await executeYugabyteSql(GAPS_SQL, [], platform?.env);
      const head = rows[0];
      return {
        computedAt: new Date().toISOString(),
        worksWithGaps: head?.works_with_gaps ?? 0,
        totalGaps: head?.total_gaps ?? 0,
        totalBlocked: head?.total_blocked ?? 0,
        works: rows.map(({ works_with_gaps: _w, total_gaps: _g, total_blocked: _b, ...r }: any) => r),
      };
    });
    return json(payload);
  } catch (err: any) {
    console.error('[IMPORTER_GAPS_FAIL]', err?.message || err);
    return json({ error: 'Falha ao calcular lacunas' }, { status: 500 });
  }
};
