import { json } from '@sveltejs/kit';
import { verifyMihonAuth } from '$lib/server/mihon';
import { executeYugabyteSql } from '$lib/server/yugabyte';

export const GET = async ({ request, platform }: any) => {
  const auth = await verifyMihonAuth(request, platform?.env);
  if (!auth.authenticated || !auth.user) {
    return json({ error: 'Token inválido ou ausente.' }, { status: 401 });
  }

  const userId = auth.user.id;
  const [memberRes, unlockedRes, totalRes, pendingRes] = await Promise.all([
    executeYugabyteSql<{ xp: number; season_xp: number; lifetime_xp: number }>(
      `SELECT COALESCE(xp, 0)::int AS xp, COALESCE(season_xp, 0)::int AS season_xp, COALESCE(lifetime_xp, 0)::int AS lifetime_xp
       FROM public.members WHERE id = $1 LIMIT 1;`,
      [userId],
      platform?.env
    ),
    executeYugabyteSql(
      `SELECT ma.achievement_id, ma.unlocked_at, a.title, a.description, a.category, a.rarity, a.xp_reward
       FROM public.member_achievements ma
       JOIN public.achievements a ON a.id = ma.achievement_id
       WHERE ma.user_id = $1 AND a.retired_at IS NULL
       ORDER BY ma.unlocked_at DESC;`,
      [userId],
      platform?.env
    ),
    executeYugabyteSql<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM public.achievements WHERE retired_at IS NULL;`,
      [],
      platform?.env
    ),
    executeYugabyteSql(
      `SELECT e.id, e.achievement_id, a.title, e.xp, e.created_at
       FROM public.achievement_unlock_events e
       JOIN public.achievements a ON a.id = e.achievement_id
       WHERE e.user_id = $1 AND e.seen_at IS NULL AND a.retired_at IS NULL
       ORDER BY e.id ASC;`,
      [userId],
      platform?.env
    )
  ]);

  const unlocked = unlockedRes.rows || [];
  return json(
    {
      ok: true,
      user_id: userId,
      xp: Number(memberRes.rows?.[0]?.xp ?? 0),
      season_xp: Number(memberRes.rows?.[0]?.season_xp ?? 0),
      lifetime_xp: Number(memberRes.rows?.[0]?.lifetime_xp ?? 0),
      unlocked_count: unlocked.length,
      total_active: Number(totalRes.rows?.[0]?.cnt ?? 0),
      unlocked,
      pending_notifications: pendingRes.rows || []
    },
    { headers: { 'cache-control': 'private, no-store' } }
  );
};
