import { json } from '@sveltejs/kit';
import { executePostgresSql } from '$lib/server/postgres';
import { adminAuxPanelCache, adminAuxPanelFlights, withSingleFlightCache } from '$lib/server/admin-cache';
import { SITE_STAFF_ROLES } from '$lib/role-labels';
import { ERROR_TASK_SQL, PATTERN_SQL, RATE_LIMIT_SQL, UNSAFE_REASON_SQL, retryBlocker, errorKind } from '$lib/importer-errors';

const ALLOWED: readonly string[] = SITE_STAFF_ROLES;
const PAGE = 50;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// M14 Erros: every Importer V3 task in error (ERROR_TASK_SQL), newest first, keyset-paged. A task whose chapter is
// already published (by another task or source) is resolved and leaves the list; its count is reported instead.
// Grouping by normalised reason runs in ~130 ms over the ~12k error rows of production (2026-12-04).
const FILTERED = `
WITH raw_e AS (
  SELECT t.id, t.task_type, t.state, t.attempts, t.max_attempts, t.reason, t.next_run_at, t.updated_at, t.created_at,
         t.work_id, t.chapter_key, t.payload->>'displayNumber' AS chapter_number,
         coalesce(t.payload->>'source', t.checkpoint->>'rateLimitedSource', t.checkpoint->>'lastFailedSource', t.checkpoint->>'selectedSource') AS explicit_source,
         t.checkpoint->>'rateLimitedUntil' AS rate_limited_until,
         t.checkpoint->'coolingSources' AS cooling_sources,
         ${PATTERN_SQL} AS pattern,
         CASE WHEN ${RATE_LIMIT_SQL} THEN 'limite' WHEN t.state = 'BLOCKED' THEN 'permanente' ELSE 'transitorio' END AS kind,
         ${UNSAFE_REASON_SQL} AS unsafe,
         (t.task_type = 'IMPORT_CHAPTER' AND t.work_id IS NOT NULL AND t.chapter_key IS NOT NULL AND EXISTS (
            SELECT 1 FROM public.chapters c
            WHERE c.work_id = t.work_id
              AND c.canonical_chapter_key = t.chapter_key
              AND c.published_at IS NOT NULL
              AND EXISTS (SELECT 1 FROM public.pages p WHERE p.chapter_id = c.id))) AS resolved
  FROM public.importer_lite_tasks t
  WHERE ${ERROR_TASK_SQL}
), e_unresolved AS (
  SELECT t.id, t.task_type, t.state, t.attempts, t.max_attempts, t.reason, t.next_run_at, t.updated_at, t.created_at,
         t.work_id, t.chapter_number,
         coalesce(t.explicit_source, cs_fb.source) AS source,
         t.rate_limited_until, t.cooling_sources, t.pattern, t.kind, t.unsafe
  FROM raw_e t
  LEFT JOIN LATERAL (
    SELECT cs.source
    FROM public.importer_lite_chapter_sources cs
    WHERE t.explicit_source IS NULL
      AND t.work_id IS NOT NULL
      AND t.chapter_key IS NOT NULL
      AND cs.work_id = t.work_id
      AND cs.canonical_chapter_key = t.chapter_key
    ORDER BY cs.confirmed DESC, cs.source_rank ASC
    LIMIT 1
  ) cs_fb ON true
  WHERE NOT t.resolved
), base AS (
  SELECT * FROM e_unresolved
  WHERE ($1::text IS NULL OR state = $1)
    AND ($2::text IS NULL OR kind = $2)
    AND ($3::text IS NULL OR source = $3)
), f AS (
  SELECT * FROM base
  WHERE ($4::text IS NULL OR pattern = $4)
), paged_f AS (
  SELECT * FROM f
  WHERE ($5::timestamptz IS NULL OR (updated_at, id) < ($5::timestamptz, $6::uuid))
  ORDER BY updated_at DESC, id DESC
  LIMIT ${PAGE + 1}
)`;

const SQL = `${FILTERED}
SELECT
  (SELECT count(*)::int FROM raw_e WHERE resolved) AS resolved,
  (SELECT count(*)::int FROM public.importer_lite_tasks WHERE state IN ('READY', 'RUNNING') AND monitoring = false AND (checkpoint ? 'manualRecoveryRunId' OR checkpoint ? 'recoveryAttempts')) AS recovery_in_flight,
  (SELECT json_build_object('total', count(*), 'blocked', count(*) FILTER (WHERE state = 'BLOCKED'),
     'retry', count(*) FILTER (WHERE state = 'RETRY_WAIT'), 'limite', count(*) FILTER (WHERE kind = 'limite'),
     'unsafe', count(*) FILTER (WHERE unsafe)) FROM f) AS totals,
  (SELECT coalesce(json_agg(g ORDER BY g.n DESC), '[]') FROM (
     SELECT pattern, kind, count(*)::int AS n, count(DISTINCT source)::int AS sources FROM base GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 30) g) AS groups,
  (SELECT coalesce(json_agg(s ORDER BY s.n DESC), '[]') FROM (
     SELECT coalesce(source, '(sem fonte fixa)') AS source, count(*)::int AS n FROM e_unresolved GROUP BY 1) s) AS sources,
  (SELECT coalesce(json_agg(p ORDER BY p.updated_at DESC, p.id DESC), '[]') FROM (
     SELECT f.id, f.task_type, f.state, f.attempts, f.max_attempts, f.reason, f.next_run_at, f.updated_at, f.created_at,
            f.work_id, w.title AS work_title, w.slug AS work_slug, f.chapter_number, f.source,
            src.name AS source_name,
            CASE WHEN src.base_url ~ '^https://[^\\s"<>]+$' THEN src.base_url END AS source_home,
            f.rate_limited_until, f.cooling_sources, f.pattern, f.kind,
            greatest(src.cooldown_until, h.cooldown_until) AS source_waiting_until
     FROM paged_f f
     LEFT JOIN public.works w ON w.id = f.work_id
     LEFT JOIN public.importer_sources src ON src.id = f.source
     LEFT JOIN public.importer_lite_source_health h ON h.source = f.source
     ORDER BY f.updated_at DESC, f.id DESC) p) AS items,
  now() AS computed_at`;

const pick = (url: URL, key: string, allowed?: readonly string[]) => {
  const v = url.searchParams.get(key)?.trim() || null;
  if (v && allowed && !allowed.includes(v)) throw new Error(`Filtro inválido: ${key}.`);
  if (v && v.length > 200) throw new Error(`Filtro longo demais: ${key}.`);
  return v;
};

export const GET = async ({ locals, platform, url }: any) => {
  if (!locals.user || !ALLOWED.includes(locals.role || '')) {
    return json({ error: 'Seu cargo não tem acesso aos erros do Importer.' }, { status: 403 });
  }
  let params: unknown[];
  try {
    const cursor = pick(url, 'depois');
    const [at, id] = cursor ? cursor.split('|') : [null, null];
    if (cursor && (!id || !UUID.test(id) || Number.isNaN(Date.parse(at || '')))) throw new Error('Página inválida.');
    params = [
      pick(url, 'estado', ['RETRY_WAIT', 'BLOCKED']),
      pick(url, 'tipo', ['transitorio', 'permanente', 'limite']),
      pick(url, 'fonte'),
      pick(url, 'padrao'),
      at,
      id,
    ];
  } catch (e: any) {
    return json({ error: e.message }, { status: 400 });
  }
  try {
    const cacheKey = `erros:${params.map((v) => v ?? '').join('|')}`;
    const payload = await withSingleFlightCache(adminAuxPanelCache, adminAuxPanelFlights, cacheKey, 12_000, async () => {
      const { rows } = await executePostgresSql(SQL, params, platform?.env);
      const row = rows[0] || {};
      const nowMs = Date.now();
      const all = (row.items || []) as any[];
      const items = all.slice(0, PAGE).map((t) => ({
        ...t,
        kind: errorKind(t),
        blocker: retryBlocker(t, t.source_waiting_until, nowMs),
      }));
      const last = items.at(-1);
      return {
        computedAt: row.computed_at,
        resolved: row.resolved ?? 0,
        recovery_in_flight: row.recovery_in_flight ?? 0,
        totals: row.totals,
        groups: row.groups,
        sources: row.sources,
        items,
        next: all.length > PAGE && last ? `${new Date(last.updated_at).toISOString()}|${last.id}` : null,
      };
    });
    return json(payload);
  } catch (e: any) {
    console.error('[IMPORTER_ERRORS_FAIL]', e?.message || e);
    return json({ error: 'Falha ao consultar os erros do Importer. Tente novamente.' }, { status: 500 });
  }
};
