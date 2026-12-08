import { executePostgresSql, unwrapBasePostgresEnv } from '$lib/server/postgres';
import { getOrFetchRankingPage, type RankingPageCachePayload } from '$lib/server/ranking-cache';
import { getLevelProgress, resolveRankingDisplay, NOX_SEASON_ACHIEVEMENT_TITLES } from '$lib/levels';

const DEFAULT_SEASON = {
  id: 'season_1',
  name: 'Temporada 1 — Despertar Cósmico',
  number: 1,
  starts_at: '2026-12-06T03:00:00.000Z',
  ends_at: '2027-06-06T03:00:00.000Z',
  is_active: true,
  rules_text:
    'Pontos de Temporada (season_xp) são zerados a cada ciclo semestral (6 meses). Seu XP Geral (lifetime_xp), saldo da Loja e cosméticos comprados na Loja Cósmica e títulos do Hall da Fama são permanentes.'
};

const PAGE_SIZE = 20;

function decorateRankedMembers(rows: any[], offset = 0): any[] {
  return (rows || []).map((m: any, idx: number) => {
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
}

async function fetchRankingPageBundle(requestedPage: number, platformEnv: any): Promise<RankingPageCachePayload> {
  const [seasonRes, countRes] = await Promise.all([
    executePostgresSql(
      `SELECT id, name, number, starts_at, ends_at, is_active, rules_text
       FROM seasons
       WHERE is_active = true
       ORDER BY number DESC
       LIMIT 1;`,
      [],
      platformEnv
    ).catch(() => ({ rows: [] })),
    executePostgresSql<{ count: number }>(
      `SELECT COUNT(*)::int AS count
       FROM members
       WHERE is_test = false
         AND NOT EXISTS (SELECT 1 FROM access_roles ar WHERE ar.user_id = members.id AND ar.suspended);`,
      [],
      platformEnv
    ).catch(() => ({ rows: [{ count: 0 }] }))
  ]);

  const currentSeason = seasonRes.rows[0] || DEFAULT_SEASON;
  const totalMembers = Number(countRes.rows[0]?.count || 0);
  const totalPages = Math.max(1, Math.ceil(totalMembers / PAGE_SIZE));
  const currentPage = Math.min(requestedPage, totalPages);
  const offset = (currentPage - 1) * PAGE_SIZE;

  const pagePromise = executePostgresSql(
    `SELECT id, username, display_name, xp, COALESCE(season_xp, 0) AS season_xp,
            COALESCE(lifetime_xp, xp) AS lifetime_xp, avatar_id, avatar_crop,
            avatar_frame_id, name_color, created_at, equipped_badge_id
     FROM members
     WHERE is_test = false
       AND NOT EXISTS (SELECT 1 FROM access_roles ar WHERE ar.user_id = members.id AND ar.suspended)
     ORDER BY COALESCE(season_xp, 0) DESC, created_at ASC, id ASC
     LIMIT $1 OFFSET $2;`,
    [PAGE_SIZE, offset],
    platformEnv
  ).catch(() => ({ rows: [] }));

  const top3Promise =
    currentPage === 1
      ? null
      : executePostgresSql(
          `SELECT id, username, display_name, xp, COALESCE(season_xp, 0) AS season_xp,
                  COALESCE(lifetime_xp, xp) AS lifetime_xp, avatar_id, avatar_crop,
                  avatar_frame_id, name_color, created_at, equipped_badge_id
           FROM members
           WHERE is_test = false
             AND NOT EXISTS (SELECT 1 FROM access_roles ar WHERE ar.user_id = members.id AND ar.suspended)
           ORDER BY COALESCE(season_xp, 0) DESC, created_at ASC, id ASC
           LIMIT 3;`,
          [],
          platformEnv
        ).catch(() => ({ rows: [] }));

  const [pageRes, top3Res] = await Promise.all([pagePromise, top3Promise ?? Promise.resolve(null)]);
  const members = decorateRankedMembers(pageRes.rows || [], offset);
  const top3 =
    currentPage === 1 && members.length > 0
      ? members.slice(0, 3)
      : decorateRankedMembers(top3Res?.rows || [], 0);

  return {
    timestamp: Date.now(),
    season: currentSeason,
    totalMembers,
    totalPages,
    currentPage,
    members,
    top3
  };
}

export const load = async ({ locals, url, setHeaders, platform }: any) => {
  // Ranking e XP sao dinamicos: nada de cache compartilhado.
  setHeaders({
    'cache-control': 'private, no-cache, no-store, must-revalidate',
    'vary': 'Cookie'
  });

  const rawPage = parseInt(url.searchParams.get('page') || '1', 10);
  const requestedPage = Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1;
  const searchQuery = (url.searchParams.get('q') || '').trim();
  const baseEnv = unwrapBasePostgresEnv(platform?.env);

  if (locals.user?.id) {
    void executePostgresSql(
      `INSERT INTO public.member_achievement_activities (user_id, activity_type, dedupe_key)
       VALUES ($1, 'RANKING_VISITED', 'ranking_visit')
       ON CONFLICT (user_id, activity_type, dedupe_key) DO NOTHING;`,
      [locals.user.id],
      baseEnv
    ).catch(() => {});
  }

  const publicBundlePromise = getOrFetchRankingPage(
    requestedPage,
    () => fetchRankingPageBundle(requestedPage, platform?.env),
    () => fetchRankingPageBundle(requestedPage, baseEnv)
  );

  const currentUserPromise = locals.user?.id
    ? executePostgresSql(
        `WITH me AS (
           SELECT id, username, display_name, xp, COALESCE(lifetime_xp, xp) AS lifetime_xp,
                  COALESCE(season_xp, 0) AS season_xp, avatar_id, avatar_crop,
                  avatar_frame_id, name_color, created_at, equipped_badge_id, equipped_title_id
           FROM members
           WHERE id = $1
             AND is_test = false
             AND NOT EXISTS (SELECT 1 FROM access_roles ar WHERE ar.user_id = members.id AND ar.suspended)
           LIMIT 1
         )
         SELECT me.*,
                (
                  1 + (
                    SELECT COUNT(*)::int
                    FROM members m2
                    WHERE m2.is_test = false
                      AND NOT EXISTS (SELECT 1 FROM access_roles ar WHERE ar.user_id = m2.id AND ar.suspended)
                      AND (
                        COALESCE(m2.season_xp, 0) > COALESCE(me.season_xp, 0)
                        OR (COALESCE(m2.season_xp, 0) = COALESCE(me.season_xp, 0) AND m2.created_at < me.created_at)
                        OR (COALESCE(m2.season_xp, 0) = COALESCE(me.season_xp, 0) AND m2.created_at = me.created_at AND m2.id < me.id)
                      )
                  )
                )::int AS rank
         FROM me;`,
        [locals.user.id],
        platform?.env
      ).catch(() => ({ rows: [] }))
    : Promise.resolve({ rows: [] });

  const searchPromise =
    searchQuery && searchQuery.length >= 2
      ? (() => {
          const cleanQ = searchQuery.startsWith('@') ? searchQuery.slice(1) : searchQuery;
          return executePostgresSql(
            `WITH ranked AS (
               SELECT id, username, display_name, xp, COALESCE(season_xp, 0) AS season_xp,
                      COALESCE(lifetime_xp, xp) AS lifetime_xp, avatar_id, avatar_crop,
                      avatar_frame_id, name_color, created_at, equipped_badge_id,
                      ROW_NUMBER() OVER (ORDER BY COALESCE(season_xp, 0) DESC, created_at ASC, id ASC) AS rank
               FROM members
               WHERE is_test = false AND NOT EXISTS (SELECT 1 FROM access_roles ar WHERE ar.user_id = members.id AND ar.suspended)
             )
             SELECT * FROM ranked
             WHERE username ILIKE $1 OR display_name ILIKE $1
             ORDER BY rank ASC
             LIMIT 10;`,
            [`%${cleanQ}%`],
            platform?.env
          ).catch(() => ({ rows: [] }));
        })()
      : Promise.resolve({ rows: [] });

  const [publicBundle, userRes, searchRes] = await Promise.all([
    publicBundlePromise,
    currentUserPromise,
    searchPromise
  ]);

  let currentUser = null;
  let currentUserRank: number | null = null;
  let currentUserPage: number = 1;
  let currentUserProgress = null;

  const myMember = userRes.rows[0];
  if (myMember) {
    currentUser = myMember;
    const seasonalXp = Math.max(0, myMember.season_xp ?? 0);
    currentUserProgress = getLevelProgress(seasonalXp);
    currentUserRank = Number(myMember.rank);
    currentUserPage = Math.ceil(currentUserRank / PAGE_SIZE) || 1;
  }

  const searchResults = (searchRes.rows || []).map((m: any) => {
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

  return {
    season: publicBundle.season,
    members: publicBundle.members,
    top3: publicBundle.top3,
    pagination: {
      page: publicBundle.currentPage,
      pageSize: PAGE_SIZE,
      totalMembers: publicBundle.totalMembers,
      totalPages: publicBundle.totalPages,
      hasNextPage: publicBundle.currentPage < publicBundle.totalPages,
      hasPrevPage: publicBundle.currentPage > 1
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
