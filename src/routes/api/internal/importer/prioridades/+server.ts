import { json } from '@sveltejs/kit';
import { executeYugabyteSql } from '$lib/server/yugabyte';
import { adminAuxPanelCache, adminAuxPanelFlights, withSingleFlightCache } from '$lib/server/admin-cache';
import { isSiteStaffRole } from '$lib/role-labels';
import { computePriorityProgress } from '$lib/importer-priority';

// M16: staff priority requests, active queue details (dynamic position, next chapters, honest ETA), plus history.
// Internal metadata-enrichment or audit-parked tasks are excluded from `pending` so Staff requests do not look stuck.
const SQL = `
WITH recent_rate AS (
  SELECT (count(*) FILTER (WHERE state = 'DONE' AND task_type = 'IMPORT_CHAPTER' AND updated_at > now() - interval '30 minutes'))::numeric / 30.0 AS ch_per_min
  FROM public.importer_lite_tasks
  WHERE updated_at > now() - interval '30 minutes'
)
SELECT r.id, r.status, r.reason, r.created_at, r.updated_at, r.cancelled_at, r.cancel_reason,
       r.work_id, w.title, w.slug, w.cover_id, w.aliases, w.kind, w.status AS work_status, w.age_rating, w.year,
       left(coalesce(nullif(btrim(w.synopsis), ''), nullif(btrim(w.description), '')), 220) AS synopsis,
       (SELECT coalesce(array_agg(t.name ORDER BY t.name), '{}')
        FROM public.work_tags wt
        JOIN public.tags t ON t.id = wt.tag_id
        WHERE wt.work_id = r.work_id AND t.kind = 'GENRE') AS genres,
       (SELECT count(*)::int FROM public.chapters c WHERE c.work_id = r.work_id AND c.published_at IS NOT NULL) AS total_published,
       (SELECT coalesce(json_agg(sl ORDER BY sl.name), '[]') FROM (
          SELECT DISTINCT ON (m.source)
                 m.source AS id, coalesce(s.name, m.source) AS name,
                 CASE WHEN s.base_url ~ '^https://[^\\s"<>]+$' THEN s.base_url END AS home
          FROM public.importer_work_mappings m
          LEFT JOIN public.importer_sources s ON s.id = m.source
          WHERE m.work_id = r.work_id
          ORDER BY m.source, m.updated_at DESC
       ) sl) AS source_links,
       (SELECT ch_per_min FROM recent_rate) AS global_ch_per_min,
       CASE WHEN r.status IN ('QUEUED', 'IMPORTING', 'RETRYING', 'BLOCKED') THEN (
         SELECT json_build_object(
           'pending', count(*) FILTER (WHERE t.state IN ('READY', 'RUNNING', 'RETRY_WAIT') AND NOT t.monitoring
                                         AND NOT (t.payload ? 'metadataEnrichmentVersion') AND coalesce(t.reason, '') <> 'PAUSED_FOR_V7_CODE_AUDIT'),
           'running', count(*) FILTER (WHERE t.state = 'RUNNING'),
           'catalog_pending', count(*) FILTER (WHERE t.task_type = 'CATALOG' AND t.state IN ('READY', 'RETRY_WAIT') AND NOT t.monitoring
                                                 AND NOT (t.payload ? 'metadataEnrichmentVersion') AND coalesce(t.reason, '') <> 'PAUSED_FOR_V7_CODE_AUDIT'),
           'chapter_pending', count(*) FILTER (WHERE t.task_type IN ('IMPORT_CHAPTER', 'PUBLISH') AND t.state IN ('READY', 'RETRY_WAIT') AND NOT t.monitoring),
           'retry_wait', count(*) FILTER (WHERE t.state = 'RETRY_WAIT' AND NOT t.monitoring
                                            AND NOT (t.payload ? 'metadataEnrichmentVersion') AND coalesce(t.reason, '') <> 'PAUSED_FOR_V7_CODE_AUDIT'),
           'metadata_paused', count(*) FILTER (WHERE (t.payload ? 'metadataEnrichmentVersion') OR coalesce(t.reason, '') = 'PAUSED_FOR_V7_CODE_AUDIT'),
           'promoted', count(*) FILTER (WHERE t.state IN ('READY', 'RETRY_WAIT', 'BLOCKED') AND t.priority = 1
                                          AND NOT (t.payload ? 'metadataEnrichmentVersion') AND coalesce(t.reason, '') <> 'PAUSED_FOR_V7_CODE_AUDIT'),
           'p0', count(*) FILTER (WHERE t.state IN ('READY', 'RETRY_WAIT', 'BLOCKED') AND t.priority = 0),
           'blocked', count(*) FILTER (WHERE t.state = 'BLOCKED'),
           'next_run_at', min(t.next_run_at) FILTER (WHERE t.state IN ('READY', 'RETRY_WAIT') AND NOT t.monitoring
                                                       AND NOT (t.payload ? 'metadataEnrichmentVersion') AND coalesce(t.reason, '') <> 'PAUSED_FOR_V7_CODE_AUDIT'),
           'last_error', (array_agg(left(regexp_replace(t.reason, 'https?://\\S+', '<url>', 'g'), 160) ORDER BY t.updated_at DESC)
                          FILTER (WHERE t.reason IS NOT NULL AND t.state IN ('RETRY_WAIT', 'BLOCKED') AND coalesce(t.reason, '') <> 'PAUSED_FOR_V7_CODE_AUDIT'))[1],
           'current_chapter', (array_agg(coalesce(nullif(t.payload->>'displayNumber', ''), split_part(t.chapter_key, '|', 4)) ORDER BY t.updated_at DESC)
                               FILTER (WHERE t.state = 'RUNNING'))[1],
           'next_chapters', coalesce((
             SELECT json_agg(nc) FROM (
               SELECT coalesce(nullif(t2.payload->>'displayNumber', ''), split_part(t2.chapter_key, '|', 4)) AS num,
                      t2.state, t2.task_type, t2.next_run_at,
                      left(regexp_replace(t2.reason, 'https?://\\S+', '<url>', 'g'), 140) AS reason
               FROM public.importer_lite_tasks t2
               WHERE t2.work_id = r.work_id
                 AND t2.state IN ('RUNNING', 'READY', 'RETRY_WAIT', 'BLOCKED')
                 AND NOT t2.monitoring
                 AND NOT (t2.payload ? 'metadataEnrichmentVersion')
                 AND coalesce(t2.reason, '') <> 'PAUSED_FOR_V7_CODE_AUDIT'
               ORDER BY (t2.state = 'RUNNING') DESC, (t2.state IN ('READY', 'RETRY_WAIT')) DESC,
                        coalesce(nullif(t2.payload->>'orderKey', ''), t2.chapter_key) ASC
               LIMIT 6
             ) nc
           ), '[]'::json),
           'ready_rank', (
             SELECT json_build_object(
               'inReadyQueue', rw_me.work_key IS NOT NULL,
               'aheadTotal', coalesce((
                 SELECT count(*)::int FROM public.importer_lite_ready_works rw_other
                 WHERE rw_me.work_key IS NOT NULL
                   AND (rw_other.priority, rw_other.operation_rank, coalesce(rw_other.last_claimed_at, '-infinity'::timestamptz), rw_other.next_run_at, rw_other.work_key)
                     < (rw_me.priority, rw_me.operation_rank, coalesce(rw_me.last_claimed_at, '-infinity'::timestamptz), rw_me.next_run_at, rw_me.work_key)
               ), 0),
               'aheadP0', (SELECT count(*)::int FROM public.importer_lite_ready_works rw_p0 WHERE rw_p0.priority = 0 AND rw_p0.work_key <> ('work:' || r.work_id::text))
             )
             FROM (SELECT 1) _dummy
             LEFT JOIN public.importer_lite_ready_works rw_me ON rw_me.work_key = ('work:' || r.work_id::text)
           ),
           'published', (SELECT count(*)::int FROM public.chapters c
                         WHERE c.work_id = r.work_id AND lower(c.origin) = 'importer' AND c.published_at >= r.created_at))
         FROM public.importer_lite_tasks t WHERE t.work_id = r.work_id)
       END AS queue
FROM public.importer_staff_requests r
LEFT JOIN public.works w ON w.id = r.work_id
LEFT JOIN public.members req ON req.id = r.requested_by
LEFT JOIN public.members can ON can.id = r.cancelled_by
WHERE r.status <> 'CANCELLED'
ORDER BY (r.status IN ('QUEUED', 'IMPORTING', 'RETRYING', 'BLOCKED')) DESC, coalesce(r.cancelled_at, r.created_at) DESC
LIMIT 25`;

export const GET = async ({ locals, platform }: any) => {
  if (!locals.user || !isSiteStaffRole(locals.role)) {
    return json({ error: 'Seu cargo não tem acesso à priorização do Importer.' }, { status: 403 });
  }
  try {
    const payload = await withSingleFlightCache(adminAuxPanelCache, adminAuxPanelFlights, 'prioridades', 10_000, async () => {
      const { rows } = await executeYugabyteSql(SQL, [], platform?.env);
      const enriched = rows.map((r: any) => {
        if (!r.queue) return r;
        const ratePerMin = Number(r.global_ch_per_min || 0);
        const chapterPending = Number(r.queue.chapter_pending || 0);
        const retryWait = Number(r.queue.retry_wait || 0);
        const readyCount = Math.max(0, Number(r.queue.pending || 0) - retryWait);
        const progress = computePriorityProgress({
          catalogPublished: Number(r.total_published || 0),
          publishedSinceRequest: Number(r.queue.published || 0),
          pending: Number(r.queue.pending || 0),
          running: Number(r.queue.running || 0),
          retryWait,
          blocked: Number(r.queue.blocked || 0),
          currentChapter: r.queue.current_chapter ?? null,
        });
        // Only compute ETA from actual recent throughput when chapter jobs are runnable and rate > 0.05/min.
        const etaMinutes =
          chapterPending > 0 && readyCount > 0 && ratePerMin > 0.05
            ? Math.max(1, Math.ceil(chapterPending / ratePerMin))
            : null;
        return {
          ...r,
          progress,
          eta_minutes: etaMinutes,
        };
      });
      const active = enriched.filter((r: any) => r.queue);
      return {
        computedAt: new Date().toISOString(),
        activeCount: active.length,
        active,
        history: enriched.filter((r: any) => !r.queue && r.status !== 'CANCELLED')
      };
    });
    return json(payload);
  } catch (e: any) {
    console.error('[IMPORTER_PRIORITIES_FAIL]', e?.message || e);
    return json({ error: 'Falha ao carregar as prioridades. Tente novamente.' }, { status: 500 });
  }
};
