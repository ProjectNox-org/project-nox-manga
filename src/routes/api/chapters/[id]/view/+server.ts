import { json } from '@sveltejs/kit';
import { executePostgresSql, withPostgresReadSession, invalidatePostgresLkgPrefix } from '$lib/server/postgres';
import { invalidateHomePublicCache } from '$lib/server/home-cache';
import { invalidateTrendingCache } from '$lib/server/trending';
import { normalizeChapterUuid } from '$lib/chapter-identity';

async function hashString(str: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(str);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}


let postgresViewsTableEnsured = false;
async function ensurePostgresViewsTable(platformEnv?: any) {
  if (postgresViewsTableEnsured) return;
  try {
    await executePostgresSql(
      `CREATE TABLE IF NOT EXISTS public.chapter_views (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        chapter_id uuid NOT NULL,
        work_id uuid NOT NULL,
        user_id uuid,
        anonymous_hash text,
        origin text NOT NULL DEFAULT 'WEB',
        viewed_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_chapter_views_chap_user ON public.chapter_views(chapter_id, user_id, viewed_at);
      CREATE INDEX IF NOT EXISTS idx_chapter_views_chap_anon ON public.chapter_views(chapter_id, anonymous_hash, viewed_at);`,
      [],
      platformEnv
    );
    postgresViewsTableEnsured = true;
  } catch (err: any) {
    console.warn('[POSTGRES_VIEWS_TABLE_ENSURE]', err?.message || err);
  }
}

export const POST = async ({ params, locals, request, getClientAddress: _getClientAddress, platform, cookies }: any) => {
  const chapterId = normalizeChapterUuid(params.id);
  if (!chapterId) {
    return json({ counted: false, error: 'Capítulo inválido' }, { status: 400 });
  }

  const userId = locals.user?.id || null;
  let anonHash: string | null = null;

  if (!userId) {
    try {
      const cookieHeader = request.headers.get('cookie') || '';
      const vidMatch = cookieHeader.match(/(?:^|;\s*)nox-vid=([^;]+)/);
      let visitorId = vidMatch ? decodeURIComponent(vidMatch[1]) : '';
      if (!visitorId) {
        visitorId = crypto.randomUUID();
        cookies.set('nox-vid', visitorId, {
          path: '/',
          httpOnly: true,
          sameSite: 'lax',
          secure: new URL(request.url).protocol === 'https:',
          maxAge: 60 * 60 * 24 * 365
        });
      }
      const ua = request.headers.get('user-agent') || '';
      anonHash = await hashString(`${visitorId}-${ua}`);
    } catch {
      anonHash = 'anonymous-visitor';
    }
  }


  let postgresCounted = false;
  let dbError: string | null = null;
  let row: any = null;
  let workViewsTotal = 0;
  let chapterViewsTotal = 0;

  // 1. Authoritative recording in PostgreSQL 18 in a SINGLE atomic CTE statement (1 round-trip instead of 5)
  try {
    const runSingleRoundTrip = async (sessionEnv: any) =>
      executePostgresSql<{
        chapter_id: string | null;
        recent: boolean | null;
        chapter_views_total: number | null;
        work_views_total: number | null;
      }>(
        `WITH chap AS (
           SELECT id, work_id, views_total
           FROM public.chapters
           WHERE id = $1
             AND published_at IS NOT NULL
           LIMIT 1
         ),
         dedupe AS (
           SELECT EXISTS(
             SELECT 1 FROM public.chapter_views
             WHERE chapter_id = $1
               AND (
                 ($2::uuid IS NOT NULL AND user_id = $2::uuid)
                 OR ($2::uuid IS NULL AND anonymous_hash = $3::text)
               )
           ) AS recent
         ),
         ins AS (
           INSERT INTO public.chapter_views (chapter_id, work_id, user_id, anonymous_hash, origin, viewed_at)
           SELECT chap.id, chap.work_id, $2::uuid, $3::text, 'WEB', now()
           FROM chap, dedupe
           WHERE NOT dedupe.recent
           ON CONFLICT DO NOTHING
           RETURNING chapter_id, work_id
         ),
         up_chap AS (
           UPDATE public.chapters c
           SET views_total = c.views_total + 1
           FROM ins
           WHERE c.id = ins.chapter_id
           RETURNING c.views_total
         ),
         up_work AS (
           UPDATE public.works w
           SET views_total = w.views_total + 1
           FROM ins
           WHERE w.id = ins.work_id
           RETURNING w.views_total
         )
         SELECT
           (SELECT id FROM chap) AS chapter_id,
           (SELECT recent FROM dedupe) AS recent,
           (SELECT views_total FROM up_chap) AS chapter_views_total,
           (SELECT views_total FROM up_work) AS work_views_total;`,
        [chapterId, userId || null, anonHash],
        sessionEnv
      );

    const res = await withPostgresReadSession(
      platform?.env,
      async (sessionEnv) => {
        try {
          return await runSingleRoundTrip(sessionEnv);
        } catch (err: any) {
          if (err?.code === '42P01') {
            await ensurePostgresViewsTable(sessionEnv);
            return await runSingleRoundTrip(sessionEnv);
          }
          throw err;
        }
      },
      1
    );

    row = res.rows[0];
    if (row?.chapter_id) {
      if (!row.recent && row.chapter_views_total !== null) {
        chapterViewsTotal = Number(row.chapter_views_total || 0);
        workViewsTotal = Number(row.work_views_total || 0);
        postgresCounted = true;
      }
    }
  } catch (err: any) {
    dbError = err?.message || String(err);
    console.warn('[VIEW_POSTGRES_RECORD_ERROR]', dbError);
  }

  if (postgresCounted) {
    invalidateHomePublicCache();
    invalidateTrendingCache();
    // Bundles LKG da home ordenam/exibem views_total: nao podem sobreviver a uma view nova.
    invalidatePostgresLkgPrefix('home_bundle');
    invalidatePostgresLkgPrefix('home_works');
    invalidatePostgresLkgPrefix('home_most_read');
    invalidatePostgresLkgPrefix('recent_releases_');
    invalidatePostgresLkgPrefix('paginated_releases_');
    return json({
      counted: true,
      work_views: workViewsTotal,
      chapter_views: chapterViewsTotal
    });
  }

  if (dbError) {
    return json({ counted: false, reason: 'db_error' }, { status: 503 });
  }

  if (!row?.chapter_id) {
    return json({ counted: false, reason: 'chapter_not_found' }, { status: 404 });
  }

  return json({ counted: false, reason: 'already_counted' });
};
