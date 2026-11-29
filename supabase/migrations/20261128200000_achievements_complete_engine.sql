-- Project Nox: Complete Achievements Engine, Time Tracking, Mihon Sync & Owner Reset Fix
-- Migration: 20261128200000_achievements_complete_engine.sql

BEGIN;

-- 1. Retire the remaining 5 exact semantic duplicates (0 unlocks in production) with full audit trail
INSERT INTO public.achievement_dedup_audit (
  retired_id, canonical_id, condition_type, condition_value, xp_retired, xp_canonical, reason
)
SELECT
  l.id,
  c.id,
  l.condition_type,
  l.condition_value,
  l.xp_reward,
  c.xp_reward,
  'duplicata semantica exata (0 desbloqueios); canonico preservado, legado aposentado'
FROM public.achievements l
JOIN public.achievements c ON c.id = CASE l.id
  WHEN 'first_comment' THEN 'comment_1'
  WHEN 'genre_adult_seeker' THEN 'genre_adult_curious'
  WHEN 'night_owl' THEN 'secret_midnight_reader'
  WHEN 'offline_pioneer' THEN 'offline_first'
  WHEN 'supporter_scan' THEN 'scan_profile_view'
END
WHERE l.id IN ('first_comment', 'genre_adult_seeker', 'night_owl', 'offline_pioneer', 'supporter_scan')
ON CONFLICT (retired_id) DO NOTHING;

UPDATE public.achievements a
SET canonical_id = d.canonical_id,
    retired_at = COALESCE(a.retired_at, now())
FROM public.achievement_dedup_audit d
WHERE a.id = d.retired_id
  AND a.retired_at IS NULL;

-- Normalize rarity & category names to match the Portuguese UI chips/filters across all 103 active achievements
UPDATE public.achievements
SET rarity = 'COMUM'
WHERE upper(rarity) = 'COMMON';

UPDATE public.achievements
SET category = CASE upper(category)
  WHEN 'READING' THEN 'LEITURA'
  WHEN 'COMMUNITY' THEN 'COMUNIDADE'
  WHEN 'COLLECTION' THEN 'BIBLIOTECA'
  WHEN 'COMPLETIONS' THEN 'OBRAS'
  WHEN 'DIVERSITY' THEN 'GENEROS'
  WHEN 'SECRET' THEN 'SECRETAS'
  ELSE upper(category)
END
WHERE upper(category) IN ('READING', 'COMMUNITY', 'COLLECTION', 'COMPLETIONS', 'DIVERSITY', 'SECRET');

-- 2. New columns, tables and integrity indexes
ALTER TABLE public.reading
  ADD COLUMN IF NOT EXISTS active_read_seconds integer NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS public.reading_time_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
  chapter_id uuid NOT NULL REFERENCES public.chapters(id) ON DELETE CASCADE,
  session_token text NOT NULL,
  client_source text NOT NULL DEFAULT 'web',
  started_at timestamptz NOT NULL DEFAULT now(),
  last_heartbeat_at timestamptz NOT NULL DEFAULT now(),
  last_page integer NOT NULL DEFAULT 1,
  active_seconds integer NOT NULL DEFAULT 0,
  ended_at timestamptz,
  UNIQUE (user_id, chapter_id, session_token)
);

CREATE INDEX IF NOT EXISTS idx_rts_user_hb
  ON public.reading_time_sessions (user_id, last_heartbeat_at DESC);
CREATE INDEX IF NOT EXISTS idx_rts_user_chapter
  ON public.reading_time_sessions (user_id, chapter_id);

CREATE TABLE IF NOT EXISTS public.member_achievement_activities (
  id bigserial PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
  activity_type text NOT NULL,
  dedupe_key text NOT NULL,
  meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, activity_type, dedupe_key)
);

CREATE INDEX IF NOT EXISTS idx_maa_user_type
  ON public.member_achievement_activities (user_id, activity_type, created_at DESC);

CREATE TABLE IF NOT EXISTS public.reading_sync_events (
  id bigserial PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
  client_source text NOT NULL,
  client_event_id text NOT NULL,
  chapter_id uuid NOT NULL REFERENCES public.chapters(id) ON DELETE CASCADE,
  page integer NOT NULL,
  completed boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, client_source, client_event_id)
);

-- Hard physical guarantee against duplicate achievement XP awards
CREATE UNIQUE INDEX IF NOT EXISTS ux_xp_achievement_once
  ON public.xp_awards (user_id, (meta->>'achievement_id'))
  WHERE source = 'ACHIEVEMENT' AND meta ? 'achievement_id';

-- Supporting indexes for achievement metric queries
CREATE INDEX IF NOT EXISTS idx_reading_user_completed
  ON public.reading (user_id, completed_at DESC)
  WHERE completed_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_reading_user_updated
  ON public.reading (user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_comments_user_active
  ON public.comments (user_id, created_at DESC)
  WHERE removed = false;
CREATE INDEX IF NOT EXISTS idx_library_user_updated
  ON public.library (user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_chapters_work_pub
  ON public.chapters (work_id)
  WHERE published_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_chapter_reactions_visitor_created
  ON public.chapter_reactions (visitor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_user_follows_following
  ON public.user_follows (following_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ach_unlock_events_pending
  ON public.achievement_unlock_events (user_id, created_at ASC, id ASC)
  WHERE seen_at IS NULL;

DO $$
BEGIN
  IF to_regrole('nox_app') IS NOT NULL THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON public.reading_time_sessions TO nox_app';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON public.member_achievement_activities TO nox_app';
    EXECUTE 'GRANT USAGE, SELECT ON SEQUENCE public.member_achievement_activities_id_seq TO nox_app';
    EXECUTE 'GRANT SELECT, INSERT ON public.reading_sync_events TO nox_app';
    EXECUTE 'GRANT USAGE, SELECT ON SEQUENCE public.reading_sync_events_id_seq TO nox_app';
    EXECUTE 'GRANT SELECT ON public.achievement_user_resets TO nox_app';
  END IF;
END $$;

-- Ensure owner baseline stores LEVEL_REACHED if missing
UPDATE public.achievement_user_resets r
SET baseline = r.baseline || jsonb_build_object(
  'LEVEL_REACHED',
  LEAST(100, GREATEST(1, floor(sqrt(1 + GREATEST(0, coalesce(m.xp, 0), coalesce(m.season_xp, 0))::numeric / 50.0))::int))
)
FROM public.members m
WHERE m.id = r.user_id
  AND NOT (r.baseline ? 'LEVEL_REACHED');

-- 3. Condition group classifier (covers all 103 active achievements)
CREATE OR REPLACE FUNCTION public.achievement_condition_group(ct text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE upper(coalesce(ct, ''))
    WHEN 'ACCOUNT_CREATED' THEN 'ACCOUNT'
    WHEN 'PROFILE_UPDATED' THEN 'PROFILE'
    WHEN 'PROFILE_COMPLETED' THEN 'PROFILE'
    WHEN 'AVATAR_UPLOADED' THEN 'PROFILE'
    WHEN 'BANNER_UPLOADED' THEN 'PROFILE'
    WHEN 'BANNER_EQUIPPED' THEN 'PROFILE'
    WHEN 'TITLE_EQUIPPED' THEN 'PROFILE'
    WHEN 'FRAME_EQUIPPED' THEN 'PROFILE'
    WHEN 'NAME_COLOR_EQUIPPED' THEN 'PROFILE'
    WHEN 'ITEMS_PURCHASED' THEN 'SHOP'
    WHEN 'MYTHIC_PURCHASED' THEN 'SHOP'
    WHEN 'LIBRARY_COUNT' THEN 'LIBRARY'
    WHEN 'FAVORITES_COUNT' THEN 'LIBRARY'
    WHEN 'COMMENTS_POSTED' THEN 'COMMENTS'
    WHEN 'COMMENTS_COUNT' THEN 'COMMENTS'
    WHEN 'LIKES_RECEIVED' THEN 'COMMENTS'
    WHEN 'REACTIONS_COUNT' THEN 'SOCIAL'
    WHEN 'FOLLOWING_COUNT' THEN 'SOCIAL'
    WHEN 'FOLLOWERS_COUNT' THEN 'SOCIAL'
    WHEN 'LEVEL_REACHED' THEN 'PROGRESSION'
    WHEN 'SEARCH_USED' THEN 'ACTIVITY'
    WHEN 'TAG_FILTER_USED' THEN 'ACTIVITY'
    WHEN 'MOST_READ_CHECKED' THEN 'ACTIVITY'
    WHEN 'RANKING_VISITED' THEN 'ACTIVITY'
    WHEN 'SCAN_PAGE_VIEW' THEN 'ACTIVITY'
    WHEN 'OFFLINE_DOWNLOADS' THEN 'ACTIVITY'
    WHEN 'OFFLINE_BATCH' THEN 'ACTIVITY'
    WHEN 'EASTER_EGG' THEN 'ACTIVITY'
    WHEN 'CHAPTERS_READ' THEN 'READING'
    WHEN 'WORKS_STARTED' THEN 'READING'
    WHEN 'WORKS_COMPLETED' THEN 'READING'
    WHEN 'PERFECT_READ_RATIO' THEN 'READING'
    WHEN 'DISTANT_SKY_CHAPTERS' THEN 'READING'
    WHEN 'MANGA_READ' THEN 'READING'
    WHEN 'MANHUA_READ' THEN 'READING'
    WHEN 'MANHWA_READ' THEN 'READING'
    WHEN 'WEBTOON_READ' THEN 'READING'
    WHEN 'GENRE_ADULT' THEN 'READING'
    WHEN 'GENRE_ACTION' THEN 'READING'
    WHEN 'GENRE_COMEDY' THEN 'READING'
    WHEN 'GENRE_FANTASY' THEN 'READING'
    WHEN 'GENRE_HORROR' THEN 'READING'
    WHEN 'GENRE_ROMANCE' THEN 'READING'
    WHEN 'GENRE_SCIFI' THEN 'READING'
    WHEN 'GENRE_DRAMA' THEN 'READING'
    WHEN 'GENRE_ISEKAI' THEN 'READING'
    WHEN 'GENRE_MURIM' THEN 'READING'
    WHEN 'OFFICIAL_SCAN_READ' THEN 'READING'
    WHEN 'PARTNER_SCAN_READ' THEN 'READING'
    WHEN 'MARATHON_CHAPTERS' THEN 'READING'
    WHEN 'STREAK_SAME_WORK' THEN 'READING'
    WHEN 'DAILY_MARATHON' THEN 'READING'
    WHEN 'MIDNIGHT_READING' THEN 'READING'
    WHEN 'SPEED_READING' THEN 'READING'
    WHEN 'PROLONGED_CHAPTER' THEN 'READING'
    ELSE 'OTHER'
  END;
$$;

-- 4. Complete metrics function with optional p_since for post-reset progress
CREATE OR REPLACE FUNCTION public.achievement_metrics(p_user uuid, p_since timestamptz DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_member record;
  v_reading jsonb;
  v_social jsonb;
  v_activity jsonb;
BEGIN
  SELECT
    id, bio, avatar_id, banner_id, equipped_banner_id, equipped_comment_banner_id,
    equipped_title_id, avatar_frame_id, name_color, xp, season_xp, lifetime_xp
  INTO v_member
  FROM public.members
  WHERE id = p_user;

  IF NOT FOUND THEN
    RETURN '{}'::jsonb;
  END IF;

  -- Reading, genre, format, scan, completion and temporal metrics
  WITH completed_reads AS (
    SELECT
      r.chapter_id,
      r.completed_at,
      r.started_at,
      r.active_read_seconds,
      c.work_id,
      upper(coalesce(w.kind::text, '')) AS work_kind,
      upper(coalesce(w.content_rating::text, '')) AS content_rating,
      w.slug AS work_slug
    FROM public.reading r
    JOIN public.chapters c ON c.id = r.chapter_id
    JOIN public.works w ON w.id = c.work_id
    WHERE r.user_id = p_user
      AND r.completed_at IS NOT NULL
      AND (p_since IS NULL OR r.completed_at > p_since)
  ),
  all_user_completed_by_work AS (
    SELECT
      c.work_id,
      count(DISTINCT r.chapter_id)::int AS user_done,
      max(r.completed_at) AS last_completed_at
    FROM public.reading r
    JOIN public.chapters c ON c.id = r.chapter_id
    WHERE r.user_id = p_user
      AND r.completed_at IS NOT NULL
      AND c.published_at IS NOT NULL
    GROUP BY c.work_id
  ),
  started_works AS (
    SELECT DISTINCT c.work_id
    FROM public.reading r
    JOIN public.chapters c ON c.id = r.chapter_id
    WHERE r.user_id = p_user
      AND (p_since IS NULL OR r.started_at > p_since OR r.completed_at > p_since)
  ),
  work_totals AS (
    SELECT c.work_id, count(*)::int AS total_pub
    FROM public.chapters c
    JOIN public.works w ON w.id = c.work_id
    WHERE c.published_at IS NOT NULL
      AND w.published IS NOT FALSE
      AND c.work_id IN (
        SELECT work_id FROM started_works
        UNION
        SELECT work_id FROM all_user_completed_by_work
      )
    GROUP BY c.work_id
  ),
  completed_works AS (
    SELECT
      auc.work_id,
      auc.last_completed_at
    FROM all_user_completed_by_work auc
    JOIN work_totals wt ON wt.work_id = auc.work_id
    WHERE wt.total_pub > 0
      AND auc.user_done >= wt.total_pub
      AND (p_since IS NULL OR auc.last_completed_at > p_since)
  ),
  perfect_ratio AS (
    SELECT
      CASE
        WHEN (SELECT count(*) FROM started_works) >= 1
         AND NOT EXISTS (
           SELECT 1
           FROM started_works sw
           LEFT JOIN work_totals wt ON wt.work_id = sw.work_id
           LEFT JOIN all_user_completed_by_work auc ON auc.work_id = sw.work_id
           WHERE wt.total_pub IS NULL OR wt.total_pub = 0 OR coalesce(auc.user_done, 0) < wt.total_pub
         )
        THEN 1 ELSE 0
      END AS val
  ),
  ordered_reads AS (
    SELECT
      chapter_id,
      work_id,
      completed_at,
      lag(work_id) OVER (ORDER BY completed_at ASC, chapter_id ASC) AS prev_work_id,
      lag(completed_at) OVER (ORDER BY completed_at ASC, chapter_id ASC) AS prev_completed_at,
      lag(completed_at, 9) OVER (ORDER BY completed_at ASC, chapter_id ASC) AS tenth_prev_at
    FROM completed_reads
  ),
  streak_islands AS (
    SELECT
      work_id,
      sum(
        CASE
          WHEN prev_work_id IS DISTINCT FROM work_id
            OR (completed_at - prev_completed_at) > interval '60 minutes'
          THEN 1 ELSE 0
        END
      ) OVER (ORDER BY completed_at ASC, chapter_id ASC) AS grp
    FROM ordered_reads
  ),
  streak_max AS (
    SELECT coalesce(max(cnt), 0)::int AS max_streak
    FROM (
      SELECT grp, count(*)::int AS cnt
      FROM streak_islands
      GROUP BY grp
    ) s
  ),
  daily_max AS (
    SELECT coalesce(max(day_cnt), 0)::int AS max_day
    FROM (
      SELECT (completed_at AT TIME ZONE 'America/Sao_Paulo')::date AS d, count(DISTINCT chapter_id)::int AS day_cnt
      FROM completed_reads
      GROUP BY 1
    ) d
  ),
  speed_chk AS (
    SELECT CASE WHEN EXISTS (
      SELECT 1 FROM ordered_reads
      WHERE tenth_prev_at IS NOT NULL
        AND (completed_at - tenth_prev_at) <= interval '15 minutes'
        AND (completed_at - tenth_prev_at) >= interval '60 seconds'
    ) THEN 1 ELSE 0 END AS val
  ),
  midnight_chk AS (
    SELECT CASE WHEN EXISTS (
      SELECT 1 FROM completed_reads
      WHERE EXTRACT(HOUR FROM (completed_at AT TIME ZONE 'America/Sao_Paulo')) IN (3, 4)
    ) THEN 1 ELSE 0 END AS val
  ),
  prolonged_chk AS (
    SELECT CASE
      WHEN p_since IS NULL THEN (
        SELECT CASE WHEN EXISTS (
          SELECT 1 FROM public.reading r
          WHERE r.user_id = p_user AND r.active_read_seconds >= 1800
        ) THEN 1 ELSE 0 END
      )
      ELSE (
        SELECT CASE WHEN EXISTS (
          SELECT 1 FROM public.reading_time_sessions s
          WHERE s.user_id = p_user AND s.started_at > p_since
          GROUP BY s.chapter_id
          HAVING sum(s.active_seconds) >= 1800
        ) THEN 1 ELSE 0 END
      )
    END AS val
  ),
  work_tag_slugs AS (
    SELECT wt.work_id, array_agg(DISTINCT lower(t.slug)) AS slugs
    FROM public.work_tags wt
    JOIN public.tags t ON t.id = wt.tag_id
    WHERE wt.work_id IN (SELECT DISTINCT work_id FROM completed_reads)
    GROUP BY wt.work_id
  ),
  scan_flags AS (
    SELECT
      cr.chapter_id,
      EXISTS (
        SELECT 1 FROM public.chapter_scans cs JOIN public.scans s ON s.id = cs.scan_id
        WHERE cs.chapter_id = cr.chapter_id AND s.is_official = true AND s.status = 'ACTIVE'
      ) OR EXISTS (
        SELECT 1 FROM public.work_scans ws JOIN public.scans s ON s.id = ws.scan_id
        WHERE ws.work_id = cr.work_id AND s.is_official = true AND s.status = 'ACTIVE'
      ) AS is_official_scan,
      EXISTS (
        SELECT 1 FROM public.chapter_scans cs JOIN public.scans s ON s.id = cs.scan_id
        WHERE cs.chapter_id = cr.chapter_id AND s.is_official = false AND s.status = 'ACTIVE'
      ) OR EXISTS (
        SELECT 1 FROM public.work_scans ws JOIN public.scans s ON s.id = ws.scan_id
        WHERE ws.work_id = cr.work_id AND s.is_official = false AND s.status = 'ACTIVE'
      ) AS is_partner_scan
    FROM (SELECT DISTINCT chapter_id, work_id FROM completed_reads) cr
  )
  SELECT jsonb_build_object(
    'CHAPTERS_READ', (SELECT count(DISTINCT chapter_id)::int FROM completed_reads),
    'WORKS_STARTED', (SELECT count(*)::int FROM started_works),
    'WORKS_COMPLETED', (SELECT count(*)::int FROM completed_works),
    'PERFECT_READ_RATIO', (SELECT val FROM perfect_ratio),
    'DISTANT_SKY_CHAPTERS', (SELECT count(DISTINCT chapter_id)::int FROM completed_reads WHERE work_slug = 'distant-sky'),
    'MANGA_READ', (SELECT count(DISTINCT chapter_id)::int FROM completed_reads WHERE work_kind = 'MANGA'),
    'MANHUA_READ', (SELECT count(DISTINCT chapter_id)::int FROM completed_reads WHERE work_kind = 'MANHUA'),
    'MANHWA_READ', (SELECT count(DISTINCT chapter_id)::int FROM completed_reads WHERE work_kind = 'MANHWA'),
    'WEBTOON_READ', (SELECT count(DISTINCT chapter_id)::int FROM completed_reads WHERE work_kind = 'WEBTOON'),
    'GENRE_ADULT', (SELECT count(DISTINCT chapter_id)::int FROM completed_reads WHERE content_rating = 'ADULT_18'),
    'GENRE_ACTION', (SELECT count(DISTINCT cr.chapter_id)::int FROM completed_reads cr JOIN work_tag_slugs wts ON wts.work_id = cr.work_id WHERE wts.slugs && ARRAY['acao','action']),
    'GENRE_COMEDY', (SELECT count(DISTINCT cr.chapter_id)::int FROM completed_reads cr JOIN work_tag_slugs wts ON wts.work_id = cr.work_id WHERE wts.slugs && ARRAY['comedia','comedy','vida-escolar','school-life','escolar']),
    'GENRE_FANTASY', (SELECT count(DISTINCT cr.chapter_id)::int FROM completed_reads cr JOIN work_tag_slugs wts ON wts.work_id = cr.work_id WHERE wts.slugs && ARRAY['fantasia','fantasy','magia','magic']),
    'GENRE_HORROR', (SELECT count(DISTINCT cr.chapter_id)::int FROM completed_reads cr JOIN work_tag_slugs wts ON wts.work_id = cr.work_id WHERE wts.slugs && ARRAY['terror','horror','sobrenatural','supernatural','suspense','thriller']),
    'GENRE_ROMANCE', (SELECT count(DISTINCT cr.chapter_id)::int FROM completed_reads cr JOIN work_tag_slugs wts ON wts.work_id = cr.work_id WHERE wts.slugs && ARRAY['romance']),
    'GENRE_SCIFI', (SELECT count(DISTINCT cr.chapter_id)::int FROM completed_reads cr JOIN work_tag_slugs wts ON wts.work_id = cr.work_id WHERE wts.slugs && ARRAY['ficcao-cientifica','sci-fi','scifi','cyberpunk']),
    'GENRE_DRAMA', (SELECT count(DISTINCT cr.work_id)::int FROM completed_reads cr JOIN work_tag_slugs wts ON wts.work_id = cr.work_id WHERE wts.slugs && ARRAY['drama']),
    'GENRE_ISEKAI', (SELECT count(DISTINCT cr.work_id)::int FROM completed_reads cr JOIN work_tag_slugs wts ON wts.work_id = cr.work_id WHERE wts.slugs && ARRAY['isekai']),
    'GENRE_MURIM', (SELECT count(DISTINCT cr.work_id)::int FROM completed_reads cr JOIN work_tag_slugs wts ON wts.work_id = cr.work_id WHERE wts.slugs && ARRAY['murim','artes-marciais','martial-arts']),
    'OFFICIAL_SCAN_READ', (SELECT count(*)::int FROM scan_flags WHERE is_official_scan),
    'PARTNER_SCAN_READ', (SELECT count(*)::int FROM scan_flags WHERE is_partner_scan),
    'MARATHON_CHAPTERS', (SELECT max_streak FROM streak_max),
    'STREAK_SAME_WORK', (SELECT max_streak FROM streak_max),
    'DAILY_MARATHON', (SELECT max_day FROM daily_max),
    'SPEED_READING', (SELECT val FROM speed_chk),
    'MIDNIGHT_READING', (SELECT val FROM midnight_chk),
    'PROLONGED_CHAPTER', (SELECT val FROM prolonged_chk)
  ) INTO v_reading;

  -- Social, comments, library, shop and progression metrics
  SELECT jsonb_build_object(
    'ACCOUNT_CREATED', 1,
    'PROFILE_UPDATED', CASE WHEN length(btrim(coalesce(v_member.bio, ''))) > 0 THEN 1 ELSE 0 END,
    'AVATAR_UPLOADED', CASE WHEN v_member.avatar_id IS NOT NULL THEN 1 ELSE 0 END,
    'BANNER_UPLOADED', CASE WHEN v_member.banner_id IS NOT NULL THEN 1 ELSE 0 END,
    'PROFILE_COMPLETED', CASE WHEN v_member.avatar_id IS NOT NULL AND v_member.banner_id IS NOT NULL AND length(btrim(coalesce(v_member.bio, ''))) > 0 THEN 1 ELSE 0 END,
    'BANNER_EQUIPPED', CASE WHEN coalesce(nullif(v_member.equipped_banner_id, ''), nullif(v_member.equipped_comment_banner_id, '')) IS NOT NULL THEN 1 ELSE 0 END,
    'TITLE_EQUIPPED', CASE WHEN nullif(v_member.equipped_title_id, '') IS NOT NULL AND v_member.equipped_title_id <> 'iniciado-nox' THEN 1 ELSE 0 END,
    'FRAME_EQUIPPED', CASE WHEN nullif(v_member.avatar_frame_id, '') IS NOT NULL THEN 1 ELSE 0 END,
    'NAME_COLOR_EQUIPPED', CASE WHEN nullif(v_member.name_color, '') IS NOT NULL THEN 1 ELSE 0 END,
    'LEVEL_REACHED', LEAST(100, GREATEST(1, floor(sqrt(1 + GREATEST(0, coalesce(v_member.xp, 0), coalesce(v_member.season_xp, 0))::numeric / 50.0))::int)),
    'COMMENTS_POSTED', (SELECT count(*)::int FROM public.comments c WHERE c.user_id = p_user AND c.removed = false AND (p_since IS NULL OR c.created_at > p_since)),
    'COMMENTS_COUNT', (SELECT count(*)::int FROM public.comments c WHERE c.user_id = p_user AND c.removed = false AND (p_since IS NULL OR c.created_at > p_since)),
    'LIKES_RECEIVED', (SELECT count(*)::int FROM public.comment_likes cl JOIN public.comments c ON c.id = cl.comment_id WHERE c.user_id = p_user AND cl.user_id <> p_user AND c.removed = false),
    'REACTIONS_COUNT', (SELECT count(*)::int FROM public.chapter_reactions cr WHERE cr.visitor_id = p_user::text AND (p_since IS NULL OR cr.created_at > p_since)),
    'FOLLOWING_COUNT', (SELECT count(*)::int FROM public.user_follows uf WHERE uf.follower_id = p_user AND (p_since IS NULL OR uf.created_at > p_since)),
    'FOLLOWERS_COUNT', (SELECT count(*)::int FROM public.user_follows uf WHERE uf.following_id = p_user AND (p_since IS NULL OR uf.created_at > p_since)),
    'FAVORITES_COUNT', (SELECT count(*)::int FROM public.library l WHERE l.user_id = p_user AND l.favorite = true AND (p_since IS NULL OR l.updated_at > p_since)),
    'LIBRARY_COUNT', (SELECT count(*)::int FROM public.library l WHERE l.user_id = p_user AND (p_since IS NULL OR l.updated_at > p_since)),
    'ITEMS_PURCHASED', (SELECT count(DISTINCT mi.item_id)::int FROM public.member_inventory mi WHERE mi.user_id = p_user AND (p_since IS NULL OR mi.acquired_at > p_since)),
    'MYTHIC_PURCHASED', (SELECT count(DISTINCT mi.item_id)::int FROM public.member_inventory mi JOIN public.shop_items si ON si.id = mi.item_id WHERE mi.user_id = p_user AND upper(si.rarity) IN ('MITICA', 'MYTHIC') AND (p_since IS NULL OR mi.acquired_at > p_since))
  ) INTO v_social;

  -- Tracked site activities (exploration, offline, easter egg)
  SELECT jsonb_build_object(
    'SEARCH_USED', (SELECT count(*)::int FROM public.member_achievement_activities a WHERE a.user_id = p_user AND a.activity_type = 'SEARCH_USED' AND (p_since IS NULL OR a.created_at > p_since)),
    'TAG_FILTER_USED', (SELECT count(*)::int FROM public.member_achievement_activities a WHERE a.user_id = p_user AND a.activity_type = 'TAG_FILTER_USED' AND (p_since IS NULL OR a.created_at > p_since)),
    'MOST_READ_CHECKED', (SELECT count(*)::int FROM public.member_achievement_activities a WHERE a.user_id = p_user AND a.activity_type = 'MOST_READ_CHECKED' AND (p_since IS NULL OR a.created_at > p_since)),
    'RANKING_VISITED', (SELECT count(*)::int FROM public.member_achievement_activities a WHERE a.user_id = p_user AND a.activity_type = 'RANKING_VISITED' AND (p_since IS NULL OR a.created_at > p_since)),
    'SCAN_PAGE_VIEW', (SELECT count(*)::int FROM public.member_achievement_activities a WHERE a.user_id = p_user AND a.activity_type = 'SCAN_PAGE_VIEW' AND (p_since IS NULL OR a.created_at > p_since)),
    'OFFLINE_DOWNLOADS', (SELECT count(*)::int FROM public.member_achievement_activities a WHERE a.user_id = p_user AND a.activity_type = 'OFFLINE_DOWNLOAD' AND (p_since IS NULL OR a.created_at > p_since)),
    'OFFLINE_BATCH', (SELECT count(*)::int FROM public.member_achievement_activities a WHERE a.user_id = p_user AND a.activity_type = 'OFFLINE_BATCH' AND (p_since IS NULL OR a.created_at > p_since)),
    'EASTER_EGG', (SELECT count(*)::int FROM public.member_achievement_activities a WHERE a.user_id = p_user AND a.activity_type = 'EASTER_EGG' AND (p_since IS NULL OR a.created_at > p_since))
  ) INTO v_activity;

  RETURN v_social || v_reading || v_activity;
END;
$$;

-- 5. Transactional, concurrency-safe evaluator with owner reset semantics
-- Drop old 1-arg signature so callers never hit ambiguity
DROP FUNCTION IF EXISTS public.evaluate_achievements(uuid);
DROP FUNCTION IF EXISTS public.evaluate_achievements(uuid, text);

CREATE OR REPLACE FUNCTION public.evaluate_achievements(
  p_user uuid,
  p_reason text DEFAULT 'ALL',
  p_changed_keys text[] DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_reset_rec record;
  v_has_reset boolean := false;
  v_since timestamptz := NULL;
  v_metrics jsonb;
  v_a record;
  v_val integer;
  v_base_lvl integer;
  v_ins integer;
  v_xp_id uuid;
  v_out jsonb := '[]'::jsonb;
  v_gained_xp integer := 0;
  v_pass integer := 0;
  v_pass_unlocked integer := 0;
  v_ct_upper text;
  v_group text;
BEGIN
  IF p_user IS NULL THEN
    RETURN '[]'::jsonb;
  END IF;

  -- Serialize concurrent evaluations for the same user
  PERFORM pg_advisory_xact_lock(hashtext('ach_eval:' || p_user::text));
  PERFORM set_config('nox.in_ach_eval', '1', true);

  SELECT user_id, reset_at, baseline
  INTO v_reset_rec
  FROM public.achievement_user_resets
  WHERE user_id = p_user;

  IF FOUND THEN
    v_has_reset := true;
    v_since := v_reset_rec.reset_at;
    IF upper(coalesce(p_reason, 'ALL')) = 'RECONCILE' THEN
      RETURN '[]'::jsonb;
    END IF;
  END IF;

  LOOP
    v_pass := v_pass + 1;
    v_pass_unlocked := 0;
    v_metrics := public.achievement_metrics(p_user, v_since);
    IF v_metrics = '{}'::jsonb THEN
      EXIT;
    END IF;

    FOR v_a IN
      SELECT id, title, condition_type, condition_value, xp_reward
      FROM public.achievements
      WHERE retired_at IS NULL
      ORDER BY order_index ASC, id ASC
    LOOP
      v_ct_upper := upper(v_a.condition_type);
      v_group := public.achievement_condition_group(v_a.condition_type);

      -- If caller scoped to a specific group (or re-evaluating progression after XP award)
      IF v_pass > 1 THEN
        CONTINUE WHEN v_group <> 'PROGRESSION';
      ELSIF upper(coalesce(p_reason, 'ALL')) NOT IN ('ALL', 'RECONCILE') THEN
        CONTINUE WHEN v_group <> upper(p_reason) AND NOT (upper(p_reason) = 'SHOP' AND v_group = 'PROGRESSION');
      END IF;

      -- For reset users, profile/account state achievements only fire for fields that actually changed
      IF v_has_reset THEN
        IF v_ct_upper = 'ACCOUNT_CREATED' THEN
          CONTINUE WHEN p_changed_keys IS NULL OR NOT ('ACCOUNT_CREATED' = ANY(p_changed_keys));
        ELSIF v_group = 'PROFILE' THEN
          CONTINUE WHEN p_changed_keys IS NULL OR NOT (v_ct_upper = ANY(p_changed_keys));
        ELSIF v_ct_upper = 'LEVEL_REACHED' THEN
          v_base_lvl := coalesce((v_reset_rec.baseline->>'LEVEL_REACHED')::int, 0);
          CONTINUE WHEN v_a.condition_value <= v_base_lvl;
        END IF;
      END IF;

      v_val := coalesce((v_metrics->>v_ct_upper)::int, (v_metrics->>v_a.condition_type)::int, NULL);
      IF v_has_reset AND v_val IS NOT NULL AND v_ct_upper = 'LIKES_RECEIVED' THEN
        v_val := GREATEST(0, v_val - coalesce((v_reset_rec.baseline->>'LIKES_RECEIVED')::int, 0));
      END IF;
      CONTINUE WHEN v_val IS NULL OR v_val < v_a.condition_value;

      INSERT INTO public.member_achievements (user_id, achievement_id, unlocked_at)
      VALUES (p_user, v_a.id, now())
      ON CONFLICT DO NOTHING;

      GET DIAGNOSTICS v_ins = ROW_COUNT;
      CONTINUE WHEN v_ins = 0;

      v_pass_unlocked := v_pass_unlocked + 1;

      INSERT INTO public.achievement_unlock_events (user_id, achievement_id, xp)
      VALUES (p_user, v_a.id, v_a.xp_reward)
      ON CONFLICT (user_id, achievement_id) DO NOTHING;

      IF v_a.xp_reward > 0 THEN
        INSERT INTO public.xp_awards (id, user_id, source, amount, meta, created_at)
        VALUES (
          gen_random_uuid(),
          p_user,
          'ACHIEVEMENT',
          v_a.xp_reward,
          jsonb_build_object('achievement_id', v_a.id),
          now()
        )
        ON CONFLICT DO NOTHING
        RETURNING id INTO v_xp_id;

        IF v_xp_id IS NOT NULL THEN
          UPDATE public.members
          SET xp = coalesce(xp, 0) + v_a.xp_reward,
              season_xp = coalesce(season_xp, 0) + v_a.xp_reward,
              lifetime_xp = coalesce(lifetime_xp, 0) + v_a.xp_reward
          WHERE id = p_user;
          v_gained_xp := v_gained_xp + v_a.xp_reward;
        END IF;
      END IF;

      v_out := v_out || jsonb_build_array(
        jsonb_build_object('id', v_a.id, 'title', v_a.title, 'xp', v_a.xp_reward)
      );
    END LOOP;

    -- Re-check LEVEL_REACHED if achievement XP caused a level up, max 3 passes
    EXIT WHEN v_pass_unlocked = 0 OR v_gained_xp = 0 OR v_pass >= 3;
    v_gained_xp := 0;
  END LOOP;

  RETURN v_out;
END;
$$;

-- 6. Server-authoritative active reading time heartbeat (anti-idle, anti-clock-tamper, multi-tab safe)
-- Internal / deterministic overload (NOT granted to PUBLIC or nox_app)
DROP FUNCTION IF EXISTS public.record_reading_heartbeat(uuid, uuid, text, integer, text, timestamptz);
DROP FUNCTION IF EXISTS public.record_reading_heartbeat(uuid, uuid, text, integer, text);
DROP FUNCTION IF EXISTS public.record_reading_heartbeat_at(uuid, uuid, text, integer, text, timestamptz);

CREATE OR REPLACE FUNCTION public.record_reading_heartbeat_at(
  p_user uuid,
  p_chapter uuid,
  p_session_token text,
  p_page integer DEFAULT 1,
  p_client_source text DEFAULT 'web',
  p_now timestamptz DEFAULT now()
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now timestamptz := coalesce(p_now, now());
  v_token text := left(coalesce(nullif(btrim(p_session_token), ''), 'default'), 120);
  v_source text := CASE WHEN lower(coalesce(p_client_source, 'web')) = 'mihon' THEN 'mihon' ELSE 'web' END;
  v_page integer := GREATEST(1, coalesce(p_page, 1));
  v_chapter_exists boolean := false;
  v_other_recent boolean := false;
  v_sess record;
  v_global_last_hb timestamptz;
  v_global_delta integer;
  v_delta integer := 0;
  v_credit integer := 0;
  v_total_chapter_secs integer := 0;
  v_unlocked jsonb := '[]'::jsonb;
BEGIN
  IF p_user IS NULL OR p_chapter IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_args', 'credited_seconds', 0);
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('read_hb:' || p_user::text));

  SELECT EXISTS (
    SELECT 1 FROM public.chapters c
    WHERE c.id = p_chapter AND c.published_at IS NOT NULL
  ) INTO v_chapter_exists;

  IF NOT v_chapter_exists THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'chapter_not_found', 'credited_seconds', 0);
  END IF;

  -- Prevent multi-tab / multi-device parallel time farming (15s concurrent throttle + 1x global wall-clock cap)
  SELECT max(s.last_heartbeat_at) INTO v_global_last_hb
  FROM public.reading_time_sessions s
  WHERE s.user_id = p_user AND s.last_heartbeat_at <= v_now;

  SELECT EXISTS (
    SELECT 1 FROM public.reading_time_sessions s
    WHERE s.user_id = p_user
      AND (s.chapter_id <> p_chapter OR s.session_token <> v_token)
      AND s.last_heartbeat_at > v_now - interval '15 seconds'
      AND s.last_heartbeat_at <= v_now
  ) INTO v_other_recent;

  IF v_other_recent THEN
    SELECT coalesce(active_read_seconds, 0) INTO v_total_chapter_secs
    FROM public.reading WHERE user_id = p_user AND chapter_id = p_chapter;
    RETURN jsonb_build_object(
      'ok', true,
      'credited_seconds', 0,
      'reason', 'concurrent_throttle',
      'chapter_seconds', coalesce(v_total_chapter_secs, 0)
    );
  END IF;

  -- Ensure base reading row exists
  INSERT INTO public.reading (user_id, chapter_id, page, max_page, started_at, updated_at, active_read_seconds)
  VALUES (p_user, p_chapter, v_page, v_page, v_now, v_now, 0)
  ON CONFLICT (user_id, chapter_id) DO UPDATE
  SET page = GREATEST(public.reading.page, EXCLUDED.page),
      max_page = GREATEST(public.reading.max_page, EXCLUDED.max_page),
      updated_at = v_now;

  SELECT id, last_heartbeat_at, active_seconds
  INTO v_sess
  FROM public.reading_time_sessions
  WHERE user_id = p_user AND chapter_id = p_chapter AND session_token = v_token
  FOR UPDATE;

  IF NOT FOUND THEN
    INSERT INTO public.reading_time_sessions (
      user_id, chapter_id, session_token, client_source, started_at, last_heartbeat_at, last_page, active_seconds
    ) VALUES (
      p_user, p_chapter, v_token, v_source, v_now, v_now, v_page, 0
    );

    SELECT coalesce(active_read_seconds, 0) INTO v_total_chapter_secs
    FROM public.reading WHERE user_id = p_user AND chapter_id = p_chapter;

    RETURN jsonb_build_object(
      'ok', true,
      'credited_seconds', 0,
      'reason', 'session_started',
      'chapter_seconds', coalesce(v_total_chapter_secs, 0)
    );
  END IF;

  v_delta := floor(extract(epoch FROM (v_now - v_sess.last_heartbeat_at)))::int;

  IF v_delta < 10 THEN
    SELECT coalesce(active_read_seconds, 0) INTO v_total_chapter_secs
    FROM public.reading WHERE user_id = p_user AND chapter_id = p_chapter;

    RETURN jsonb_build_object(
      'ok', true,
      'credited_seconds', 0,
      'reason', 'too_fast',
      'chapter_seconds', coalesce(v_total_chapter_secs, 0)
    );
  END IF;

  -- Cap single-interval credit at 45s AND never exceed elapsed global wall-clock time across tabs
  v_global_delta := CASE
    WHEN v_global_last_hb IS NULL THEN v_delta
    ELSE GREATEST(0, floor(extract(epoch FROM (v_now - v_global_last_hb)))::int)
  END;
  v_credit := LEAST(v_delta, v_global_delta, 45);

  UPDATE public.reading_time_sessions
  SET last_heartbeat_at = v_now,
      last_page = GREATEST(last_page, v_page),
      active_seconds = active_seconds + v_credit
  WHERE id = v_sess.id;

  UPDATE public.reading
  SET active_read_seconds = coalesce(active_read_seconds, 0) + v_credit,
      updated_at = v_now
  WHERE user_id = p_user AND chapter_id = p_chapter
  RETURNING active_read_seconds INTO v_total_chapter_secs;

  IF v_total_chapter_secs >= 1800 THEN
    v_unlocked := public.evaluate_achievements(p_user, 'READING');
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'credited_seconds', v_credit,
    'chapter_seconds', coalesce(v_total_chapter_secs, 0),
    'unlocked', v_unlocked
  );
END;
$$;

-- Public-safe 5-arg wrapper: ALWAYS uses authoritative server clock now()
CREATE OR REPLACE FUNCTION public.record_reading_heartbeat(
  p_user uuid,
  p_chapter uuid,
  p_session_token text,
  p_page integer DEFAULT 1,
  p_client_source text DEFAULT 'web'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  RETURN public.record_reading_heartbeat_at(p_user, p_chapter, p_session_token, p_page, p_client_source, now());
END;
$$;

-- 7. Clean, complete triggers across all achievement-producing tables
CREATE OR REPLACE FUNCTION public.ach_eval_member_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM public.evaluate_achievements(NEW.id, 'ACCOUNT', ARRAY['ACCOUNT_CREATED']);
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.ach_eval_member()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_keys text[] := ARRAY[]::text[];
BEGIN
  IF NEW.bio IS DISTINCT FROM OLD.bio THEN
    v_keys := array_append(v_keys, 'PROFILE_UPDATED');
  END IF;
  IF NEW.avatar_id IS DISTINCT FROM OLD.avatar_id THEN
    v_keys := array_append(v_keys, 'AVATAR_UPLOADED');
  END IF;
  IF NEW.banner_id IS DISTINCT FROM OLD.banner_id THEN
    v_keys := array_append(v_keys, 'BANNER_UPLOADED');
  END IF;
  IF (NEW.avatar_id IS DISTINCT FROM OLD.avatar_id)
     OR (NEW.banner_id IS DISTINCT FROM OLD.banner_id)
     OR (NEW.bio IS DISTINCT FROM OLD.bio) THEN
    v_keys := array_append(v_keys, 'PROFILE_COMPLETED');
  END IF;
  IF (NEW.equipped_banner_id IS DISTINCT FROM OLD.equipped_banner_id)
     OR (NEW.equipped_comment_banner_id IS DISTINCT FROM OLD.equipped_comment_banner_id) THEN
    v_keys := array_append(v_keys, 'BANNER_EQUIPPED');
  END IF;
  IF NEW.equipped_title_id IS DISTINCT FROM OLD.equipped_title_id THEN
    v_keys := array_append(v_keys, 'TITLE_EQUIPPED');
  END IF;
  IF NEW.avatar_frame_id IS DISTINCT FROM OLD.avatar_frame_id THEN
    v_keys := array_append(v_keys, 'FRAME_EQUIPPED');
  END IF;
  IF NEW.name_color IS DISTINCT FROM OLD.name_color THEN
    v_keys := array_append(v_keys, 'NAME_COLOR_EQUIPPED');
  END IF;

  IF array_length(v_keys, 1) IS NOT NULL THEN
    PERFORM public.evaluate_achievements(NEW.id, 'PROFILE', v_keys);
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.ach_eval_member_xp()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM public.evaluate_achievements(NEW.id, 'PROGRESSION');
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.ach_eval_row()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  g text := CASE TG_TABLE_NAME
    WHEN 'reading' THEN 'READING'
    WHEN 'library' THEN 'LIBRARY'
    WHEN 'comments' THEN 'COMMENTS'
    WHEN 'member_inventory' THEN 'SHOP'
    WHEN 'member_achievement_activities' THEN 'ACTIVITY'
    ELSE 'ALL'
  END;
BEGIN
  IF TG_TABLE_NAME = 'reading' THEN
    IF TG_OP = 'INSERT'
       OR (NEW.completed_at IS NOT NULL AND OLD.completed_at IS NULL)
       OR (coalesce(NEW.active_read_seconds, 0) >= 1800 AND coalesce(OLD.active_read_seconds, 0) < 1800) THEN
      PERFORM public.evaluate_achievements(NEW.user_id, 'READING');
    END IF;
    RETURN NEW;
  END IF;
  PERFORM public.evaluate_achievements(NEW.user_id, g);
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.ach_eval_comment_like()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_author uuid;
BEGIN
  SELECT user_id INTO v_author FROM public.comments WHERE id = NEW.comment_id;
  IF v_author IS NOT NULL AND v_author <> NEW.user_id THEN
    PERFORM public.evaluate_achievements(v_author, 'COMMENTS');
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.ach_eval_reaction()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_uid uuid;
BEGIN
  IF NEW.visitor_id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
    v_uid := NEW.visitor_id::uuid;
    IF EXISTS (SELECT 1 FROM public.members WHERE id = v_uid) THEN
      PERFORM public.evaluate_achievements(v_uid, 'SOCIAL');
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.ach_eval_follow()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM public.evaluate_achievements(NEW.follower_id, 'SOCIAL');
  PERFORM public.evaluate_achievements(NEW.following_id, 'SOCIAL');
  RETURN NEW;
END;
$$;

-- Remove duplicate profile trigger & install all clean triggers
DROP TRIGGER IF EXISTS ach_eval_profile ON public.members;
DROP TRIGGER IF EXISTS ach_eval_members ON public.members;
DROP TRIGGER IF EXISTS ach_eval_members_insert ON public.members;
DROP TRIGGER IF EXISTS ach_eval_members_xp ON public.members;
DROP TRIGGER IF EXISTS ach_eval_reading ON public.reading;
DROP TRIGGER IF EXISTS ach_eval_library ON public.library;
DROP TRIGGER IF EXISTS ach_eval_comments ON public.comments;
DROP TRIGGER IF EXISTS ach_eval_comment_likes ON public.comment_likes;
DROP TRIGGER IF EXISTS ach_eval_chapter_reactions ON public.chapter_reactions;
DROP TRIGGER IF EXISTS ach_eval_user_follows ON public.user_follows;
DROP TRIGGER IF EXISTS ach_eval_inventory ON public.member_inventory;
DROP TRIGGER IF EXISTS ach_eval_activities ON public.member_achievement_activities;

CREATE TRIGGER ach_eval_members_insert
  AFTER INSERT ON public.members
  FOR EACH ROW EXECUTE FUNCTION public.ach_eval_member_insert();

CREATE TRIGGER ach_eval_members
  AFTER UPDATE OF bio, avatar_id, banner_id, equipped_banner_id, equipped_comment_banner_id, equipped_title_id, avatar_frame_id, name_color
  ON public.members
  FOR EACH ROW EXECUTE FUNCTION public.ach_eval_member();

CREATE TRIGGER ach_eval_members_xp
  AFTER UPDATE OF xp, season_xp ON public.members
  FOR EACH ROW
  WHEN (
    pg_trigger_depth() = 0
    AND current_setting('nox.in_ach_eval', true) IS DISTINCT FROM '1'
    AND (NEW.xp IS DISTINCT FROM OLD.xp OR NEW.season_xp IS DISTINCT FROM OLD.season_xp)
  )
  EXECUTE FUNCTION public.ach_eval_member_xp();

CREATE TRIGGER ach_eval_reading
  AFTER INSERT OR UPDATE ON public.reading
  FOR EACH ROW EXECUTE FUNCTION public.ach_eval_row();

CREATE TRIGGER ach_eval_library
  AFTER INSERT OR UPDATE ON public.library
  FOR EACH ROW EXECUTE FUNCTION public.ach_eval_row();

CREATE TRIGGER ach_eval_comments
  AFTER INSERT ON public.comments
  FOR EACH ROW EXECUTE FUNCTION public.ach_eval_row();

CREATE TRIGGER ach_eval_comment_likes
  AFTER INSERT ON public.comment_likes
  FOR EACH ROW EXECUTE FUNCTION public.ach_eval_comment_like();

CREATE TRIGGER ach_eval_chapter_reactions
  AFTER INSERT ON public.chapter_reactions
  FOR EACH ROW EXECUTE FUNCTION public.ach_eval_reaction();

CREATE TRIGGER ach_eval_user_follows
  AFTER INSERT ON public.user_follows
  FOR EACH ROW EXECUTE FUNCTION public.ach_eval_follow();

CREATE TRIGGER ach_eval_inventory
  AFTER INSERT ON public.member_inventory
  FOR EACH ROW EXECUTE FUNCTION public.ach_eval_row();

CREATE TRIGGER ach_eval_activities
  AFTER INSERT ON public.member_achievement_activities
  FOR EACH ROW EXECUTE FUNCTION public.ach_eval_row();

REVOKE ALL ON FUNCTION public.achievement_condition_group(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.achievement_metrics(uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.evaluate_achievements(uuid, text, text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.record_reading_heartbeat(uuid, uuid, text, integer, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.record_reading_heartbeat_at(uuid, uuid, text, integer, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.ach_eval_member_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.ach_eval_member() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.ach_eval_member_xp() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.ach_eval_row() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.ach_eval_comment_like() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.ach_eval_reaction() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.ach_eval_follow() FROM PUBLIC;

DO $$
BEGIN
  IF to_regrole('nox_app') IS NOT NULL THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.achievement_condition_group(text) TO nox_app';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.achievement_metrics(uuid, timestamptz) TO nox_app';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.evaluate_achievements(uuid, text, text[]) TO nox_app';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.record_reading_heartbeat(uuid, uuid, text, integer, text) TO nox_app';
  END IF;
END $$;

COMMIT;
