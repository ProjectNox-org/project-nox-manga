import { json } from '@sveltejs/kit';
import { verifyMihonAuth } from '$lib/server/mihon';
import { executePostgresSql } from '$lib/server/postgres';

export const GET = async ({ request, platform }: any) => {
  const auth = await verifyMihonAuth(request, platform?.env);
  if (!auth.authenticated || !auth.user) {
    return json({ error: auth.error || 'Autenticação necessária.' }, { status: 401 });
  }

  const [unlockedRes, catalogRes] = await Promise.all([
    executePostgresSql(
      `SELECT ma.achievement_id AS id, a.title, a.description, a.category, a.rarity, a.xp_reward, ma.unlocked_at
       FROM public.member_achievements ma
       JOIN public.achievements a ON a.id = ma.achievement_id
       WHERE ma.user_id = $1::uuid AND a.retired_at IS NULL
       ORDER BY ma.unlocked_at DESC;`,
      [auth.user.id],
      platform?.env
    ).catch(() => ({ rows: [] as any[] })),
    executePostgresSql(
      `SELECT id, title, description, category, rarity, xp_reward, is_secret
       FROM public.achievements
       WHERE retired_at IS NULL
       ORDER BY category ASC, xp_reward ASC;`,
      [],
      platform?.env
    ).catch(() => ({ rows: [] as any[] }))
  ]);

  const unlockedMap = new Map((unlockedRes.rows || []).map((r: any) => [r.id, r]));
  const items = (catalogRes.rows || []).map((a: any) => {
    const u = unlockedMap.get(a.id);
    return {
      id: a.id,
      title: a.is_secret && !u ? 'Conquista Secreta' : a.title,
      description: a.is_secret && !u ? 'Continue explorando o Project Nox para descobrir.' : a.description,
      category: a.category,
      rarity: a.rarity,
      xp_reward: Number(a.xp_reward || 0),
      unlocked: Boolean(u),
      unlocked_at: u?.unlocked_at || null
    };
  });

  return json(
    {
      ok: true,
      unlocked_count: unlockedMap.size,
      total_active: items.length,
      items
    },
    { headers: { 'Cache-Control': 'private, no-store', Vary: 'Authorization' } }
  );
};
