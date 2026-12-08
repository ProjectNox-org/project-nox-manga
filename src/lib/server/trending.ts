import { normalizeHomeMode, type HomeMode } from '$lib/adult-classification';
import { workModeSql } from '$lib/server/adult-classification';
import { executePostgresSql, resolveWorksHasAdultTagFlag } from './postgres';

export type TrendingPeriod = 'week' | 'rising' | 'month' | 'total';

const TRENDING_TTL_MS = 5 * 60 * 1000;
const MAX_FLIGHT_AGE_MS = 8_000;

function trendingColumns(mode: HomeMode): string {
  const isAdultLiteral = mode === 'ADULT' ? 'true' : 'false';
  return `
  w.id, w.slug, w.title, w.author, w.kind, w.status, w.featured, w.cover_id,
  w.content_rating, w.age_rating, w.views_total,
  ${isAdultLiteral} AS is_adult
`;
}

// Uma linha de chapter_views = uma visualizacao unica de leitor+capitulo.
// Em producao chapter_views possui work_id indexado (idx_chapter_views_viewed_at_work),
// evitando JOIN chapters; em schemas minimos de teste cai com seguranca para JOIN chapters.
const viewsCte = (fromDays: number, toDays: number) =>
  chapterViewsHasWorkId
    ? `
  SELECT cv.work_id, count(*)::int AS views
    FROM chapter_views cv
   WHERE cv.viewed_at >= now() - interval '${fromDays} days'
     AND cv.viewed_at <  now() - interval '${toDays} days'
   GROUP BY cv.work_id
`
    : `
  SELECT c.work_id, count(*)::int AS views
    FROM chapter_views cv
    JOIN chapters c ON c.id = cv.chapter_id
   WHERE cv.viewed_at >= now() - interval '${fromDays} days'
     AND cv.viewed_at <  now() - interval '${toDays} days'
   GROUP BY c.work_id
`;

function periodSql(
  period: TrendingPeriod,
  limit: number,
  offset: number,
  mode: HomeMode,
  useFlag: boolean
): string {
  const modeFilter = workModeSql(mode, 'w', useFlag);
  const cols = trendingColumns(mode);
  if (period === 'rising') {
    return `
      WITH cur AS (${viewsCte(7, 0)}),
           prev AS (${viewsCte(14, 7)}),
           agg AS (
             SELECT ${cols},
                    COALESCE(cur.views, 0)::int AS period_views,
                    COALESCE(prev.views, 0)::int AS previous_views
               FROM works w
               LEFT JOIN cur ON cur.work_id = w.id
               LEFT JOIN prev ON prev.work_id = w.id
              WHERE w.published = true
                AND ${modeFilter}
           )
      SELECT *, (period_views - previous_views)::int AS growth,
             CASE WHEN previous_views > 0
                  THEN round((period_views - previous_views) * 100.0 / previous_views)
                  ELSE NULL END AS growth_pct
        FROM agg
       WHERE period_views >= 3
       ORDER BY growth DESC,
                CASE WHEN previous_views > 0
                     THEN (period_views::numeric / previous_views)
                     ELSE period_views END DESC,
                period_views DESC, views_total DESC, id
       LIMIT ${limit} OFFSET ${offset};
    `;
  }
  if (period === 'total') {
    return `
      SELECT ${cols}, w.views_total::int AS period_views
        FROM works w
       WHERE w.published = true
         AND ${modeFilter}
       ORDER BY w.views_total DESC, w.id
       LIMIT ${limit} OFFSET ${offset};
    `;
  }
  const days = period === 'month' ? 30 : 7;
  return `
    WITH cur AS (${viewsCte(days, 0)})
    SELECT ${cols}, COALESCE(cur.views, 0)::int AS period_views
      FROM works w
      LEFT JOIN cur ON cur.work_id = w.id
     WHERE w.published = true
       AND ${modeFilter}
     ORDER BY COALESCE(cur.views, 0) DESC, w.views_total DESC, w.id
     LIMIT ${limit} OFFSET ${offset};
  `;
}

type CacheEntry = { at: number; works: any[] };
const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, { promise: Promise<any[]>; startedAt: number }>();
let chapterViewsHasWorkId = true;

function isMissingWorkIdColumnError(err: any): boolean {
  const code = String(err?.code || '');
  const msg = String(err?.message || '');
  return code === '42703' && /work_id/i.test(msg);
}

export async function getTrendingWorks(
  platformEnv: any,
  period: TrendingPeriod,
  opts: { limit?: number; offset?: number; mode?: HomeMode } = {}
): Promise<any[]> {
  const mode = normalizeHomeMode(opts.mode);
  const limit = Math.min(60, Math.max(1, Number(opts.limit) || 24));
  const offset = Math.min(10_000, Math.max(0, Number(opts.offset) || 0));
  const key = `${mode}:${period}:${limit}:${offset}`;
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && now - hit.at < TRENDING_TTL_MS) return hit.works;

  const existingFlight = inFlight.get(key);
  if (existingFlight && now - existingFlight.startedAt < MAX_FLIGHT_AGE_MS) {
    return existingFlight.promise;
  }

  const flight = (async () => {
    try {
      const useFlag = await resolveWorksHasAdultTagFlag(platformEnv);
      let res;
      try {
        res = await executePostgresSql<any>(
          periodSql(period, limit, offset, mode, useFlag),
          [],
          platformEnv
        );
      } catch (err: any) {
        if (chapterViewsHasWorkId && isMissingWorkIdColumnError(err)) {
          chapterViewsHasWorkId = false;
          res = await executePostgresSql<any>(
            periodSql(period, limit, offset, mode, useFlag),
            [],
            platformEnv
          );
        } else {
          throw err;
        }
      }
      const works = res.rows || [];
      if (works.length > 0) cache.set(key, { at: Date.now(), works });
      return works;
    } catch (err: any) {
      console.warn('[TRENDING_WARN]', mode, period, err?.message || err);
      return hit?.works ?? [];
    } finally {
      if (inFlight.get(key)?.promise === flight) {
        inFlight.delete(key);
      }
    }
  })();
  inFlight.set(key, { promise: flight, startedAt: now });
  return flight;
}

export function invalidateTrendingCache(): void {
  cache.clear();
  inFlight.clear();
}
