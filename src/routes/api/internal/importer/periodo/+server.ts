import { json } from '@sveltejs/kit';
import { executePostgresSql } from '$lib/server/postgres';
import { withSingleFlightCache } from '$lib/server/admin-cache';
import { SITE_STAFF_ROLES } from '$lib/role-labels';

const ALLOWED: readonly string[] = SITE_STAFF_ROLES;
const store = new Map();
const flights = new Map();

// M11 period filter: one window drives the series and every number shown with it.
// Empty buckets are real zeros (generate_series), so an idle hour is not hidden or interpolated.
const PERIODS = {
  '1h': { interval: '1 hour', step: '5 minutes', label: 'última hora (barras de 5 min)' },
  '24h': { interval: '24 hours', step: '1 hour', label: 'últimas 24 h (barras de 1 h)' },
  '7d': { interval: '7 days', step: '1 day', label: 'últimos 7 dias (barras de 1 dia)' },
} as const;

const SQL = `
WITH bounds AS (SELECT date_bin($2::interval, now(), 'epoch'::timestamptz) + $2::interval AS stop, now() - $1::interval AS start),
buckets AS (
  SELECT b FROM bounds, generate_series(date_bin($2::interval, bounds.start, 'epoch'::timestamptz), bounds.stop - $2::interval, $2::interval) b
),
pub AS (
  SELECT date_bin($2::interval, published_at, 'epoch'::timestamptz) AS b, count(*)::int AS n
  FROM public.chapters, bounds
  WHERE published_at >= bounds.start AND lower(origin) = 'importer'
  GROUP BY 1
)
SELECT
  (SELECT coalesce(json_agg(json_build_object('at', buckets.b, 'n', coalesce(pub.n, 0)) ORDER BY buckets.b), '[]')
     FROM buckets LEFT JOIN pub ON pub.b = buckets.b) AS series,
  (SELECT coalesce(sum(n), 0)::int FROM pub) AS published,
  (SELECT json_build_object(
     'done', count(*) FILTER (WHERE state = 'DONE'),
     -- B-093: monitoring CATALOG tasks wait in RETRY_WAIT with no reason as their schedule; only failures count
     'retry', count(*) FILTER (WHERE state = 'RETRY_WAIT' AND (reason IS NOT NULL OR attempts > 0)),
     'blocked', count(*) FILTER (WHERE state = 'BLOCKED'))
   FROM public.importer_lite_tasks, bounds WHERE updated_at >= bounds.start) AS tasks`;

export const GET = async ({ locals, platform, url }: any) => {
  if (!locals.user || !ALLOWED.includes(locals.role || '')) {
    return json({ error: 'Seu cargo não tem acesso às métricas do Importer.' }, { status: 403 });
  }
  const key = url.searchParams.get('janela') || '24h';
  const period = PERIODS[key as keyof typeof PERIODS];
  if (!period) return json({ error: 'Janela inválida. Use 1h, 24h ou 7d.' }, { status: 400 });
  try {
    const payload = await withSingleFlightCache(store, flights, key, 60_000, async () => {
      const { rows } = await executePostgresSql(SQL, [period.interval, period.step], platform?.env);
      const row = rows[0] || {};
      const minutes = key === '1h' ? 60 : key === '24h' ? 1440 : 10080;
      return {
        janela: key,
        label: period.label,
        computedAt: new Date().toISOString(),
        series: row.series || [],
        published: Number(row.published || 0),
        perMinute: Math.round((Number(row.published || 0) / minutes) * 100) / 100,
        tasks: row.tasks || { done: 0, retry: 0, blocked: 0 },
      };
    });
    return json(payload);
  } catch (e: any) {
    console.error('[IMPORTER_PERIOD_FAIL]', e?.message || e);
    return json({ error: 'Falha ao calcular o período' }, { status: 500 });
  }
};
