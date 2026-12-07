import { json } from '@sveltejs/kit';
import { executePostgresSql } from '$lib/server/postgres';
import { adminAuxPanelCache, adminAuxPanelFlights, withSingleFlightCache } from '$lib/server/admin-cache';
import { SITE_STAFF_ROLES } from '$lib/role-labels';
import { THROUGHPUT_WINDOWS, summarizeThroughput } from '$lib/importer-throughput';

const ALLOWED: readonly string[] = SITE_STAFF_ROLES;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// M15 Cap/min: canonical publications (chapters, origin importer) per bucket using a bounded hash join over
// recently completed chapter tasks instead of 125k correlated LATERAL lookups.
const SQL = `WITH bounds AS (SELECT date_bin($2::interval, now(), 'epoch'::timestamptz) + $2::interval AS stop, now() - $1::interval AS start),
buckets AS (SELECT b FROM bounds, generate_series(date_bin($2::interval, bounds.start, 'epoch'::timestamptz), bounds.stop - $2::interval, $2::interval) b),
pub AS (
  SELECT c.id, c.work_id, c.canonical_chapter_key, c.published_at
  FROM public.chapters c, bounds
  WHERE c.published_at >= bounds.start AND c.published_at <= now() AND lower(c.origin) = 'importer' AND ($3::uuid IS NULL OR c.work_id = $3)
),
m AS (
  SELECT p.*, dt.id AS task_id, dt.priority, dt.source, dt.done_at
  FROM pub p
  LEFT JOIN LATERAL (
    SELECT t.id, t.priority, t.checkpoint->>'selectedSource' AS source, t.updated_at AS done_at
    FROM public.importer_lite_tasks t
    WHERE t.work_id = p.work_id
      AND t.chapter_key = p.canonical_chapter_key
      AND t.state = 'DONE'
      AND t.task_type = 'IMPORT_CHAPTER'
    ORDER BY t.updated_at DESC
    LIMIT 1
  ) dt ON true
),
sample_tasks AS (
  SELECT task_id, done_at
  FROM m
  WHERE task_id IS NOT NULL
  ORDER BY published_at DESC
  LIMIT 500
),
upload_mins AS (
  SELECT u.task_id, min(u.created_at) AS first_upload_at
  FROM public.importer_lite_uploads u
  WHERE u.task_id IN (SELECT task_id FROM sample_tasks)
  GROUP BY u.task_id
),
dur AS (
  SELECT extract(epoch FROM s.done_at - um.first_upload_at) AS sec
  FROM sample_tasks s
  JOIN upload_mins um ON um.task_id = s.task_id
)
SELECT
  (SELECT count(*)::int FROM pub WHERE published_at >= now() - interval '5 minutes') AS recent5,
  (SELECT coalesce(json_agg(json_build_object('at', b.b, 'n', coalesce(x.n, 0)) ORDER BY b.b), '[]')
     FROM buckets b LEFT JOIN (SELECT date_bin($2::interval, published_at, 'epoch'::timestamptz) AS b, count(*)::int AS n FROM m GROUP BY 1) x ON x.b = b.b) AS series,
  (SELECT count(*)::int FROM m) AS published,
  (SELECT coalesce(json_agg(s ORDER BY s.n DESC), '[]') FROM (SELECT coalesce(source, '(sem tarefa registrada)') AS source, count(*)::int AS n FROM m GROUP BY 1) s) AS by_source,
  (SELECT coalesce(json_agg(s ORDER BY s.p NULLS LAST), '[]') FROM (SELECT priority AS p, count(*)::int AS n FROM m GROUP BY 1) s) AS by_priority,
  (SELECT coalesce(json_agg(s ORDER BY s.n DESC), '[]') FROM (
     SELECT m.work_id, w.title, count(*)::int AS n FROM m LEFT JOIN public.works w ON w.id = m.work_id GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 20) s) AS by_work,
  (SELECT json_build_object('n', count(*), 'matched', (SELECT count(*) FROM m WHERE task_id IS NOT NULL),
     'p', percentile_cont(array[0.5, 0.95, 0.99]) WITHIN GROUP (ORDER BY sec)) FROM dur WHERE sec >= 0) AS durations,
  CASE
    WHEN EXISTS (SELECT 1 FROM pub WHERE published_at >= now() - interval '5 minutes' LIMIT 1) THEN 1
    WHEN EXISTS (
      SELECT 1 FROM public.importer_lite_tasks
      WHERE task_type = 'IMPORT_CHAPTER' AND state = 'READY' AND next_run_at <= now()
        AND ($3::uuid IS NULL OR work_id = $3)
      LIMIT 1
    ) THEN 1
    ELSE 0
  END AS ready_due,
  (SELECT max(published_at) FROM public.chapters WHERE lower(origin) = 'importer' AND published_at <= now()
     AND ($3::uuid IS NULL OR work_id = $3)) AS last_published_at,
  now() AS computed_at`;

export const GET = async ({ locals, platform, url }: any) => {
  if (!locals.user || !ALLOWED.includes(locals.role || '')) {
    return json({ error: 'Seu cargo não tem acesso às métricas do Importer.' }, { status: 403 });
  }
  const key = url.searchParams.get('janela') || '1h';
  const win = THROUGHPUT_WINDOWS[key as keyof typeof THROUGHPUT_WINDOWS];
  if (!win) return json({ error: 'Janela inválida. Use 1h, 6h, 24h ou 7d.' }, { status: 400 });
  const obra = url.searchParams.get('obra') || null;
  if (obra && !UUID.test(obra)) return json({ error: 'Obra inválida.' }, { status: 400 });
  try {
    // 30 s single-flight cache so auto-refresh and warmer keep sub-millisecond reads without DB churn
    const payload = await withSingleFlightCache(adminAuxPanelCache, adminAuxPanelFlights, `vazao:${key}|${obra}`, 30_000, async () => {
      const { rows } = await executePostgresSql(SQL, [win.interval, win.step, obra], platform?.env);
      return summarizeThroughput(key as keyof typeof THROUGHPUT_WINDOWS, rows[0] || {});
    });
    return json(payload);
  } catch (e: any) {
    console.error('[IMPORTER_THROUGHPUT_FAIL]', e?.message || e);
    return json({ error: 'Falha ao calcular a vazão do Importer. Tente novamente.' }, { status: 500 });
  }
};
