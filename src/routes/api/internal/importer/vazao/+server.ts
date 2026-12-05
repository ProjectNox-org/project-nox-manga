import { json } from '@sveltejs/kit';
import { executeYugabyteSql } from '$lib/server/yugabyte';
import { withSingleFlightCache } from '$lib/server/admin-cache';
import { SITE_STAFF_ROLES } from '$lib/role-labels';
import { THROUGHPUT_WINDOWS, summarizeThroughput } from '$lib/importer-throughput';

const ALLOWED: readonly string[] = SITE_STAFF_ROLES;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const store = new Map();
const flights = new Map();

// M15 Cap/min: canonical publications (chapters, origin importer) per bucket, each chapter counted once (chapters is
// unique on work + canonical key; several DONE tasks for one chapter pick the latest). Source and priority come from
// that task, so their totals add up to the global count, with "(sem tarefa registrada)" for the rest. Durations: first
// page upload to task completion, over the 5,000 most recent published chapters of the window.
// Production read-only, 2026-12-04: 1.2 s for 7 days (124,756 chapters).
const SQL = `WITH bounds AS (SELECT date_bin($2::interval, now(), 'epoch'::timestamptz) + $2::interval AS stop, now() - $1::interval AS start),
buckets AS (SELECT b FROM bounds, generate_series(date_bin($2::interval, bounds.start, 'epoch'::timestamptz), bounds.stop - $2::interval, $2::interval) b),
pub AS (
  SELECT c.id, c.work_id, c.canonical_chapter_key, c.published_at
  FROM public.chapters c, bounds
  WHERE c.published_at >= bounds.start AND c.published_at <= now() AND lower(c.origin) = 'importer' AND ($3::uuid IS NULL OR c.work_id = $3)
),
m AS (
  SELECT p.*, t.id AS task_id, t.priority, t.checkpoint->>'selectedSource' AS source, t.updated_at AS done_at
  FROM pub p
  LEFT JOIN LATERAL (
    SELECT t.id, t.priority, t.checkpoint, t.updated_at FROM public.importer_lite_tasks t
    WHERE t.task_type = 'IMPORT_CHAPTER' AND t.state = 'DONE' AND t.work_id = p.work_id AND t.chapter_key = p.canonical_chapter_key
    ORDER BY t.updated_at DESC LIMIT 1
  ) t ON true
),
dur AS (
  SELECT extract(epoch FROM s.done_at - (SELECT min(u.created_at) FROM public.importer_lite_uploads u WHERE u.task_id = s.task_id)) AS sec
  FROM (SELECT task_id, done_at FROM m WHERE task_id IS NOT NULL ORDER BY published_at DESC LIMIT 5000) s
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
  (SELECT count(*)::int FROM public.importer_lite_tasks WHERE task_type = 'IMPORT_CHAPTER' AND state = 'READY' AND next_run_at <= now()
     AND ($3::uuid IS NULL OR work_id = $3)) AS ready_due,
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
    // 15 s: a fresh tick on each auto refresh (30 s) without re-running the 7-day query for every open tab
    const payload = await withSingleFlightCache(store, flights, `${key}|${obra}`, 15_000, async () => {
      const { rows } = await executeYugabyteSql(SQL, [win.interval, win.step, obra], platform?.env);
      return summarizeThroughput(key as keyof typeof THROUGHPUT_WINDOWS, rows[0] || {});
    });
    return json(payload);
  } catch (e: any) {
    console.error('[IMPORTER_THROUGHPUT_FAIL]', e?.message || e);
    return json({ error: 'Falha ao calcular a vazão do Importer. Tente novamente.' }, { status: 500 });
  }
};
