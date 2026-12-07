import { json } from '@sveltejs/kit';
import { z } from 'zod';
import { executePostgresSql } from '$lib/server/postgres';

const ackSchema = z.object({
  ids: z.array(z.number().int().positive()).min(1).max(100)
});

export const GET = async ({ locals, platform }: any) => {
  if (!locals.user?.id) {
    return json({ error: 'Não autenticado' }, { status: 401 });
  }

  const [eventsRes, memberRes] = await Promise.all([
    executePostgresSql(
      `SELECT e.id, e.achievement_id, e.xp, e.created_at, a.title, a.description, a.rarity, a.icon
       FROM public.achievement_unlock_events e
       JOIN public.achievements a ON a.id = e.achievement_id
       WHERE e.user_id = $1
         AND e.seen_at IS NULL
         AND a.retired_at IS NULL
       ORDER BY e.created_at ASC, e.id ASC
       LIMIT 50;`,
      [locals.user.id],
      platform?.env
    ),
    executePostgresSql<{ xp: number }>(
      `SELECT COALESCE(xp, 0)::int AS xp FROM public.members WHERE id = $1 LIMIT 1;`,
      [locals.user.id],
      platform?.env
    )
  ]);

  const events = eventsRes.rows || [];
  const totalXp = events.reduce((sum: number, ev: any) => sum + Number(ev.xp || 0), 0);

  return json(
    {
      events,
      summary: { count: events.length, xp: totalXp },
      current_xp: Number(memberRes.rows?.[0]?.xp ?? 0)
    },
    { headers: { 'cache-control': 'private, no-store' } }
  );
};

export const POST = async ({ locals, request, platform }: any) => {
  if (!locals.user?.id) {
    return json({ error: 'Não autenticado' }, { status: 401 });
  }

  let parsed;
  try {
    parsed = ackSchema.parse(await request.json());
  } catch {
    return json({ ok: false, error: 'Lista de IDs inválida' }, { status: 400 });
  }

  await executePostgresSql(
    `UPDATE public.achievement_unlock_events
     SET seen_at = now()
     WHERE user_id = $1
       AND id = ANY($2::bigint[])
       AND seen_at IS NULL;`,
    [locals.user.id, parsed.ids],
    platform?.env
  );

  return json({ ok: true, acked: parsed.ids.length }, { headers: { 'cache-control': 'private, no-store' } });
};
