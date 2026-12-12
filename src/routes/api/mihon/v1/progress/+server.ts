import { json } from '@sveltejs/kit';
import { z } from 'zod';
import { verifyMihonAuth } from '$lib/server/mihon';
import { executePostgresSql, withPostgresTransaction } from '$lib/server/postgres';
import { isAdultWork } from '$lib/adult-classification';
import { workIsAdultSql } from '$lib/server/adult-classification';

const singleEventSchema = z.object({
  chapter_id: z.string().uuid(),
  page: z.number().int().min(1).max(5000).default(1),
  completed: z.boolean().default(false),
  action: z.enum(['progress', 'mark_read', 'mark_unread']).default('progress'),
  client_updated_at: z.string().datetime({ offset: true }).optional(),
  client_event_id: z.string().trim().min(1).max(160).optional()
});

const payloadSchema = z.union([
  singleEventSchema,
  z.object({
    events: z.array(singleEventSchema).min(1).max(50)
  })
]);

const rateBucket = new Map<string, number[]>();

function allowSync(userId: string, count: number): boolean {
  const now = Date.now();
  const cutoff = now - 60_000;
  const arr = (rateBucket.get(userId) || []).filter((t) => t > cutoff);
  if (arr.length + count > 120) return false;
  for (let i = 0; i < count; i++) arr.push(now);
  rateBucket.set(userId, arr);
  if (rateBucket.size > 2000) {
    const first = rateBucket.keys().next().value;
    if (first) rateBucket.delete(first);
  }
  return true;
}

export const GET = async ({ request, url, platform }: any) => {
  const auth = await verifyMihonAuth(request, platform?.env);
  if (!auth.authenticated || !auth.user) {
    return json(
      { error: auth.error || 'Autenticação necessária para consultar progresso.' },
      { status: 401, headers: { 'Cache-Control': 'private, no-store' } }
    );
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

  const workSlug = url.searchParams.get('work_slug')?.trim() || null;
  const workIdRaw = url.searchParams.get('work_id')?.trim() || null;
  const workId = workIdRaw && /^[0-9a-f-]{36}$/i.test(workIdRaw) ? workIdRaw : null;

  const limitRaw = Number(url.searchParams.get('limit') || 100);
  const limit = Number.isFinite(limitRaw) ? Math.min(300, Math.max(1, Math.floor(limitRaw))) : 100;
  const allowAdult = auth.ageStatus === 'ADULT';

  const [res, timeRes] = await Promise.all([
    executePostgresSql(
      `SELECT r.chapter_id, c.work_id, w.slug AS work_slug, w.title AS work_title,
              c.number AS chapter_number, c.display_number AS chapter_display_number,
              (SELECT count(*)::int FROM public.pages p WHERE p.chapter_id = c.id) AS total_pages,
              r.page, r.max_page, r.completed_at, r.updated_at,
              w.content_rating, w.age_rating, ${workIsAdultSql('w')} AS is_adult_work
       FROM public.reading r
       JOIN public.chapters c ON c.id = r.chapter_id
       JOIN public.works w ON w.id = c.work_id
       WHERE r.user_id = $1::uuid
         AND w.published IS NOT FALSE
         AND ($2::timestamptz IS NULL OR r.updated_at >= $2::timestamptz)
         AND ($3::text IS NULL OR w.slug = $3)
         AND ($4::uuid IS NULL OR w.id = $4::uuid)
       ORDER BY r.updated_at DESC
       LIMIT $5;`,
      [auth.user.id, sinceIso, workSlug, workId, limit],
      platform?.env
    ),
    executePostgresSql<{ server_time: string }>(`SELECT now()::text AS server_time;`, [], platform?.env)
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
    { headers: { 'Cache-Control': 'private, no-store', Vary: 'Authorization' } }
  );
};

export const POST = async ({ request, platform }: any) => {
  const auth = await verifyMihonAuth(request, platform?.env);
  if (!auth.authenticated || !auth.user) {
    return json(
      { error: auth.error || 'Autenticação necessária para sincronizar progresso.' },
      { status: 401, headers: { 'Cache-Control': 'private, no-store' } }
    );
  }
  if (!auth.scopes?.includes('progress:sync')) {
    return json(
      { error: 'Escopo progress:sync necessário.' },
      { status: 403, headers: { 'Cache-Control': 'private, no-store' } }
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
  if (!allowSync(userId, events.length)) {
    return json(
      { error: 'Limite de sincronização atingido. Aguarde instantes.' },
      { status: 429, headers: { 'Retry-After': '15', 'Cache-Control': 'private, no-store' } }
    );
  }

  const allowAdult = auth.ageStatus === 'ADULT';
  const results = [];

  for (const ev of events) {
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
       WHERE c.id = $1::uuid
         AND c.published_at IS NOT NULL
         AND w.published IS NOT FALSE
       LIMIT 1;`,
      [ev.chapter_id],
      platform?.env
    );

    const ch = chRes.rows?.[0];
    if (!ch) {
      results.push({ ok: false, status: 404, chapter_id: ev.chapter_id, error: 'Capítulo não encontrado.' });
      continue;
    }
    if ((Boolean(ch.is_adult_work) || isAdultWork(ch)) && !allowAdult) {
      results.push({ ok: false, status: 403, chapter_id: ev.chapter_id, error: 'Conteúdo adulto (+18) restrito.' });
      continue;
    }

    const totalPages = Math.max(1, Number(ch.total_pages || 1));
    const eventTimeIso = ev.client_updated_at
      ? new Date(Math.min(Date.now(), new Date(ev.client_updated_at).getTime())).toISOString()
      : null;

    if (ev.action === 'mark_unread') {
      // Clear reading state ONLY — NEVER modifies public.xp_awards, members.xp, or achievements
      const unreadRes = await withPostgresTransaction(platform?.env, async (client) => {
        await client.query(`SELECT set_config('nox.skip_reading_ach_eval', '1', true);`);
        await client.query(
          `DELETE FROM public.reading_sync_events
           WHERE user_id = $1::uuid AND client_source = 'mihon' AND chapter_id = $2::uuid;`,
          [userId, ev.chapter_id]
        );
        return client.query<{ page: number; max_page: number; completed_at: string | null }>(
          `UPDATE public.reading
           SET page = 1,
               completed_at = NULL,
               updated_at = now()
           WHERE user_id = $1::uuid AND chapter_id = $2::uuid
           RETURNING page, max_page, completed_at;`,
          [userId, ev.chapter_id]
        );
      });
      const row = unreadRes.rows?.[0];
      results.push({
        ok: true,
        deduplicated: false,
        chapter_id: ev.chapter_id,
        page: row?.page ?? 1,
        max_page: row?.max_page ?? 1,
        total_pages: totalPages,
        completed: false,
        xp_gained: 0,
        xp_eligible: false
      });
      continue;
    }

    const isMarkRead = ev.action === 'mark_read';
    const clampedPage = isMarkRead ? totalPages : Math.min(ev.page, totalPages);
    const effectiveCompleted = isMarkRead || (Boolean(ev.completed) && ev.page >= totalPages);
    const eventKey =
      ev.client_event_id ||
      `${ev.chapter_id}:${ev.action}:${clampedPage}:${effectiveCompleted ? 1 : 0}`;

    // Progress sync ONLY: updates public.reading without triggering XP/achievement rewards
    // Timestamp-aware conflict resolution avoids older offline syncs overwriting newer server reads
    const syncRes = await withPostgresTransaction(platform?.env, async (client) => {
      await client.query(`SELECT set_config('nox.skip_reading_ach_eval', '1', true);`);
      return client.query<{
        dedupe_id: number | null;
        page: number | null;
        max_page: number | null;
        completed_at: string | null;
      }>(
        `WITH dedupe AS (
           INSERT INTO public.reading_sync_events (user_id, client_source, client_event_id, chapter_id, page, completed)
           VALUES ($1::uuid, 'mihon', $2, $3::uuid, $4, $5)
           ON CONFLICT (user_id, client_source, client_event_id) DO NOTHING
           RETURNING id
         ),
         up AS (
           INSERT INTO public.reading (user_id, chapter_id, page, max_page, started_at, updated_at, completed_at)
           SELECT $1::uuid, $3::uuid, $4, $4, COALESCE($6::timestamptz, now()), COALESCE($6::timestamptz, now()),
                  CASE WHEN $5::boolean THEN COALESCE($6::timestamptz, now()) ELSE NULL END
           FROM dedupe
           ON CONFLICT (user_id, chapter_id) DO UPDATE
           SET page = CASE
                 WHEN $6::timestamptz IS NOT NULL AND public.reading.updated_at > $6::timestamptz THEN public.reading.page
                 WHEN $7::boolean THEN EXCLUDED.page
                 ELSE GREATEST(public.reading.page, EXCLUDED.page)
               END,
               max_page = GREATEST(public.reading.max_page, EXCLUDED.max_page),
               completed_at = CASE
                 WHEN $6::timestamptz IS NOT NULL AND public.reading.updated_at > $6::timestamptz THEN public.reading.completed_at
                 ELSE COALESCE(public.reading.completed_at, EXCLUDED.completed_at)
               END,
               updated_at = GREATEST(public.reading.updated_at, COALESCE($6::timestamptz, now()))
           RETURNING page, max_page, completed_at
         )
         SELECT (SELECT id FROM dedupe) AS dedupe_id, up.page, up.max_page, up.completed_at
         FROM up;`,
        [userId, eventKey, ev.chapter_id, clampedPage, effectiveCompleted, eventTimeIso, Boolean(eventTimeIso)]
      );
    });

    const row = syncRes.rows?.[0];
    results.push({
      ok: true,
      deduplicated: !row?.dedupe_id,
      chapter_id: ev.chapter_id,
      page: row?.page ?? clampedPage,
      max_page: row?.max_page ?? clampedPage,
      total_pages: totalPages,
      completed: Boolean(row?.completed_at || effectiveCompleted),
      xp_gained: 0,
      xp_eligible: false
    });
  }

  if (events.length === 1 && results[0]?.ok === false) {
    return json({ error: results[0].error }, { status: results[0].status || 400 });
  }

  const first = results[0];
  return json(
    {
      ...first,
      ok: true,
      xp_gained: 0,
      xp_eligible: false,
      ...(events.length > 1 ? { results } : {})
    },
    { headers: { 'Cache-Control': 'private, no-store', Vary: 'Authorization' } }
  );
};
