import { json } from '@sveltejs/kit';
import { executeYugabyteSql } from '$lib/server/yugabyte';
import { withSingleFlightCache } from '$lib/server/admin-cache';
import { SITE_STAFF_ROLES } from '$lib/role-labels';

const ALLOWED: readonly string[] = SITE_STAFF_ROLES;
const store = new Map();
const flights = new Map();
let lastForcedAt = 0;

// Fontes tab (M12): every source, enabled or not, with an explicit field list (config holds Importer-internal endpoints).
// Task counts by payload->>'source' (~130 ms on PG18, 2026-12-04); chapters imported in 7 days by checkpoint->>'selectedSource'
// (~180 ms, seq scan over DONE rows). Cached 2 min.
const SQL = `
WITH t AS (
  SELECT payload->>'source' AS src,
         count(*) FILTER (WHERE state = 'RUNNING')::int AS running,
         count(DISTINCT lease_owner) FILTER (WHERE state = 'RUNNING')::int AS workers,
         count(*) FILTER (WHERE state = 'BLOCKED')::int AS blocked,
         -- B-093: failed retries only; monitoring CATALOG tasks wait in RETRY_WAIT with no reason as their schedule
         count(*) FILTER (WHERE state = 'RETRY_WAIT' AND (reason IS NOT NULL OR attempts > 0))::int AS retry
  FROM public.importer_lite_tasks
  WHERE state IN ('RUNNING', 'BLOCKED', 'RETRY_WAIT')
  GROUP BY 1
), d AS (
  SELECT checkpoint->>'selectedSource' AS src, count(*)::int AS chapters_7d, max(updated_at) AS last_chapter_at
  FROM public.importer_lite_tasks
  WHERE state = 'DONE' AND task_type = 'IMPORT_CHAPTER' AND updated_at > now() - interval '7 days'
  GROUP BY 1
)
SELECT s.id, s.name, s.base_url, s.enabled, s.status, s.rate_limit_per_second::float AS rate_limit_per_second,
       s.sync_interval_minutes, s.cooldown_until AS source_cooldown_until, s.blocked_reason, s.last_health_check_at,
       s.chapter_ingestion_enabled, s.catalog_discovery_enabled, s.updated_at,
       s.config->>'sourceRetirementReason' AS retirement_reason,
       h.health AS health_state, h.consecutive_failures, h.cooldown_until, left(h.last_error, 300) AS last_error,
       h.updated_at AS health_updated_at,
       coalesce(t.running, 0) AS running, coalesce(t.workers, 0) AS workers,
       coalesce(t.blocked, 0) AS blocked, coalesce(t.retry, 0) AS retry,
       coalesce(d.chapters_7d, 0) AS chapters_7d, d.last_chapter_at
FROM public.importer_sources s
LEFT JOIN public.importer_lite_source_health h ON h.source = s.id
LEFT JOIN t ON t.src = s.id
LEFT JOIN d ON d.src = s.id
ORDER BY s.name ASC`;

const UNASSIGNED_SQL = `
SELECT count(*) FILTER (WHERE state = 'BLOCKED')::int AS blocked, count(*) FILTER (WHERE state = 'RETRY_WAIT' AND (reason IS NOT NULL OR attempts > 0))::int AS retry
FROM public.importer_lite_tasks WHERE state IN ('BLOCKED', 'RETRY_WAIT') AND NOT (payload ? 'source')`;

export const GET = async ({ locals, platform, url }: any) => {
  if (!locals.user || !ALLOWED.includes(locals.role || '')) {
    return json({ error: 'Seu cargo não tem acesso às fontes do Importer.' }, { status: 403 });
  }
  // forced refresh at most every 15 s, so a held-down button cannot turn into a query storm
  if (url.searchParams.has('atualizar') && Date.now() - lastForcedAt > 15_000) {
    lastForcedAt = Date.now();
    store.delete('fontes');
  }
  try {
    const payload = await withSingleFlightCache(store, flights, 'fontes', 120_000, async () => {
      const [list, unassigned] = await Promise.all([
        executeYugabyteSql(SQL, [], platform?.env),
        executeYugabyteSql(UNASSIGNED_SQL, [], platform?.env),
      ]);
      return { computedAt: new Date().toISOString(), sources: list.rows, unassigned: unassigned.rows[0] || { blocked: 0, retry: 0 } };
    });
    return json(payload);
  } catch (e: any) {
    console.error('[IMPORTER_SOURCES_FAIL]', e?.message || e);
    return json({ error: 'Falha ao consultar as fontes do Importer.' }, { status: 500 });
  }
};
