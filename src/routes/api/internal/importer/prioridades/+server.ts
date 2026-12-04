import { json } from '@sveltejs/kit';
import { executeYugabyteSql } from '$lib/server/yugabyte';
import { isSiteStaffRole } from '$lib/role-labels';

// M16: staff priority requests, the active one with what it is doing in the Importer queue right now, plus history.
// The Importer V3 never closes a request by itself, so "pending = 0" is shown as such for staff to close it.
const SQL = `
SELECT r.id, r.status, r.reason, r.created_at, r.updated_at, r.cancelled_at, r.cancel_reason,
       r.work_id, w.title, w.slug, w.cover_id, req.username AS requester, can.username AS closer,
       CASE WHEN r.status IN ('QUEUED', 'IMPORTING', 'RETRYING') THEN (
         SELECT json_build_object(
           'pending', count(*) FILTER (WHERE t.state IN ('READY', 'RUNNING', 'RETRY_WAIT') AND NOT t.monitoring),
           'running', count(*) FILTER (WHERE t.state = 'RUNNING'),
           'promoted', count(*) FILTER (WHERE t.state IN ('READY', 'RETRY_WAIT', 'BLOCKED') AND t.priority = 1),
           'p0', count(*) FILTER (WHERE t.state IN ('READY', 'RETRY_WAIT', 'BLOCKED') AND t.priority = 0),
           'blocked', count(*) FILTER (WHERE t.state = 'BLOCKED'),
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
