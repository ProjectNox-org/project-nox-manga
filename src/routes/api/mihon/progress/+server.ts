import { json } from '@sveltejs/kit';
import { z } from 'zod';
import { verifyMihonAuth } from '$lib/server/mihon';
import { executePostgresSql, withPostgresTransaction } from '$lib/server/postgres';
import { isAdultWork } from '$lib/adult-classification';
import { workIsAdultSql } from '$lib/server/adult-classification';
import { claimValidatedReadingXp } from '$lib/server/mihon-v1';
import { invalidateUserSession } from '$lib/server/session-cache';
import { invalidateRankingCache } from '$lib/server/ranking-cache';

const singleEventSchema = z.object({
  chapter_id: z.string().uuid(),
  page: z.number().int().min(1).max(5000).default(1),
  completed: z.boolean().default(false),
  session_token: z.string().trim().min(16).max(200).optional(),
  client_event_id: z.string().trim().min(1).max(160).optional()
});

const payloadSchema = z.union([
  singleEventSchema,
  z.object({
    events: z.array(singleEventSchema).min(1).max(50)
  })
]);

const rateBucket = new Map<string, number[]>();

function allowMihonSync(userId: string, count: number): boolean {
  const now = Date.now();
  const cutoff = now - 60_000;
  const arr = (rateBucket.get(userId) || []).filter((t) => t > cutoff);
  if (arr.length + count > 120) return false;
  for (let i = 0; i < count; i++) arr.push(now);
  rateBucket.set(userId, arr);
  if (rateBucket.size > 2000) {
    const firstKey = rateBucket.keys().next().value;
    if (firstKey) rateBucket.delete(firstKey);
  }
  return true;
}

export const GET = async ({ request, url, platform }: any) => {
  const auth = await verifyMihonAuth(request, platform?.env);
  if (!auth.authenticated || !auth.user) {
    return json({ error: 'Autenticação necessária para consultar progresso.' }, { status: 401 });
  }

  const sinceRaw = url.searchParams.get('since');
  let sinceIso: string | null = null;
  if (sinceRaw) {
    const parsedDate = new Date(sinceRaw);
    if (Number.isNaN(parsedDate.getTime())) {
      return json({ error: 'Parâmetro since inválido.' }, { status: 400 });
    }
    sinceIso = parsedDate.toISOString();
  }

  const limitRaw = Number(url.searchParams.get('limit') || 100);
  const limit = Number.isFinite(limitRaw) ? Math.min(200, Math.max(1, Math.floor(limitRaw))) : 100;

  const allowAdult = auth.ageStatus === 'ADULT';
  const [res, timeRes] = await Promise.all([
    executePostgresSql(
      `SELECT r.chapter_id, c.work_id, w.slug AS work_slug, c.number AS chapter_number,
              r.page, r.max_page, r.completed_at, r.updated_at,
              w.content_rating, w.age_rating, ${workIsAdultSql('w')} AS is_adult_work
       FROM public.reading r
       JOIN public.chapters c ON c.id = r.chapter_id
       JOIN public.works w ON w.id = c.work_id
       WHERE r.user_id = $1
         AND ($2::timestamptz IS NULL OR r.updated_at >= $2::timestamptz)
       ORDER BY r.updated_at ASC
       LIMIT $3;`,
      [auth.user.id, sinceIso, limit],
      platform?.env
    ),
    executePostgresSql<{ server_time: string }>(
      `SELECT now()::text AS server_time;`,
      [],
      platform?.env
    )
  ]);

  const items = (res.rows || [])
    .filter((row: any) => allowAdult || !(Boolean(row.is_adult_work) || isAdultWork(row)))
    .map(({ content_rating: _cr, age_rating: _ar, is_adult_work: _iaw, ...rest }: any) => rest);

  return json(
    {
      ok: true,
      items,
      server_time: timeRes.rows?.[0]?.server_time || new Date().toISOString()
    },
    { headers: { 'cache-control': 'private, no-store', Vary: 'Authorization' } }
  );
};

async function processSingleEvent(
  userId: string,
  ev: z.infer<typeof singleEventSchema>,
  auth: Awaited<ReturnType<typeof verifyMihonAuth>>,
  platformEnv: any
) {
  const chRes = await executePostgresSql<{
    id: string;
    work_id: string;
    total_pages: number;
    content_rating: string | null;
    age_rating: number | null;
    is_adult_work: boolean;
  }>(
    `SELECT c.id, c.work_id, w.content_rating, w.age_rating,
            ${workIsAdultSql('w')} AS is_adult_work,
            (SELECT count(*)::int FROM public.pages p WHERE p.chapter_id = c.id) AS total_pages
     FROM public.chapters c
     JOIN public.works w ON w.id = c.work_id
     WHERE c.id = $1
       AND c.published_at IS NOT NULL
       AND w.published IS NOT FALSE
     LIMIT 1;`,
    [ev.chapter_id],
    platformEnv
  );

  const chapter = chRes.rows?.[0];
  if (!chapter) {
    return {
      ok: false,
      status: 404,
      chapter_id: ev.chapter_id,
      error: 'Capítulo publicado não encontrado'
    };
  }

  if ((Boolean(chapter.is_adult_work) || isAdultWork(chapter)) && auth.ageStatus !== 'ADULT') {
    return {
      ok: false,
      status: 403,
      chapter_id: ev.chapter_id,
      error: 'Conteúdo adulto (+18) restrito.'
    };
  }

  const totalPages = Number(chapter.total_pages || 0);
  const clampedPage = totalPages > 0 ? Math.min(ev.page, totalPages) : ev.page;
  // Server-authoritative completion validation: cannot complete chapter on page 1 of multi-page chapter
  const effectiveCompleted = Boolean(ev.completed) && (totalPages === 0 || ev.page >= totalPages);
  const eventKey =
    ev.client_event_id || `${ev.chapter_id}:${clampedPage}:${effectiveCompleted ? 1 : 0}`;

  // Atomic single-statement dedupe + reading upsert without auto-triggering reading achievement XP
  const syncRes = await withPostgresTransaction(platformEnv, async (client) => {
    await client.query(`SELECT set_config('nox.skip_reading_ach_eval', '1', true);`);
    return client.query<{
      dedupe_id: number | null;
      page: number | null;
      max_page: number | null;
      completed_at: string | null;
    }>(
      `WITH dedupe AS (
         INSERT INTO public.reading_sync_events (user_id, client_source, client_event_id, chapter_id, page, completed)
         VALUES ($1, 'mihon', $2, $3, $4, $5)
         ON CONFLICT (user_id, client_source, client_event_id) DO NOTHING
         RETURNING id
       ),
       up AS (
         INSERT INTO public.reading (user_id, chapter_id, page, max_page, started_at, updated_at, completed_at)
         SELECT $1, $3, $4, $4, now(), now(), CASE WHEN $5::boolean THEN now() ELSE NULL END
         FROM dedupe
         ON CONFLICT (user_id, chapter_id) DO UPDATE
         SET page = GREATEST(public.reading.page, EXCLUDED.page),
             max_page = GREATEST(public.reading.max_page, EXCLUDED.max_page),
             completed_at = COALESCE(public.reading.completed_at, EXCLUDED.completed_at),
             updated_at = now()
         RETURNING page, max_page, completed_at
       )
       SELECT (SELECT id FROM dedupe) AS dedupe_id, up.page, up.max_page, up.completed_at
       FROM up;`,
      [userId, eventKey, ev.chapter_id, clampedPage, effectiveCompleted]
    );
  });

  const row = syncRes.rows?.[0];
  if (!row?.dedupe_id) {
    return {
      ok: true,
      deduplicated: true,
      chapter_id: ev.chapter_id,
      page: clampedPage,
      total_pages: totalPages,
      completed: effectiveCompleted,
      xp_gained: 0
    };
  }

  const isCompletedNow = Boolean(row.completed_at);

  let xpGained = 0;
  if (isCompletedNow && ev.session_token) {
    const xpOutcome = await claimValidatedReadingXp(
      {
        userId,
        chapterId: ev.chapter_id,
        workId: chapter.work_id,
        sessionToken: ev.session_token,
        finalPage: clampedPage,
        totalPages: Math.max(1, totalPages),
        clientKind: auth.clientKind || 'mihon_extension',
        scopes: auth.scopes || []
      },
      platformEnv
    );
    xpGained = xpOutcome.xp_gained;
  }

  return {
    ok: true,
    deduplicated: false,
    chapter_id: ev.chapter_id,
    page: row?.page || clampedPage,
    max_page: row?.max_page || clampedPage,
    total_pages: totalPages,
    completed: isCompletedNow,
    xp_gained: xpGained
  };
}

export const POST = async ({ request, platform }: any) => {
  const auth = await verifyMihonAuth(request, platform?.env);
  if (!auth.authenticated || !auth.user) {
    return json(
      { error: 'Autenticação necessária para sincronizar progresso.' },
      { status: 401 }
    );
  }

  let parsed;
  try {
    parsed = payloadSchema.parse(await request.json());
  } catch {
    return json({ error: 'Dados de progresso inválidos.' }, { status: 400 });
  }

  const events = 'events' in parsed ? parsed.events : [parsed];
  const userId = auth.user.id;

  if (!allowMihonSync(userId, events.length)) {
    return json({ error: 'Limite de sincronização atingido. Aguarde instantes.' }, { status: 429 });
  }

  const beforeTsRes = await executePostgresSql<{ ts: string }>(`SELECT now()::text AS ts;`, [], platform?.env);
  const startedAtTs = beforeTsRes.rows?.[0]?.ts || new Date().toISOString();

  const results = [];
  for (const ev of events) {
    results.push(await processSingleEvent(userId, ev, auth, platform?.env));
  }

  if (events.length === 1 && results[0].ok === false) {
    return json({ error: results[0].error }, { status: results[0].status || 400 });
  }

  const [memRes, unlockedRes] = await Promise.all([
    executePostgresSql<{ xp: number }>(
      `SELECT COALESCE(xp, 0)::int AS xp FROM public.members WHERE id = $1 LIMIT 1;`,
      [userId],
      platform?.env
    ),
    executePostgresSql(
      `SELECT e.id, e.achievement_id, a.title, e.xp, e.created_at
       FROM public.achievement_unlock_events e
       JOIN public.achievements a ON a.id = e.achievement_id
       WHERE e.user_id = $1
         AND e.seen_at IS NULL
         AND e.created_at >= $2::timestamptz
         AND a.retired_at IS NULL
       ORDER BY e.id ASC;`,
      [userId, startedAtTs],
      platform?.env
    )
  ]);

  const currentXp = Number(memRes.rows?.[0]?.xp ?? 0);
  const totalXpGained = results.reduce((s, r) => s + Number(r.xp_gained || 0), 0);
  if (totalXpGained > 0 || (unlockedRes.rows?.length || 0) > 0) {
    invalidateUserSession(userId);
    invalidateRankingCache();
  }

  const first = results[0];
  return json(
    {
      ok: true,
      deduplicated: Boolean(first.deduplicated),
      chapter_id: first.chapter_id,
      page: first.page,
      total_pages: first.total_pages,
      completed: first.completed,
      xp_gained: totalXpGained,
      current_xp: currentXp,
      unlocked_achievements: unlockedRes.rows || [],
      ...(events.length > 1 ? { results } : {})
    },
    { headers: { 'cache-control': 'private, no-store' } }
  );
};
