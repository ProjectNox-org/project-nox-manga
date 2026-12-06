import { json } from '@sveltejs/kit';
import { executeYugabyteSql } from '$lib/server/yugabyte';
import { isSiteStaffRole } from '$lib/role-labels';

// M16: staff priority requests, the active one with what it is doing in the Importer queue right now, plus history.
// Internal metadata-enrichment or audit-parked tasks are excluded from `pending` so Staff requests do not look stuck.
const SQL = `
SELECT r.id, r.status, r.reason, r.created_at, r.updated_at, r.cancelled_at, r.cancel_reason,
       r.work_id, w.title, w.slug, w.cover_id, w.aliases, w.kind, w.status AS work_status, w.age_rating,
       req.username AS requester, can.username AS closer,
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
       CASE WHEN r.status IN ('QUEUED', 'IMPORTING', 'RETRYING') THEN (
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
           'published', (SELECT count(*) FROM public.chapters c
                         WHERE c.work_id = r.work_id AND lower(c.origin) = 'importer' AND c.published_at >= r.created_at))
         FROM public.importer_lite_tasks t WHERE t.work_id = r.work_id)
       END AS queue
FROM public.importer_staff_requests r
LEFT JOIN public.works w ON w.id = r.work_id
LEFT JOIN public.members req ON req.id = r.requested_by
LEFT JOIN public.members can ON can.id = r.cancelled_by
ORDER BY (r.status IN ('QUEUED', 'IMPORTING', 'RETRYING')) DESC, coalesce(r.cancelled_at, r.created_at) DESC
LIMIT 25`;

export const GET = async ({ locals, platform }: any) => {
  if (!locals.user || !isSiteStaffRole(locals.role)) {
    return json({ error: 'Seu cargo não tem acesso à priorização do Importer.' }, { status: 403 });
  }
  try {
    const { rows } = await executeYugabyteSql(SQL, [], platform?.env);
    const active = rows.filter((r: any) => r.queue);
    return json({ computedAt: new Date().toISOString(), active, history: rows.filter((r: any) => !r.queue) });
  } catch (e: any) {
    console.error('[IMPORTER_PRIORITIES_FAIL]', e?.message || e);
    return json({ error: 'Falha ao carregar as prioridades. Tente novamente.' }, { status: 500 });
  }
};
