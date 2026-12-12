import { json } from '@sveltejs/kit';
import { verifyMihonAuth } from '$lib/server/mihon';
import { executePostgresSql } from '$lib/server/postgres';
import { resolveRankingDisplay, getLevelProgress } from '$lib/levels';
import { getOrFetchRankingPage } from '$lib/server/ranking-cache';

const PAGE_SIZE = 25;

export const GET = async ({ request, url, platform }: any) => {
  const auth = await verifyMihonAuth(request, platform?.env);
  const page = Math.max(1, Math.min(20, Number.parseInt(url.searchParams.get('page') || '1', 10) || 1));
  const mediaBaseUrl = (platform?.env?.MEDIA_CDN_URL || '').replace(/\/+$/, '') || url.origin;

  const bundle = await getOrFetchRankingPage(
    page,
    async () => {
      const [seasonRes, countRes, rowsRes] = await Promise.all([
        executePostgresSql(
          `SELECT id, name, number, starts_at, ends_at FROM public.seasons WHERE is_active = true ORDER BY number DESC LIMIT 1;`,
          [],
          platform?.env
        ).catch(() => ({ rows: [] as any[] })),
        executePostgresSql<{ count: number }>(
          `SELECT COUNT(*)::int AS count FROM public.members WHERE is_test = false AND NOT EXISTS (SELECT 1 FROM public.access_roles ar WHERE ar.user_id = members.id AND ar.suspended);`,
          [],
          platform?.env
        ).catch(() => ({ rows: [{ count: 0 }] })),
        executePostgresSql(
          `SELECT id, username, display_name, COALESCE(season_xp, 0)::int AS season_xp,
                  COALESCE(lifetime_xp, xp, 0)::int AS lifetime_xp,
                  avatar_id, avatar_frame_id, name_color, equipped_badge_id
           FROM public.members
           WHERE is_test = false
             AND NOT EXISTS (SELECT 1 FROM public.access_roles ar WHERE ar.user_id = members.id AND ar.suspended)
           ORDER BY COALESCE(season_xp, 0) DESC, created_at ASC, id ASC
           LIMIT $1 OFFSET $2;`,
          [PAGE_SIZE, (page - 1) * PAGE_SIZE],
          platform?.env
        ).catch(() => ({ rows: [] as any[] }))
      ]);

      const totalMembers = Number(countRes.rows?.[0]?.count || 0);
      const totalPages = Math.max(1, Math.ceil(totalMembers / PAGE_SIZE));
      const offset = (page - 1) * PAGE_SIZE;
      const members = (rowsRes.rows || []).map((m: any, idx: number) => {
        const info = resolveRankingDisplay(m.season_xp ?? 0, m.equipped_badge_id);
        return {
          rank: offset + idx + 1,
          id: m.id,
          username: m.username,
          display_name: m.display_name || m.username,
          avatar_url: m.avatar_id ? `${mediaBaseUrl}/media/${m.avatar_id}` : null,
          season_xp: Number(m.season_xp || 0),
          lifetime_xp: Number(m.lifetime_xp || 0),
          level: info.level,
          title: info.title,
          badge: info.badgeIcon,
          name_color: m.name_color || null
        };
      });

      return {
        timestamp: Date.now(),
        season: seasonRes.rows?.[0] || null,
        totalMembers,
        totalPages,
        currentPage: page,
        members,
        top3: page === 1 ? members.slice(0, 3) : []
      };
    }
  );

  let me: any = null;
  if (auth.authenticated && auth.user && !auth.user.is_test) {
    const meRes = await executePostgresSql(
      `WITH me AS (
         SELECT id, username, display_name, COALESCE(season_xp, 0)::int AS season_xp,
                COALESCE(lifetime_xp, xp, 0)::int AS lifetime_xp, equipped_badge_id, created_at
         FROM public.members
         WHERE id = $1
           AND is_test = false
           AND NOT EXISTS (SELECT 1 FROM public.access_roles ar WHERE ar.user_id = members.id AND ar.suspended)
         LIMIT 1
       )
       SELECT me.*,
              (1 + (
                SELECT COUNT(*)::int FROM public.members m2
                WHERE m2.is_test = false
                  AND NOT EXISTS (SELECT 1 FROM public.access_roles ar WHERE ar.user_id = m2.id AND ar.suspended)
                  AND (
                    COALESCE(m2.season_xp, 0) > COALESCE(me.season_xp, 0)
                    OR (COALESCE(m2.season_xp, 0) = COALESCE(me.season_xp, 0) AND m2.created_at < me.created_at)
                    OR (COALESCE(m2.season_xp, 0) = COALESCE(me.season_xp, 0) AND m2.created_at = me.created_at AND m2.id < me.id)
                  )
              ))::int AS rank_position
       FROM me;`,
      [auth.user.id],
      platform?.env
    ).catch(() => ({ rows: [] as any[] }));
    const row = meRes.rows?.[0];
    if (row) {
      const info = resolveRankingDisplay(row.season_xp ?? 0, row.equipped_badge_id);
      const progress = getLevelProgress(row.season_xp ?? 0);
      me = {
        rank: Number(row.rank_position),
        username: row.username,
        display_name: row.display_name || row.username,
        season_xp: Number(row.season_xp || 0),
        lifetime_xp: Number(row.lifetime_xp || 0),
        level: info.level,
        title: info.title,
        progress_percent: progress.progressPercent
      };
    }
  }

  return json(
    {
      ok: true,
      season: bundle.season,
      page: bundle.currentPage,
      total_pages: bundle.totalPages,
      total_members: bundle.totalMembers,
      members: bundle.members,
      me
    },
    {
      headers: {
        'Cache-Control': auth.authenticated
          ? 'private, max-age=30, must-revalidate'
          : 'public, max-age=60, s-maxage=60, stale-while-revalidate=120',
        ...(auth.authenticated ? { Vary: 'Authorization' } : {})
      }
    }
  );
};
