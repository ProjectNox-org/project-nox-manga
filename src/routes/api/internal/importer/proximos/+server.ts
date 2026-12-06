import { json } from '@sveltejs/kit';
import { executeYugabyteSql } from '$lib/server/yugabyte';
import { adminAuxPanelCache, adminAuxPanelFlights, withSingleFlightCache } from '$lib/server/admin-cache';
import { SITE_STAFF_ROLES } from '$lib/role-labels';
import { upcomingParams, encodeCursor, priorityName, UPCOMING_PAGE } from '$lib/importer-upcoming';

const ALLOWED: readonly string[] = SITE_STAFF_ROLES;
// Keyset values keep the column's microseconds: a JS Date (milliseconds) cursor re-includes rows of the same
// millisecond and repeats them on the next page.
const US = (col: string) => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const SAFE_REASON = `left(regexp_replace(t.reason, 'https?://\\S+', '<url>', 'g'), 200)`;
const WORK_MATCH = `($2::text IS NULL OR w.id::text = $2 OR w.title ILIKE $3 ESCAPE '\\' OR array_to_string(w.aliases, ' ') ILIKE $3 ESCAPE '\\')`;

// Próximas Obras = importer_lite_ready_works, the scheduler's own per-work queue, in the order the claim function
// walks it (importer_lite_claim_task_focused: priority, operation_rank, last_claimed_at NULLS FIRST, next_run_at,
// work_key; index importer_lite_ready_works_fair_claim_v2_idx). A work leaves this table when it has nothing left to run.
const WORKS_SQL = `
SELECT rw.work_key, rw.priority, rw.operation_rank, rw.next_run_at, rw.last_claimed_at, w.id AS work_id, w.title, w.slug,
       coalesce(${US('rw.last_claimed_at')}, '-infinity') AS k_claimed, ${US('rw.next_run_at')} AS k_next
FROM public.importer_lite_ready_works rw
LEFT JOIN public.works w ON rw.work_key ~ '^work:[0-9a-f-]{36}$' AND w.id = substring(rw.work_key from 6)::uuid
WHERE ($1::smallint IS NULL OR rw.priority = $1)
  AND ${WORK_MATCH}
  AND ($4::smallint IS NULL OR (rw.priority, rw.operation_rank, coalesce(rw.last_claimed_at, '-infinity'::timestamptz), rw.next_run_at, rw.work_key)
       > ($4::smallint, $5::smallint, $6::timestamptz, $7::timestamptz, $8::text))
ORDER BY rw.priority, rw.operation_rank, rw.last_claimed_at NULLS FIRST, rw.next_run_at, rw.work_key
LIMIT $9`;

const WORKS_TOTAL_SQL = `
SELECT count(*)::int AS total FROM public.importer_lite_ready_works rw
LEFT JOIN public.works w ON rw.work_key ~ '^work:[0-9a-f-]{36}$' AND w.id = substring(rw.work_key from 6)::uuid
WHERE ($1::smallint IS NULL OR rw.priority = $1) AND ${WORK_MATCH}`;

// Chapter jobs of the listed works by state, with the latest error (URLs removed) so a failing work shows why.
const WORK_STATES_SQL = `
SELECT work_key, json_object_agg(state, n) AS states, max(last_reason) AS last_reason FROM (
  SELECT t.work_key, t.state, count(*)::int AS n,
         (array_agg(${SAFE_REASON} ORDER BY t.updated_at DESC) FILTER (WHERE t.reason IS NOT NULL AND t.state IN ('RETRY_WAIT', 'BLOCKED')))[1] AS last_reason
  FROM public.importer_lite_tasks t
  WHERE t.work_key = ANY($1::text[]) AND t.task_type IN ('IMPORT_CHAPTER', 'PUBLISH')
    AND t.state IN ('READY', 'RUNNING', 'RETRY_WAIT', 'BLOCKED')
  GROUP BY 1, 2) s
GROUP BY 1`;

// Mapped sources per work so Próximas Obras shows which sites each work pulls from.
const WORK_SOURCES_SQL = `
SELECT DISTINCT ON (m.work_id, m.source)
       m.work_id, m.source AS id, coalesce(src.name, m.source) AS name,
       CASE WHEN src.base_url ~ '^https://[^\\s"<>]+$' THEN src.base_url END AS home
FROM public.importer_work_mappings m
LEFT JOIN public.importer_sources src ON src.id = m.source
WHERE m.work_id = ANY($1::uuid[])
ORDER BY m.work_id, m.source, m.updated_at DESC`;

// Próximos Capítulos = READY chapter jobs (~310k in production): one keyset page per request, never the set.
// When filtering specifically for STAFF or a specific work, also include CATALOG and RETRY_WAIT non-monitoring tasks
// so Staff requests in catalog discovery stay visible in the queue.
const CHAPTER_ORDER = {
  prioridade: { cols: ['t.priority', 't.next_run_at', 't.id'], types: ['smallint', 'timestamptz', 'uuid'] },
  criado: { cols: ['t.created_at', 't.id'], types: ['timestamptz', 'uuid'] },
  vencimento: { cols: ['t.next_run_at', 't.id'], types: ['timestamptz', 'uuid'] },
} as const;

const CHAPTER_FILTER = `
FROM public.importer_lite_tasks t
WHERE (
  (t.state = 'READY' AND t.task_type IN ('IMPORT_CHAPTER', 'PUBLISH'))
  OR (($1::smallint = 1 OR $2::text IS NOT NULL)
      AND t.state IN ('READY', 'RETRY_WAIT', 'RUNNING')
      AND t.monitoring = false
      AND t.task_type IN ('IMPORT_CHAPTER', 'PUBLISH', 'CATALOG')
      AND NOT (t.payload ? 'metadataEnrichmentVersion')
      AND coalesce(t.reason, '') <> 'PAUSED_FOR_V7_CODE_AUDIT')
)
  AND ($1::smallint IS NULL OR t.priority = $1)
  AND ($2::text IS NULL OR t.work_id IN (SELECT w2.id FROM public.works w2 WHERE w2.id::text = $2 OR w2.title ILIKE $3 ESCAPE '\\'
       OR array_to_string(w2.aliases, ' ') ILIKE $3 ESCAPE '\\'))
  AND ($4::numeric IS NULL OR CASE WHEN t.payload->>'displayNumber' ~ '^[0-9]+(\\.[0-9]+)?$' THEN (t.payload->>'displayNumber')::numeric END = $4)
  AND ($5::text IS NULL OR lower(t.payload->>'displayNumber') = lower($5))`;

function chaptersSql(ordem: keyof typeof CHAPTER_ORDER, withCursor: boolean) {
  const o = CHAPTER_ORDER[ordem];
  const keyset = withCursor
    ? `AND (${o.cols.join(', ')}) > (${o.types.map((ty, i) => `$${6 + i}::${ty}`).join(', ')})`
    : '';
  return `
SELECT t.id, t.task_type, t.state, t.priority, t.next_run_at, t.created_at, t.attempts, t.chapter_key, t.work_id,
       ${US('t.next_run_at')} AS k_next, ${US('t.created_at')} AS k_created,
       w.title AS work_title, w.slug AS work_slug, t.payload->>'displayNumber' AS chapter_number,
       coalesce(t.checkpoint->>'selectedSource', t.payload->>'source', cs_fb.source) AS source,
       coalesce(cs_exact.source_chapter_id, cs_fb.source_chapter_id) AS source_chapter_id,
       src.name AS source_name,
       CASE WHEN src.base_url ~ '^https://[^\\s"<>]+$' THEN src.base_url END AS source_home
FROM (SELECT t.* ${CHAPTER_FILTER} ${keyset} ORDER BY ${o.cols.join(', ')} LIMIT $${withCursor ? 6 + o.cols.length : 6}) t
LEFT JOIN public.works w ON w.id = t.work_id
LEFT JOIN LATERAL (
  SELECT cs.source, cs.source_chapter_id
  FROM public.importer_lite_chapter_sources cs
  WHERE coalesce(t.checkpoint->>'selectedSource', t.payload->>'source') IS NULL
    AND t.work_id IS NOT NULL
    AND t.chapter_key IS NOT NULL
    AND cs.work_id = t.work_id
    AND cs.canonical_chapter_key = t.chapter_key
  ORDER BY cs.confirmed DESC, cs.source_rank ASC
  LIMIT 1
) cs_fb ON true
LEFT JOIN public.importer_sources src ON src.id = coalesce(t.checkpoint->>'selectedSource', t.payload->>'source', cs_fb.source)
LEFT JOIN LATERAL (SELECT cs.source_chapter_id FROM public.importer_lite_chapter_sources cs
  WHERE cs.work_id = t.work_id AND cs.canonical_chapter_key = t.chapter_key AND cs.source = src.id LIMIT 1) cs_exact ON true
ORDER BY ${o.cols.join(', ')}`;
}

export const GET = async ({ locals, platform, url }: any) => {
  if (!locals.user || !ALLOWED.includes(locals.role || '')) {
    return json({ error: 'Seu cargo não tem acesso à fila do Importer.' }, { status: 403 });
  }
  const p = upcomingParams(url.searchParams);
  if ('error' in p) return json({ error: p.error }, { status: 400 });
  const env = platform?.env;
  const c = p.cursor;
  try {
    const cacheKey = `proximos:${url.searchParams.toString()}`;
    const payload = await withSingleFlightCache(adminAuxPanelCache, adminAuxPanelFlights, cacheKey, 10_000, async () => {
      if (p.vista === 'obras') {
        const filters = [p.prioridade, p.obra, p.obraLike];
        const [{ rows }, { rows: totalRows }] = await Promise.all([
          executeYugabyteSql(WORKS_SQL, [...filters, ...(c ?? [null, null, null, null, null]), UPCOMING_PAGE + 1], env),
          executeYugabyteSql(WORKS_TOTAL_SQL, filters, env),
        ]);
        const more = rows.length > UPCOMING_PAGE;
        const page = more ? rows.slice(0, UPCOMING_PAGE) : rows;
        const workIds = [...new Set(page.map((r: any) => r.work_id).filter(Boolean))];
        const [statesRes, sourcesRes] = page.length
          ? await Promise.all([
              executeYugabyteSql(WORK_STATES_SQL, [page.map((r: any) => r.work_key)], env),
              workIds.length ? executeYugabyteSql(WORK_SOURCES_SQL, [workIds], env) : Promise.resolve({ rows: [] }),
            ])
          : [{ rows: [] }, { rows: [] }];
        const byKey = new Map(statesRes.rows.map((s: any) => [s.work_key, s]));
        const sourcesByWork = new Map<string, any[]>();
        for (const s of sourcesRes.rows as any[]) {
          const list = sourcesByWork.get(s.work_id) || [];
          list.push({ id: s.id, name: s.name, home: s.home || null });
          sourcesByWork.set(s.work_id, list);
        }
        const last: any = page[page.length - 1];
        return {
          vista: 'obras',
          computedAt: new Date().toISOString(),
          total: totalRows[0]?.total ?? 0,
          items: page.map((r: any) => ({
            work_key: r.work_key,
            work_id: r.work_id,
            title: r.title,
            slug: r.slug,
            priority: priorityName(r.priority),
            stage: r.operation_rank === 0 ? 'publicar' : 'importar',
            next_run_at: r.next_run_at,
            last_claimed_at: r.last_claimed_at,
            states: (byKey.get(r.work_key) as any)?.states || {},
            last_error: (byKey.get(r.work_key) as any)?.last_reason || null,
            sources: r.work_id ? (sourcesByWork.get(r.work_id) || []) : [],
          })),
          next: more && last
            ? encodeCursor([last.priority, last.operation_rank, last.k_claimed, last.k_next, last.work_key])
            : null,
        };
      }

      const ordem = p.ordem as keyof typeof CHAPTER_ORDER;
      const filters = [p.prioridade, p.obra, p.obraLike, p.capNum, p.capText];
      const sql = chaptersSql(ordem, Boolean(c));
      const [{ rows }, { rows: totalRows }] = await Promise.all([
        executeYugabyteSql(sql, [...filters, ...(c ?? []), UPCOMING_PAGE + 1], env),
        // Capped count: an exact count of 600k rows on every page turn would cost more than the page itself.
        executeYugabyteSql(`SELECT count(*)::int AS total FROM (SELECT 1 ${CHAPTER_FILTER} LIMIT 100001) x`, filters, env),
      ]);
      const more = rows.length > UPCOMING_PAGE;
      const page = more ? rows.slice(0, UPCOMING_PAGE) : rows;
      const last: any = page[page.length - 1];
      const total = totalRows[0]?.total ?? 0;
      return {
        vista: 'capitulos',
        ordem,
        computedAt: new Date().toISOString(),
        total: Math.min(total, 100000),
        totalCapped: total > 100000,
        items: page.map((r: any) => ({ ...r, priority: priorityName(r.priority) })),
        next: more && last
          ? encodeCursor(ordem === 'prioridade' ? [last.priority, last.k_next, last.id]
              : ordem === 'criado' ? [last.k_created, last.id] : [last.k_next, last.id])
          : null,
      };
    });
    return json(payload);
  } catch (e: any) {
    console.error('[IMPORTER_UPCOMING_FAIL]', e?.message || e);
    return json({ error: 'Falha ao consultar a fila do Importer.' }, { status: 500 });
  }
};
