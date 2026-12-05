import { executeYugabyteSql } from '$lib/server/yugabyte';
import { getLevelProgress, resolveRankingDisplay, NOX_SEASON_ACHIEVEMENT_TITLES } from '$lib/levels';

const DEFAULT_SEASON = {
  id: 'season_1',
  name: 'Temporada 1 — Despertar Cósmico',
  number: 1,
  starts_at: '2026-10-01T00:00:00.000Z',
  ends_at: '2026-12-31T23:59:59.000Z',
  is_active: true,
  rules_text:
    'Pontos de Temporada, Nível e saldo de XP são zerados a cada ciclo trimestral (90 dias). Cosméticos comprados na Loja Cósmica e títulos exclusivos do Hall da Fama são permanentes.'
};

const PAGE_SIZE = 20;

export const load = async ({ locals, url, setHeaders, platform }: any) => {
  // Ranking e XP sao dinamicos: nada de cache compartilhado.
  setHeaders({
    'cache-control': 'private, no-cache, no-store, must-revalidate',
    'vary': 'Cookie'
  });

  const rawPage = parseInt(url.searchParams.get('page') || '1', 10);
  const requestedPage = Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1;
  const searchQuery = (url.searchParams.get('q') || '').trim();

  if (locals.user?.id) {
    await executeYugabyteSql(
      `INSERT INTO public.member_achievement_activities (user_id, activity_type, dedupe_key)
       VALUES ($1, 'RANKING_VISITED', 'ranking_visit')
       ON CONFLICT (user_id, activity_type, dedupe_key) DO NOTHING;`,
      [locals.user.id],
      platform?.env
    ).catch(() => {});
  }

  let currentSeason: any;
  let totalMembers: number;

  {
    // 1 & 2. Fetch active season and total non-test members in parallel
    const [seasonRes, countRes] = await Promise.all([
      executeYugabyteSql(`
        SELECT id, name, number, starts_at, ends_at, is_active, rules_text
        FROM seasons
        WHERE is_active = true
        ORDER BY number DESC
        LIMIT 1;
      `, [], platform?.env).catch(() => ({ rows: [] })),
      executeYugabyteSql<{ count: number }>(`
        SELECT COUNT(*)::int AS count
        FROM members
        WHERE is_test = false AND NOT EXISTS (SELECT 1 FROM access_roles ar WHERE ar.user_id = members.id AND ar.suspended);
      `, [], platform?.env).catch(() => ({ rows: [{ count: 0 }] }))
    ]);

    currentSeason = seasonRes.rows[0] || DEFAULT_SEASON;
    totalMembers = Number(countRes.rows[0]?.count || 0);
  }

  const totalPages = Math.max(1, Math.ceil(totalMembers / PAGE_SIZE));
  const currentPage = Math.min(requestedPage, totalPages);
  const offset = (currentPage - 1) * PAGE_SIZE;

  // 3. Fetch leaderboard members for current page with deterministic ordering
  let rawMembers: any[];
  {
    const pageRes = await executeYugabyteSql(`
      SELECT id, username, display_name, xp, GREATEST(COALESCE(season_xp, 0), COALESCE(xp, 0)) AS season_xp,
             COALESCE(lifetime_xp, xp) AS lifetime_xp, avatar_id, avatar_crop,
             avatar_frame_id, name_color, created_at, equipped_badge_id
      FROM members
      WHERE is_test = false AND NOT EXISTS (SELECT 1 FROM access_roles ar WHERE ar.user_id = members.id AND ar.suspended)
      ORDER BY GREATEST(COALESCE(season_xp, 0), COALESCE(xp, 0)) DESC, created_at ASC, id ASC
      LIMIT $1 OFFSET $2;
    `, [PAGE_SIZE, offset], platform?.env).catch(() => ({ rows: [] }));
    rawMembers = pageRes.rows || [];
  }

  // Decorate members with deterministic global rank and seasonal achievement title
  const members = rawMembers.map((m: any, idx: number) => {
    const rank = offset + idx + 1;
    const seasonXp = m.season_xp ?? 0;
    const rankInfo = resolveRankingDisplay(seasonXp, m.equipped_badge_id);
    return {
      ...m,
      rank,
      level: rankInfo.level,
      achievementTitle: rankInfo.achievementTitle,
      title: rankInfo.title,
      badge: rankInfo.badge
    };
  });

  // 4. Fetch Top 3 for the Olympic Podium
  let top3: any[];
  if (currentPage === 1 && members.length > 0) {
    top3 = members.slice(0, 3);
  } else {
    const top3Res = await executeYugabyteSql(`
      SELECT id, username, display_name, xp, GREATEST(COALESCE(season_xp, 0), COALESCE(xp, 0)) AS season_xp,
             COALESCE(lifetime_xp, xp) AS lifetime_xp, avatar_id, avatar_crop,
             avatar_frame_id, name_color, created_at, equipped_badge_id
      FROM members
      WHERE is_test = false AND NOT EXISTS (SELECT 1 FROM access_roles ar WHERE ar.user_id = members.id AND ar.suspended)
      ORDER BY GREATEST(COALESCE(season_xp, 0), COALESCE(xp, 0)) DESC, created_at ASC, id ASC
      LIMIT 3;
    `, [], platform?.env).catch(() => ({ rows: [] }));

    top3 = (top3Res.rows || []).map((m: any, idx: number) => {
      const rank = idx + 1;
      const seasonXp = m.season_xp ?? 0;
      const rankInfo = resolveRankingDisplay(seasonXp, m.equipped_badge_id);
      return {
        ...m,
        rank,
        level: rankInfo.level,
        achievementTitle: rankInfo.achievementTitle,
        title: rankInfo.title,
        badge: rankInfo.badge
      };
    });
  }

  // 5. User personalized ranking & progress
  let currentUser = null;
  let currentUserRank: number | null = null;
  let currentUserPage: number = 1;
  let currentUserProgress = null;

  if (locals.user?.id) {
    const userRes = await executeYugabyteSql(`
      WITH ranked AS (
        SELECT id, username, display_name, xp, COALESCE(lifetime_xp, xp) AS lifetime_xp,
               GREATEST(COALESCE(season_xp, 0), COALESCE(xp, 0)) AS season_xp, avatar_id, avatar_crop,
               avatar_frame_id, name_color, created_at, equipped_badge_id, equipped_title_id,
               ROW_NUMBER() OVER (ORDER BY GREATEST(COALESCE(season_xp, 0), COALESCE(xp, 0)) DESC, created_at ASC, id ASC) AS rank
        FROM members
        WHERE is_test = false AND NOT EXISTS (SELECT 1 FROM access_roles ar WHERE ar.user_id = members.id AND ar.suspended)
      )
      SELECT * FROM ranked WHERE id = $1 LIMIT 1;
    `, [locals.user.id], platform?.env).catch(() => ({ rows: [] }));

    const myMember = userRes.rows[0];
    if (myMember) {
      currentUser = myMember;
      const seasonalXp = Math.max(0, myMember.season_xp ?? 0);
      currentUserProgress = getLevelProgress(seasonalXp);
      currentUserRank = Number(myMember.rank);
      currentUserPage = Math.ceil(currentUserRank / PAGE_SIZE) || 1;
    }
  }

  // 6. Handle Search Query if provided in URL
  let searchResults: any[] = [];
  if (searchQuery && searchQuery.length >= 2) {
    const cleanQ = searchQuery.startsWith('@') ? searchQuery.slice(1) : searchQuery;
    const searchRes = await executeYugabyteSql(`
      WITH ranked AS (
        SELECT id, username, display_name, xp, GREATEST(COALESCE(season_xp, 0), COALESCE(xp, 0)) AS season_xp,
               COALESCE(lifetime_xp, xp) AS lifetime_xp, avatar_id, avatar_crop,
               avatar_frame_id, name_color, created_at, equipped_badge_id,
               ROW_NUMBER() OVER (ORDER BY GREATEST(COALESCE(season_xp, 0), COALESCE(xp, 0)) DESC, created_at ASC, id ASC) AS rank
        FROM members
        WHERE is_test = false AND NOT EXISTS (SELECT 1 FROM access_roles ar WHERE ar.user_id = members.id AND ar.suspended)
      )
      SELECT * FROM ranked
      WHERE username ILIKE $1 OR display_name ILIKE $1
      ORDER BY rank ASC
      LIMIT 10;
    `, [`%${cleanQ}%`], platform?.env).catch(() => ({ rows: [] }));

    searchResults = (searchRes.rows || []).map((m: any) => {
      const seasonXp = m.season_xp ?? 0;
      const rankPosition = Number(m.rank);
      const rankInfo = resolveRankingDisplay(seasonXp, m.equipped_badge_id);
      const progress = getLevelProgress(seasonXp);

      return {
        id: m.id,
        username: m.username,
        display_name: m.display_name,
        avatar_id: m.avatar_id,
        avatar_crop: m.avatar_crop,
        avatar_frame_id: m.avatar_frame_id,
        name_color: m.name_color,
        season_xp: seasonXp,
        rank: rankPosition,
        level: rankInfo.level,
        title: rankInfo.title,
        badge: rankInfo.badge,
        progressPercent: progress.progressPercent
      };
    });
  }

  return {
    season: currentSeason,
    members,
    top3,
    pagination: {
      page: currentPage,
      pageSize: PAGE_SIZE,
      totalMembers,
      totalPages,
      hasNextPage: currentPage < totalPages,
      hasPrevPage: currentPage > 1
    },
    currentUser,
    currentUserRank,
    currentUserPage,
    currentUserProgress,
    achievementTitles: NOX_SEASON_ACHIEVEMENT_TITLES,
    searchQuery,
    searchResults,
    loadError: false
  };
};
