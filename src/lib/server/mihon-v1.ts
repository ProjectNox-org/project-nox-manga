import { executePostgresSql, withPostgresTransaction } from './postgres';
import { loadUnifiedCosmeticsAndTitles } from './cosmetics-inventory';
import { getLevelProgress, resolveRankingDisplay } from '$lib/levels';
import { CURATED_COSMETIC_ITEMS } from '$lib/cosmetics-catalog';
import { invalidateUserSession } from './session-cache';
import { invalidateRankingCache } from './ranking-cache';
import type { MihonAuthResult } from './mihon';

export const MIHON_XP_CHAPTER_REWARD = 150;
export const MIHON_XP_COOLDOWN_SEC = 90;
export const MIHON_XP_HOURLY_LIMIT = 15;
export const MIHON_XP_DAILY_LIMIT = 40;

export function requiredReadingDwellSeconds(totalPages: number, workKind?: string | null): number {
  const safePages = Math.max(1, Math.min(200, Math.trunc(totalPages || 1)));
  const kind = String(workKind || 'MANGA').toUpperCase();
  if (kind === 'WEBTOON') {
    return Math.max(15, Math.min(90, Math.round(safePages * 1.4)));
  }
  if (kind === 'MANHWA' || kind === 'MANHUA') {
    return Math.max(15, Math.min(110, Math.round(safePages * 1.8)));
  }
  return Math.max(15, Math.min(120, Math.round(safePages * 2.0)));
}

export function requiredReadingHeartbeats(totalPages: number): number {
  return totalPages > 5 ? 2 : 1;
}

function resolveMediaAbsoluteUrl(mediaBaseUrl: string, idOrUrl: string | null | undefined): string | null {
  if (!idOrUrl) return null;
  const raw = String(idOrUrl).trim();
  if (!raw) return null;
  if (raw.startsWith('http://') || raw.startsWith('https://')) return raw;
  if (raw.startsWith('/')) return `${mediaBaseUrl}${raw}`;
  return `${mediaBaseUrl}/media/${raw}`;
}

export async function getMihonProfilePayload(
  auth: MihonAuthResult,
  origin: string,
  platformEnv?: any
) {
  if (!auth.authenticated || !auth.user) return null;

  const userId = auth.user.id;
  const mediaBaseUrl = (platformEnv?.MEDIA_CDN_URL || '').replace(/\/+$/, '') || origin.replace(/\/+$/, '');

  const [memberRes, seasonRes, statsRes, achSummaryRes, recentAchRes, xpLimitsRes] = await Promise.all([
    executePostgresSql(
      `SELECT m.id, m.username, m.display_name, m.bio, m.xp,
              COALESCE(m.season_xp, 0)::int AS season_xp,
              COALESCE(m.lifetime_xp, m.xp, 0)::int AS lifetime_xp,
              m.avatar_id, m.banner_id, m.equipped_banner_id,
              m.avatar_frame_id, m.name_color, m.equipped_title_id,
              m.equipped_site_title_id, m.equipped_scan_title_id, m.equipped_badge_id,
              m.age_status, COALESCE(m.blur_nsfw, true) AS blur_nsfw,
              m.privacy_show_achievements, m.privacy_show_cosmetics,
              m.privacy_show_reading_history, m.privacy_show_scans, m.privacy_scan_mode,
              m.admin_hide_scan_badges, m.is_test, m.created_at,
              (
                1 + (
                  SELECT COUNT(*)::int
                  FROM public.members m2
                  WHERE m2.is_test = false
                    AND NOT EXISTS (SELECT 1 FROM public.access_roles ar WHERE ar.user_id = m2.id AND ar.suspended)
                    AND (
                      COALESCE(m2.season_xp, 0) > COALESCE(m.season_xp, 0)
                      OR (COALESCE(m2.season_xp, 0) = COALESCE(m.season_xp, 0) AND m2.created_at < m.created_at)
                      OR (COALESCE(m2.season_xp, 0) = COALESCE(m.season_xp, 0) AND m2.created_at = m.created_at AND m2.id < m.id)
                    )
                )
              )::int AS rank_position
       FROM public.members m
       WHERE m.id = $1
       LIMIT 1;`,
      [userId],
      platformEnv
    ),
    executePostgresSql(
      `SELECT id, name, number, starts_at, ends_at
       FROM public.seasons
       WHERE is_active = true
       ORDER BY number DESC
       LIMIT 1;`,
      [],
      platformEnv
    ).catch(() => ({ rows: [] as any[] })),
    executePostgresSql(
      `SELECT
         (SELECT count(DISTINCT chapter_id)::int FROM public.reading WHERE user_id = $1 AND completed_at IS NOT NULL) AS chapters_read,
         (SELECT count(DISTINCT c.work_id)::int FROM public.reading r JOIN public.chapters c ON c.id = r.chapter_id WHERE r.user_id = $1 AND r.completed_at IS NOT NULL) AS works_read,
         (SELECT count(*)::int FROM public.library WHERE user_id = $1 AND favorite = true) AS favorites;`,
      [userId],
      platformEnv
    ).catch(() => ({ rows: [] as any[] })),
    executePostgresSql<{ unlocked: number; total: number }>(
      `SELECT
         (SELECT count(*)::int FROM public.member_achievements ma JOIN public.achievements a ON a.id = ma.achievement_id WHERE ma.user_id = $1 AND a.retired_at IS NULL) AS unlocked,
         (SELECT count(*)::int FROM public.achievements WHERE retired_at IS NULL) AS total;`,
      [userId],
      platformEnv
    ).catch(() => ({ rows: [{ unlocked: 0, total: 0 }] })),
    executePostgresSql(
      `SELECT ma.achievement_id AS id, a.title, a.description, a.category, a.rarity, a.xp_reward, ma.unlocked_at
       FROM public.member_achievements ma
       JOIN public.achievements a ON a.id = ma.achievement_id
       WHERE ma.user_id = $1 AND a.retired_at IS NULL
       ORDER BY ma.unlocked_at DESC
       LIMIT 12;`,
      [userId],
      platformEnv
    ).catch(() => ({ rows: [] as any[] })),
    executePostgresSql<{ hourly_used: number; daily_used: number; last_award_at: string | null }>(
      `SELECT
         count(*) FILTER (WHERE created_at > now() - interval '1 hour')::int AS hourly_used,
         count(*) FILTER (
           WHERE (created_at AT TIME ZONE 'America/Sao_Paulo')::date = (now() AT TIME ZONE 'America/Sao_Paulo')::date
         )::int AS daily_used,
         max(created_at)::text AS last_award_at
       FROM public.xp_awards
       WHERE user_id = $1::uuid
         AND chapter_id IS NOT NULL
         AND created_at > now() - interval '25 hours';`,
      [userId],
      platformEnv
    ).catch(() => ({ rows: [{ hourly_used: 0, daily_used: 0, last_award_at: null }] }))
  ]);

  const memberRow = memberRes.rows?.[0];
  if (!memberRow) return null;

  const cosmetics = await loadUnifiedCosmeticsAndTitles(
    memberRow,
    { isSelf: true, respectScanPrivacy: false },
    platformEnv
  ).catch(() => null);

  const effectiveSeasonXp = Math.max(0, Number(memberRow.season_xp ?? 0));
  const effectiveXp = Math.max(0, Number(memberRow.xp ?? 0));
  const progress = getLevelProgress(Math.max(effectiveSeasonXp, effectiveXp));
  const rankDisplay = resolveRankingDisplay(effectiveSeasonXp, memberRow.equipped_badge_id);

  let bannerUrl = resolveMediaAbsoluteUrl(mediaBaseUrl, memberRow.banner_id);
  let bannerName: string | null = null;
  if (!bannerUrl && memberRow.equipped_banner_id) {
    const curatedBanner = CURATED_COSMETIC_ITEMS.find((i) => i.id === memberRow.equipped_banner_id);
    if (curatedBanner) {
      bannerName = curatedBanner.name;
      bannerUrl = resolveMediaAbsoluteUrl(origin, curatedBanner.asset_url);
    } else {
      const dbBanner = await executePostgresSql<{ name: string; asset_url: string }>(
        `SELECT name, asset_url FROM public.shop_items WHERE id = $1 LIMIT 1;`,
        [memberRow.equipped_banner_id],
        platformEnv
      ).catch(() => ({ rows: [] as any[] }));
      if (dbBanner.rows?.[0]) {
        bannerName = dbBanner.rows[0].name;
        bannerUrl = resolveMediaAbsoluteUrl(origin, dbBanner.rows[0].asset_url);
      }
    }
  }

  let frameName: string | null = null;
  let frameColor: string | null = null;
  if (memberRow.avatar_frame_id) {
    const rawFrameId = String(memberRow.avatar_frame_id);
    const [baseFrameId, variantId] = rawFrameId.split(':');
    const curatedFrame = CURATED_COSMETIC_ITEMS.find((i) => i.id === baseFrameId);
    if (curatedFrame) {
      frameName = curatedFrame.name;
      const variant = curatedFrame.color_variants?.find((v) => v.id === (variantId || 'default'));
      frameColor = variant?.color || curatedFrame.color_variants?.[0]?.color || null;
    }
  }

  const season = seasonRes.rows?.[0] || null;
  const stats = statsRes.rows?.[0] || { chapters_read: 0, works_read: 0, favorites: 0 };
  const achSummary = achSummaryRes.rows?.[0] || { unlocked: 0, total: 0 };
  const xpLimitRow = xpLimitsRes.rows?.[0] || { hourly_used: 0, daily_used: 0, last_award_at: null };
  const lastAwardMs = xpLimitRow.last_award_at ? new Date(xpLimitRow.last_award_at).getTime() : 0;
  const cooldownRemainingSec = lastAwardMs > 0
    ? Math.max(0, Math.ceil((lastAwardMs + MIHON_XP_COOLDOWN_SEC * 1000 - Date.now()) / 1000))
    : 0;
  const clientKind = auth.clientKind || 'mihon_extension';
  const hasXpScope = Boolean(auth.scopes?.includes('xp:claim'));
  const xpEligible = clientKind === 'nox_app' && hasXpScope;

  return {
    ok: true,
    user: {
      id: memberRow.id,
      username: memberRow.username,
      display_name: memberRow.display_name || memberRow.username,
      bio: memberRow.bio || null,
      profile_url: `${origin.replace(/\/+$/, '')}/u/${encodeURIComponent(memberRow.username)}`,
      avatar_url: resolveMediaAbsoluteUrl(mediaBaseUrl, memberRow.avatar_id),
      banner_url: bannerUrl,
      banner_id: memberRow.equipped_banner_id || memberRow.banner_id || null,
      banner_name: bannerName,
      avatar_frame: memberRow.avatar_frame_id
        ? { id: memberRow.avatar_frame_id, name: frameName, color: frameColor }
        : null,
      name_color: memberRow.name_color || null,
      equipped_title: cosmetics?.equippedTitleName || progress.currentAchievementTitle.name,
      active_titles: cosmetics?.activeTitles || [],
      badge: {
        id: memberRow.equipped_badge_id || 'marca-inicial',
        icon: rankDisplay.badgeIcon,
        title: rankDisplay.title
      }
    },
    progression: {
      level: progress.currentLevel,
      next_level: progress.nextLevel,
      xp: effectiveXp,
      season_xp: effectiveSeasonXp,
      lifetime_xp: Number(memberRow.lifetime_xp ?? effectiveXp),
      level_min_xp: progress.levelMinXp,
      level_max_xp: progress.levelMaxXp,
      xp_in_level: progress.xpInLevel,
      xp_needed_for_next: progress.xpNeededForNext,
      progress_percent: progress.progressPercent,
      is_max_level: progress.isMaxLevel,
      current_title: progress.currentAchievementTitle.name,
      next_title: progress.nextAchievementTitle?.name || null
    },
    ranking: {
      position: memberRow.is_test ? null : Number(memberRow.rank_position || 1),
      season: season
        ? {
            id: season.id,
            name: season.name,
            number: Number(season.number),
            ends_at: season.ends_at
          }
        : null
    },
    achievements: {
      unlocked_count: Number(achSummary.unlocked || 0),
      total_active: Number(achSummary.total || 0),
      recent: recentAchRes.rows || []
    },
    stats: {
      chapters_read: Number(stats.chapters_read || 0),
      works_read: Number(stats.works_read || 0),
      favorites: Number(stats.favorites || 0)
    },
    preferences: {
      age_status: memberRow.age_status || 'UNKNOWN',
      adult_allowed: memberRow.age_status === 'ADULT',
      blur_nsfw: Boolean(memberRow.blur_nsfw)
    },
    capabilities: {
      xp_eligible: xpEligible,
      xp_reason: xpEligible
        ? 'validated_session_active'
        : 'mihon_source_api_cannot_verify_reading_completion',
      progress_sync: Boolean(auth.scopes?.includes('progress:sync')),
      library_sync: Boolean(auth.scopes?.includes('library:sync'))
    },
    xp_limits: {
      chapter_reward: MIHON_XP_CHAPTER_REWARD,
      cooldown_seconds: MIHON_XP_COOLDOWN_SEC,
      cooldown_remaining_seconds: cooldownRemainingSec,
      hourly_limit: MIHON_XP_HOURLY_LIMIT,
      hourly_used: Number(xpLimitRow.hourly_used || 0),
      daily_limit: MIHON_XP_DAILY_LIMIT,
      daily_used: Number(xpLimitRow.daily_used || 0)
    }
  };
}

export async function claimValidatedReadingXp(
  params: {
    userId: string;
    chapterId: string;
    workId: string;
    workKind?: string | null;
    sessionToken: string;
    finalPage: number;
    totalPages: number;
    clientKind: string;
    scopes: string[];
  },
  platformEnv?: any
): Promise<{
  ok: boolean;
  awarded: boolean;
  xp_gained: number;
  reason: string;
  current_xp?: number;
  season_xp?: number;
  lifetime_xp?: number;
  previous_level?: number;
  level?: number;
  leveled_up?: boolean;
  progress_percent?: number;
  xp_needed_for_next?: number;
  rank_position?: number | null;
  newly_unlocked_achievements?: Array<{ id: string; title: string; rarity?: string; xp_reward?: number }>;
}> {
  if (params.clientKind === 'mihon_extension' || params.clientKind === 'komikku_extension') {
    return {
      ok: true,
      awarded: false,
      xp_gained: 0,
      reason: 'mihon_extension_xp_disabled'
    };
  }
  if (!params.scopes.includes('xp:claim')) {
    return {
      ok: true,
      awarded: false,
      xp_gained: 0,
      reason: 'missing_xp_scope'
    };
  }

  const sessionHashBuffer = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(params.sessionToken)
  );
  const sessionHash = Array.from(new Uint8Array(sessionHashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  const minDwellSec = requiredReadingDwellSeconds(params.totalPages, params.workKind);
  const minHeartbeats = requiredReadingHeartbeats(params.totalPages);

  const res = await withPostgresTransaction(platformEnv, async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('ch_xp:' || $1::uuid::text));`, [params.userId]);
    return client.query<{
      awarded: boolean;
      xp_gained: number;
      reason: string;
      previous_xp: number;
      current_xp: number;
      season_xp: number;
      lifetime_xp: number;
    }>(
      `WITH prev_member AS (
         SELECT COALESCE(xp, 0)::int AS xp, COALESCE(season_xp, 0)::int AS season_xp, COALESCE(lifetime_xp, xp, 0)::int AS lifetime_xp
         FROM public.members
         WHERE id = $1::uuid
         LIMIT 1
       ),
       last_award AS (
         SELECT max(created_at) AS last_award_at
         FROM public.xp_awards
         WHERE user_id = $1::uuid AND chapter_id IS NOT NULL
       ),
       sess AS (
         SELECT id, started_at, last_heartbeat_at, max_page_seen, heartbeat_count, completed_at
         FROM public.mihon_reading_sessions
         WHERE user_id = $1::uuid
           AND chapter_id = $2::uuid
           AND session_token_hash = $3
           AND expires_at > now()
         LIMIT 1
         FOR UPDATE
       ),
       checks AS (
         SELECT
           (SELECT count(*) FROM sess) = 1 AS has_session,
           (SELECT completed_at IS NULL FROM sess) AS session_unused,
           (SELECT GREATEST(max_page_seen, $4::int) >= GREATEST(1, $5::int) FROM sess) AS reached_end,
           (SELECT heartbeat_count >= $6::int FROM sess) AS enough_heartbeats,
           (SELECT extract(epoch FROM (now() - GREATEST(started_at, COALESCE((SELECT last_award_at FROM last_award), started_at)))) >= $7::int FROM sess) AS dwell_met,
           NOT EXISTS (
             SELECT 1 FROM public.xp_awards
             WHERE user_id = $1::uuid AND chapter_id = $2::uuid
           ) AS not_already_awarded,
           (SELECT count(*) FROM public.xp_awards
            WHERE user_id = $1::uuid AND chapter_id IS NOT NULL
              AND created_at > now() - interval '90 seconds') = 0 AS cooldown_ok,
           (SELECT count(*) FROM public.xp_awards
            WHERE user_id = $1::uuid AND chapter_id IS NOT NULL
              AND created_at > now() - interval '1 hour') < $8::int AS hourly_ok,
           (SELECT count(*) FROM public.xp_awards
            WHERE user_id = $1::uuid AND chapter_id IS NOT NULL
              AND (created_at AT TIME ZONE 'America/Sao_Paulo')::date =
                  (now() AT TIME ZONE 'America/Sao_Paulo')::date) < $9::int AS daily_ok
       ),
       mark_sess AS (
         UPDATE public.mihon_reading_sessions s
         SET completed_at = now(),
             max_page_seen = GREATEST(s.max_page_seen, $4::int)
         FROM checks c
         WHERE s.id = (SELECT id FROM sess)
           AND c.has_session AND c.session_unused AND c.reached_end AND c.enough_heartbeats AND c.dwell_met
           AND c.cooldown_ok AND c.hourly_ok AND c.daily_ok
         RETURNING s.id
       ),
       new_award AS (
         INSERT INTO public.xp_awards (id, user_id, chapter_id, work_id, amount, source, created_at)
         SELECT gen_random_uuid(), $1::uuid, $2::uuid, $10::uuid, $11::int, 'mihon', now()
         FROM checks c
         WHERE c.has_session AND c.session_unused AND c.reached_end AND c.enough_heartbeats
           AND c.dwell_met AND c.not_already_awarded AND c.cooldown_ok AND c.hourly_ok AND c.daily_ok
         ON CONFLICT (user_id, chapter_id) DO NOTHING
         RETURNING user_id, amount
       ),
       upd_member AS (
         UPDATE public.members m
         SET xp = COALESCE(m.xp, 0) + na.amount,
             season_xp = COALESCE(m.season_xp, 0) + na.amount,
             lifetime_xp = COALESCE(m.lifetime_xp, 0) + na.amount
         FROM new_award na
         WHERE m.id = na.user_id
         RETURNING COALESCE(m.xp, 0)::int AS new_xp, COALESCE(m.season_xp, 0)::int AS new_season_xp, COALESCE(m.lifetime_xp, 0)::int AS new_lifetime_xp
       )
       SELECT
         EXISTS(SELECT 1 FROM new_award) AS awarded,
         COALESCE((SELECT amount FROM new_award), 0)::int AS xp_gained,
         CASE
           WHEN EXISTS(SELECT 1 FROM new_award) THEN 'awarded'
           WHEN NOT c.has_session THEN 'session_not_found'
           WHEN NOT c.session_unused THEN 'session_already_used'
           WHEN NOT c.not_already_awarded THEN 'already_awarded'
           WHEN NOT c.reached_end THEN 'not_finished'
           WHEN NOT c.enough_heartbeats THEN 'insufficient_reading_events'
           WHEN NOT c.cooldown_ok THEN 'cooldown_active'
           WHEN NOT c.hourly_ok THEN 'hourly_limit_reached'
           WHEN NOT c.daily_ok THEN 'daily_limit_reached'
           WHEN NOT c.dwell_met THEN 'reading_time_not_met'
           ELSE 'rejected'
         END AS reason,
         COALESCE((SELECT xp FROM prev_member), 0)::int AS previous_xp,
         COALESCE((SELECT new_xp FROM upd_member), (SELECT xp FROM prev_member), 0)::int AS current_xp,
         COALESCE((SELECT new_season_xp FROM upd_member), (SELECT season_xp FROM prev_member), 0)::int AS season_xp,
         COALESCE((SELECT new_lifetime_xp FROM upd_member), (SELECT lifetime_xp FROM prev_member), 0)::int AS lifetime_xp
       FROM checks c;`,
      [
        params.userId,
        params.chapterId,
        sessionHash,
        params.finalPage,
        params.totalPages,
        minHeartbeats,
        minDwellSec,
        MIHON_XP_HOURLY_LIMIT,
        MIHON_XP_DAILY_LIMIT,
        params.workId,
        MIHON_XP_CHAPTER_REWARD
      ]
    );
  });

  const row = res.rows?.[0];
  const previousXp = Number(row?.previous_xp ?? 0);
  const currentXp = Number(row?.current_xp ?? 0);
  const seasonXp = Number(row?.season_xp ?? currentXp);
  const prevProgress = getLevelProgress(previousXp);
  const currProgress = getLevelProgress(Math.max(seasonXp, currentXp));

  let rankPosition: number | null = null;
  let newlyUnlocked: Array<{ id: string; title: string; rarity?: string; xp_reward?: number }> = [];

  if (row?.awarded) {
    invalidateUserSession(params.userId);
    invalidateRankingCache();

    const [achEval, rankRes] = await Promise.all([
      executePostgresSql<{ unlocked: any }>(
        `SELECT public.evaluate_achievements($1::uuid, 'READING') AS unlocked;`,
        [params.userId],
        platformEnv
      ).catch(() => ({ rows: [] as any[] })),
      executePostgresSql<{ rank_position: number }>(
        `WITH me AS (
           SELECT id, COALESCE(season_xp, 0)::int AS season_xp, created_at, is_test
           FROM public.members WHERE id = $1::uuid LIMIT 1
         )
         SELECT CASE WHEN me.is_test THEN NULL ELSE (
           1 + (
             SELECT COUNT(*)::int FROM public.members m2
             WHERE m2.is_test = false
               AND NOT EXISTS (SELECT 1 FROM public.access_roles ar WHERE ar.user_id = m2.id AND ar.suspended)
               AND (
                 COALESCE(m2.season_xp, 0) > me.season_xp
                 OR (COALESCE(m2.season_xp, 0) = me.season_xp AND m2.created_at < me.created_at)
                 OR (COALESCE(m2.season_xp, 0) = me.season_xp AND m2.created_at = me.created_at AND m2.id < me.id)
               )
           )
         )::int END AS rank_position FROM me;`,
        [params.userId],
        platformEnv
      ).catch(() => ({ rows: [] as any[] }))
    ]);

    const unlockedRaw = achEval.rows?.[0]?.unlocked;
    if (Array.isArray(unlockedRaw)) {
      newlyUnlocked = unlockedRaw.map((a: any) => ({
        id: String(a.id || ''),
        title: String(a.title || a.name || 'Conquista desbloqueada'),
        rarity: a.rarity ? String(a.rarity) : undefined,
        xp_reward: Number(a.xp_reward || 0)
      }));
    }
    rankPosition = rankRes.rows?.[0]?.rank_position ?? null;
  }

  return {
    ok: true,
    awarded: Boolean(row?.awarded),
    xp_gained: Number(row?.xp_gained || 0),
    reason: row?.reason || 'rejected',
    current_xp: currentXp,
    season_xp: seasonXp,
    lifetime_xp: Number(row?.lifetime_xp ?? currentXp),
    previous_level: prevProgress.currentLevel,
    level: currProgress.currentLevel,
    leveled_up: currProgress.currentLevel > prevProgress.currentLevel,
    progress_percent: currProgress.progressPercent,
    xp_needed_for_next: currProgress.xpNeededForNext,
    rank_position: rankPosition,
    newly_unlocked_achievements: newlyUnlocked
  };
}
