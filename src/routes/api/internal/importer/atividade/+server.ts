import { json } from '@sveltejs/kit';
import { executePostgresSql } from '$lib/server/postgres';
import { adminAuxPanelCache, adminAuxPanelFlights, withSingleFlightCache } from '$lib/server/admin-cache';
import { SITE_STAFF_ROLES } from '$lib/role-labels';
import { activityParams, toCsv, ACTIVITY_PAGE, ACTIVITY_EXPORT_MAX } from '$lib/importer-activity';

const ALLOWED: readonly string[] = SITE_STAFF_ROLES;

// M13 Atividade: one row per Importer task (importer_lite_tasks keeps the latest state of each job, unique by
// idempotency_key), placed on the timeline by its last transition (updated_at). There is no per-attempt event log
// in the database, so repeated attempts show as one job with its attempt count, never as duplicate lines.
// "sucesso" only when the chapter was published (checkpoint.publishedAt); downloaded but unpublished is "pendente".
const BASE = `
WITH f AS (
  SELECT t.id, t.task_type, t.state, t.work_id, t.attempts, t.max_attempts, t.reason, t.created_at, t.updated_at,
         t.next_run_at, t.payload->>'displayNumber' AS chapter_number,
         coalesce(t.checkpoint->>'selectedSource', t.payload->>'source') AS source,
         CASE WHEN t.state = 'DONE' AND t.task_type = 'IMPORT_CHAPTER' AND NOT t.checkpoint ? 'publishedAt' THEN 'pendente'
              WHEN t.state = 'DONE' THEN 'sucesso' WHEN t.state = 'BLOCKED' THEN 'erro' WHEN t.state = 'RETRY_WAIT' THEN 'retry'
              WHEN t.state = 'RUNNING' THEN 'executando' ELSE 'fila' END AS status,
         w.title AS work_title, w.slug AS work_slug
  FROM public.importer_lite_tasks t
  LEFT JOIN public.works w ON w.id = t.work_id
  WHERE t.updated_at >= now() - $1::interval
    AND ($2::text IS NULL OR t.work_id::text = $2 OR w.title ILIKE $3 ESCAPE '\\' OR array_to_string(w.aliases, ' ') ILIKE $3 ESCAPE '\\')
    AND ($4::numeric IS NULL OR CASE WHEN t.payload->>'displayNumber' ~ '^[0-9]+(\\.[0-9]+)?$' THEN (t.payload->>'displayNumber')::numeric END = $4)
    AND ($5::text IS NULL OR coalesce(t.checkpoint->>'selectedSource', t.payload->>'source') = $5)
)`;

const pageSql = (asc: boolean) => `${BASE}
SELECT
  (SELECT coalesce(json_object_agg(status, n), '{}') FROM (SELECT status, count(*)::int AS n FROM f GROUP BY 1) c) AS totals,
  (SELECT coalesce(json_agg(p ORDER BY p.updated_at ${asc ? 'ASC' : 'DESC'}, p.id ${asc ? 'ASC' : 'DESC'}), '[]') FROM (
     SELECT id, task_type, status, work_id, work_title, work_slug, chapter_number, source, attempts, max_attempts, reason, created_at, updated_at
     FROM f
     WHERE ($6::text IS NULL OR status = $6)
       AND ($7::timestamptz IS NULL OR (updated_at, id) ${asc ? '>' : '<'} ($7::timestamptz, $8::uuid))
     ORDER BY updated_at ${asc ? 'ASC' : 'DESC'}, id ${asc ? 'ASC' : 'DESC'}
     LIMIT $9) p) AS items,
  now() AS computed_at`;

const exportSql = `${BASE}
SELECT updated_at, status, task_type, work_title, chapter_number, source, attempts, reason, id
FROM f WHERE ($6::text IS NULL OR status = $6) ORDER BY updated_at DESC, id DESC LIMIT $7`;

// Detail: explicit fields only. Raw payload/checkpoint (source URLs, cookies of some providers) and the Telegram
// storage coordinates of each page (channel, message, bot) never leave the server.
const DETAIL_SQL = `
SELECT t.id, t.task_type, t.state, t.work_id, w.title AS work_title, w.slug AS work_slug, t.chapter_key, t.payload->>'displayNumber' AS chapter_number,
       t.payload->>'source' AS requested_source, t.checkpoint->>'selectedSource' AS selected_source,
       t.checkpoint->>'publishedAt' AS published_at, t.priority, t.attempts, t.max_attempts, t.reason, t.lease_owner,
       t.lease_until, t.next_run_at, t.created_at, t.updated_at,
       (SELECT coalesce(json_agg(json_build_object('position', u.page_position, 'state', u.state, 'bytes', u.bytes, 'mime', u.mime,
               'media_id', CASE WHEN u.state = 'PERSISTED' THEN u.media_id END) ORDER BY u.page_position), '[]')
          FROM public.importer_lite_uploads u WHERE u.task_id = t.id) AS pages
FROM public.importer_lite_tasks t LEFT JOIN public.works w ON w.id = t.work_id
WHERE t.id = $1::uuid`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const GET = async ({ locals, platform, url }: any) => {
  if (!locals.user || !ALLOWED.includes(locals.role || '')) {
    return json({ error: 'Seu cargo não tem acesso à atividade do Importer.' }, { status: 403 });
  }
  const env = platform?.env;
  try {
    const id = url.searchParams.get('id');
    if (id != null) {
      if (!UUID.test(id)) return json({ error: 'ID de tarefa inválido.' }, { status: 400 });
      const { rows } = await executePostgresSql(DETAIL_SQL, [id], env);
      if (!rows[0]) return json({ error: 'Tarefa não encontrada (pode ter sido removida).' }, { status: 404 });
      return json({ job: rows[0] });
    }
    const p = activityParams(url.searchParams);
    if ('error' in p) return json({ error: p.error }, { status: 400 });
    const filters = [p.interval, p.obra, p.obraLike, p.capitulo, p.fonte, p.status];
    if (url.searchParams.get('formato') === 'csv') {
      const { rows } = await executePostgresSql(exportSql, [...filters, ACTIVITY_EXPORT_MAX], env);
      return new Response(toCsv(rows), {
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': `attachment; filename="importer-atividade-${p.janela}.csv"`,
          'cache-control': 'no-store',
        },
      });
    }
    const cacheKey = `atividade:${filters.map((v) => v ?? '').join('|')}:${p.asc}:${p.cursorAt ?? ''}:${p.cursorId ?? ''}`;
    const payload = await withSingleFlightCache(adminAuxPanelCache, adminAuxPanelFlights, cacheKey, 10_000, async () => {
      const { rows } = await executePostgresSql(pageSql(p.asc), [...filters, p.cursorAt, p.cursorId, ACTIVITY_PAGE + 1], env);
      const row = rows[0] || {};
      const items = (row.items || []) as any[];
      const more = items.length > ACTIVITY_PAGE;
      const page = more ? items.slice(0, ACTIVITY_PAGE) : items;
      const last = page[page.length - 1];
      return {
        janela: p.janela,
        computedAt: row.computed_at,
        totals: row.totals || {},
        items: page,
        next: more && last ? `${last.updated_at}|${last.id}` : null,
      };
    });
    return json(payload);
  } catch (e: any) {
    console.error('[IMPORTER_ACTIVITY_FAIL]', e?.message || e);
    return json({ error: 'Falha ao consultar a atividade do Importer.' }, { status: 500 });
  }
};
