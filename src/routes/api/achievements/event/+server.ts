import { json } from '@sveltejs/kit';
import { z } from 'zod';
import { executePostgresSql } from '$lib/server/postgres';

const EASTER_EGG_CODE = 'NOX-ABYSS-ARCHIVE-07';

const eventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('OFFLINE_DOWNLOAD'),
    chapterId: z.string().uuid()
  }),
  z.object({
    type: z.literal('OFFLINE_BATCH'),
    workId: z.string().uuid(),
    chapterIds: z.array(z.string().uuid()).min(1).max(200)
  }),
  z.object({
    type: z.literal('EASTER_EGG'),
    code: z.string().trim().min(1).max(64)
  })
]);

const recentHits = new Map<string, number[]>();

function allowEventRate(userId: string): boolean {
  const now = Date.now();
  const windowStart = now - 60_000;
  const list = (recentHits.get(userId) || []).filter((ts) => ts > windowStart);
  if (list.length >= 40) return false;
  list.push(now);
  recentHits.set(userId, list);
  if (recentHits.size > 2000) {
    const oldest = recentHits.keys().next().value;
    if (oldest) recentHits.delete(oldest);
  }
  return true;
}

export const POST = async ({ locals, request, platform }: any) => {
  if (!locals.user?.id) {
    return json({ error: 'Não autenticado' }, { status: 401 });
  }

  const userId = locals.user.id;
  if (!allowEventRate(userId)) {
    return json({ error: 'Muitas solicitações. Tente novamente em instantes.' }, { status: 429 });
  }

  const dbRateRes = await executePostgresSql<{ cnt: number }>(
    `SELECT count(*)::int AS cnt
     FROM public.member_achievement_activities
     WHERE user_id = $1 AND created_at > now() - interval '1 minute';`,
    [userId],
    platform?.env
  ).catch(() => ({ rows: [{ cnt: 0 }] }));
  if (Number(dbRateRes.rows?.[0]?.cnt || 0) >= 60) {
    return json({ error: 'Limite de eventos por minuto atingido.' }, { status: 429 });
  }

  let body;
  try {
    body = eventSchema.parse(await request.json());
  } catch {
    return json({ error: 'Evento de atividade inválido.' }, { status: 400 });
  }

  if (body.type === 'OFFLINE_DOWNLOAD') {
    const chRes = await executePostgresSql<{ id: string }>(
      `SELECT c.id
       FROM public.chapters c
       JOIN public.works w ON w.id = c.work_id
       WHERE c.id = $1
         AND c.published_at IS NOT NULL
         AND w.published IS NOT FALSE
       LIMIT 1;`,
      [body.chapterId],
      platform?.env
    );
    if (!chRes.rows?.[0]?.id) {
      return json({ error: 'Capítulo publicado não encontrado.' }, { status: 404 });
    }

    await executePostgresSql(
      `INSERT INTO public.member_achievement_activities (user_id, activity_type, dedupe_key, meta)
       VALUES ($1::uuid, 'OFFLINE_DOWNLOAD', $2::text, jsonb_build_object('chapter_id', $2::text))
       ON CONFLICT (user_id, activity_type, dedupe_key) DO NOTHING;`,
      [userId, body.chapterId],
      platform?.env
    );
  } else if (body.type === 'OFFLINE_BATCH') {
    const validRes = await executePostgresSql<{ id: string }>(
      `SELECT c.id
       FROM public.chapters c
       JOIN public.works w ON w.id = c.work_id
       WHERE c.work_id = $1::uuid
         AND c.id = ANY($2::uuid[])
         AND c.published_at IS NOT NULL
         AND w.published IS NOT FALSE;`,
      [body.workId, body.chapterIds],
      platform?.env
    );
    const validIds = (validRes.rows || []).map((r) => r.id);
    if (validIds.length === 0) {
      return json({ error: 'Nenhum capítulo publicado válido informado para o lote.' }, { status: 400 });
    }

    await executePostgresSql(
      `INSERT INTO public.member_achievement_activities (user_id, activity_type, dedupe_key, meta)
       SELECT $1::uuid, 'OFFLINE_DOWNLOAD', cid::text, jsonb_build_object('chapter_id', cid::text, 'work_id', $2::text)
       FROM unnest($3::uuid[]) AS cid
       ON CONFLICT (user_id, activity_type, dedupe_key) DO NOTHING;`,
      [userId, body.workId, validIds],
      platform?.env
    );

    await executePostgresSql(
      `INSERT INTO public.member_achievement_activities (user_id, activity_type, dedupe_key, meta)
       VALUES ($1::uuid, 'OFFLINE_BATCH', $2::text, jsonb_build_object('work_id', $2::text, 'count', $3::int))
       ON CONFLICT (user_id, activity_type, dedupe_key) DO NOTHING;`,
      [userId, body.workId, validIds.length],
      platform?.env
    );
  } else if (body.type === 'EASTER_EGG') {
    if (body.code !== EASTER_EGG_CODE) {
      return json({ error: 'Código secreto incorreto.' }, { status: 400 });
    }
    await executePostgresSql(
      `INSERT INTO public.member_achievement_activities (user_id, activity_type, dedupe_key, meta)
       VALUES ($1, 'EASTER_EGG', 'nox-abyss-archive-07', jsonb_build_object('source', 'html_comment'))
       ON CONFLICT (user_id, activity_type, dedupe_key) DO NOTHING;`,
      [userId],
      platform?.env
    );
  }

  const pendingRes = await executePostgresSql<{ cnt: number }>(
    `SELECT count(*)::int AS cnt
     FROM public.achievement_unlock_events
     WHERE user_id = $1 AND seen_at IS NULL;`,
    [userId],
    platform?.env
  );

  return json(
    { ok: true, pendingCount: Number(pendingRes.rows?.[0]?.cnt ?? 0) },
    { headers: { 'cache-control': 'private, no-store' } }
  );
};
