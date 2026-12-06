import { json } from '@sveltejs/kit';
import { executeYugabyteSql } from '$lib/server/yugabyte';
import { adminAuxPanelCache, adminAuxPanelFlights, withSingleFlightCache } from '$lib/server/admin-cache';
import { SITE_STAFF_ROLES } from '$lib/role-labels';

const ALLOWED: readonly string[] = SITE_STAFF_ROLES;
let lastForcedAt = 0;

const RESOLVED_EXISTS_SQL = `(
  t.task_type = 'IMPORT_CHAPTER'
  AND t.work_id IS NOT NULL
  AND t.chapter_key IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM public.chapters c
    WHERE c.work_id = t.work_id
      AND c.canonical_chapter_key = t.chapter_key
      AND c.published_at IS NOT NULL
      AND EXISTS (SELECT 1 FROM public.pages p WHERE p.chapter_id = c.id)
  )
)`;

const TASK_SRC_SQL = `coalesce(t.payload->>'source', t.checkpoint->>'rateLimitedSource', t.checkpoint->>'lastFailedSource', t.checkpoint->>'selectedSource')`;

// Fontes tab (M12): operational + paused sources only; active error counts hit importer_lite_tasks_error_active_idx.
const SQL = `
WITH t_running AS (
  SELECT ${TASK_SRC_SQL} AS src,
         count(*)::int AS running,
         count(DISTINCT t.lease_owner)::int AS workers
  FROM public.importer_lite_tasks t
  WHERE t.state = 'RUNNING'
  GROUP BY 1
), t_err AS (
  SELECT ${TASK_SRC_SQL} AS src,
         count(*) FILTER (WHERE t.state = 'BLOCKED' AND NOT ${RESOLVED_EXISTS_SQL})::int AS blocked,
         count(*) FILTER (WHERE t.state = 'RETRY_WAIT' AND (t.reason IS NOT NULL OR t.attempts > 0) AND NOT ${RESOLVED_EXISTS_SQL})::int AS retry
  FROM public.importer_lite_tasks t
  WHERE t.state = 'BLOCKED'
     OR (t.state = 'RETRY_WAIT' AND (t.reason IS NOT NULL OR t.attempts > 0))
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
       h.adaptive_rps::float AS adaptive_rps,
       h.adaptive_concurrency,
       coalesce(h.min_interval_ms, 0) AS min_interval_ms,
       coalesce(h.batch_size_factor, 1.0)::float AS batch_size_factor,
       coalesce(h.recovery_stage, 'STEADY') AS recovery_stage,
       coalesce(h.recovery_success_streak, 0) AS recovery_success_streak,
       coalesce(h.degradation_count_24h, 0) AS degradation_count_24h,
       h.last_degraded_at,
       h.last_recovered_at,
       h.learned_safe_rps::float AS learned_safe_rps,
       h.learned_safe_concurrency,
       coalesce(h.paused_task_types, '{}'::text[]) AS paused_task_types,
       coalesce(h.success_count_window, 0) AS success_count_window,
       coalesce(h.failure_count_window, 0) AS failure_count_window,
       h.ewma_latency_ms,
       h.next_probe_at,
       coalesce(tr.running, 0) AS running, coalesce(tr.workers, 0) AS workers,
       coalesce(te.blocked, 0) AS blocked, coalesce(te.retry, 0) AS retry,
       coalesce(d.chapters_7d, 0) AS chapters_7d, d.last_chapter_at
FROM public.importer_sources s
LEFT JOIN public.importer_lite_source_health h ON h.source = s.id
LEFT JOIN t_running tr ON tr.src = s.id
LEFT JOIN t_err te ON te.src = s.id
LEFT JOIN d ON d.src = s.id
WHERE s.enabled = true OR coalesce(s.status, 'ACTIVE') <> 'DISABLED'
ORDER BY s.name ASC`;

const UNASSIGNED_SQL = `
SELECT count(*) FILTER (WHERE t.state = 'BLOCKED' AND NOT ${RESOLVED_EXISTS_SQL})::int AS blocked,
       count(*) FILTER (WHERE t.state = 'RETRY_WAIT' AND (t.reason IS NOT NULL OR t.attempts > 0) AND NOT ${RESOLVED_EXISTS_SQL})::int AS retry
FROM public.importer_lite_tasks t
WHERE (t.state = 'BLOCKED' OR (t.state = 'RETRY_WAIT' AND (t.reason IS NOT NULL OR t.attempts > 0)))
  AND ${TASK_SRC_SQL} IS NULL`;

export const GET = async ({ locals, platform, url }: any) => {
  if (!locals.user || !ALLOWED.includes(locals.role || '')) {
    return json({ error: 'Seu cargo não tem acesso às fontes do Importer.' }, { status: 403 });
  }
  // forced refresh at most every 15 s, so a held-down button cannot turn into a query storm
  if (url.searchParams.has('atualizar') && Date.now() - lastForcedAt > 15_000) {
    lastForcedAt = Date.now();
    adminAuxPanelCache.delete('fontes');
  }
  try {
    const payload = await withSingleFlightCache(adminAuxPanelCache, adminAuxPanelFlights, 'fontes', 60_000, async () => {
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
