-- Migration: Cosmetics unification, 3-category titles, safe admin hierarchy (Lider > Moderador > Staff),
-- XP/Ranking consistency, and achievement trigger optimization.
-- Strictly additive & idempotent; preserves 100% of existing XP, purchases, roles, and achievements.

ALTER TABLE public.members
  ADD COLUMN IF NOT EXISTS equipped_site_title_id text,
  ADD COLUMN IF NOT EXISTS equipped_scan_title_id text;

-- Indexes to support recent administrative audit history in /admin/staff and /admin/gestao
CREATE INDEX IF NOT EXISTS idx_audit_log_created_at
  ON public.audit_log (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_log_action_created_at
  ON public.audit_log (action, created_at DESC);

-- One-time safe backfill of equipped_site_title_id for existing active site staff/admins
UPDATE public.members m
SET equipped_site_title_id = CASE ar.role
  WHEN 'ADMIN' THEN 'site_leader'
  WHEN 'MODERATOR' THEN 'site_moderator'
  WHEN 'STAFF_SITE' THEN 'site_staff'
  WHEN 'EDITOR' THEN 'site_staff'
  WHEN 'GERENTE' THEN 'site_staff'
  ELSE NULL
END
FROM public.access_roles ar
WHERE ar.user_id = m.id
  AND ar.suspended = false
  AND ar.role IN ('ADMIN', 'MODERATOR', 'STAFF_SITE', 'EDITOR', 'GERENTE')
  AND m.equipped_site_title_id IS NULL;

-- One-time safe backfill of equipped_scan_title_id for members with visible active scan affiliation
UPDATE public.members m
SET equipped_scan_title_id = picked.title_id
FROM (
  SELECT DISTINCT ON (sm.user_id)
    sm.user_id,
    'scan:' || sm.scan_id::text AS title_id
  FROM public.scan_members sm
  JOIN public.scans s ON s.id = sm.scan_id
  WHERE s.status = 'ACTIVE'
    AND sm.hidden_by_admin = false
    AND sm.is_public = true
  ORDER BY
    sm.user_id,
    CASE sm.role WHEN 'OWNER' THEN 1 WHEN 'ADMIN' THEN 2 ELSE 3 END,
    sm.created_at ASC
) picked
WHERE picked.user_id = m.id
  AND m.equipped_scan_title_id IS NULL
  AND COALESCE(m.admin_hide_scan_badges, false) = false
  AND COALESCE(m.privacy_show_scans, true) = true
  AND COALESCE(m.privacy_scan_mode, 'PRIMARY') <> 'NONE';

-- Preserve monotonic lifetime_xp and backfill legacy season_xp ONLY when no season reset has occurred,
-- guaranteeing post-reset season rankings and shop-spent xp balances are never inflated.
UPDATE public.members
SET lifetime_xp = GREATEST(COALESCE(lifetime_xp, 0), COALESCE(season_xp, 0), COALESCE(xp, 0))
WHERE COALESCE(lifetime_xp, 0) < GREATEST(COALESCE(season_xp, 0), COALESCE(xp, 0));

DO $$
DECLARE
  v_has_resets boolean := false;
BEGIN
  IF to_regclass('public.season_resets') IS NOT NULL THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.season_resets)' INTO v_has_resets;
  END IF;

  IF NOT v_has_resets THEN
    UPDATE public.members m
    SET season_xp = GREATEST(COALESCE(m.season_xp, 0), COALESCE(m.xp, 0))
    WHERE COALESCE(m.xp, 0) > COALESCE(m.season_xp, 0);
  END IF;
END $$;

-- Ensure award_xp returns both `xp` and `total_xp` so all frontend XP listeners stay consistent
CREATE OR REPLACE FUNCTION public.award_xp(
  p_user uuid,
  p_source text,
  p_amount integer,
  p_work uuid DEFAULT NULL::uuid,
  p_chapter uuid DEFAULT NULL::uuid,
  p_ref uuid DEFAULT NULL::uuid,
  p_cooldown_seconds integer DEFAULT 0,
  p_daily_limit integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  v_recent integer;
  v_today integer;
  v_inserted uuid;
  v_xp integer;
  v_today_sao date;
BEGIN
  IF p_user IS NULL OR p_amount IS NULL OR p_amount <= 0 OR p_source IS NULL THEN
    RETURN jsonb_build_object('awarded', false, 'reason', 'invalid');
  END IF;

  IF p_cooldown_seconds > 0 THEN
    SELECT count(*) INTO v_recent
    FROM public.xp_awards
    WHERE user_id = p_user
      AND source = p_source
      AND created_at > now() - make_interval(secs => p_cooldown_seconds);
    IF v_recent > 0 THEN
      RETURN jsonb_build_object('awarded', false, 'reason', 'cooldown');
    END IF;
  END IF;

  v_today_sao := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  IF p_daily_limit > 0 THEN
    SELECT count(*) INTO v_today
    FROM public.xp_awards
    WHERE user_id = p_user
      AND source = p_source
      AND (created_at AT TIME ZONE 'America/Sao_Paulo')::date = v_today_sao;
    IF v_today >= p_daily_limit THEN
      RETURN jsonb_build_object('awarded', false, 'reason', 'daily_limit');
    END IF;
  END IF;

  INSERT INTO public.xp_awards (id, user_id, chapter_id, work_id, ref_id, amount, source, created_at)
  VALUES (gen_random_uuid(), p_user, p_chapter, p_work, p_ref, p_amount, p_source, now())
  ON CONFLICT DO NOTHING
  RETURNING id INTO v_inserted;

  IF v_inserted IS NULL THEN
    RETURN jsonb_build_object('awarded', false, 'reason', 'duplicate');
  END IF;

  UPDATE public.members m
  SET xp = COALESCE(m.xp, 0) + p_amount,
      season_xp = COALESCE(m.season_xp, 0) + p_amount,
      lifetime_xp = COALESCE(m.lifetime_xp, 0) + p_amount
  WHERE m.id = p_user
  RETURNING m.xp INTO v_xp;

  IF v_xp IS NULL THEN
    RAISE EXCEPTION 'member_not_found_%', p_user;
  END IF;

  RETURN jsonb_build_object(
    'awarded', true,
    'amount', p_amount,
    'xp', v_xp,
    'total_xp', v_xp,
    'source', p_source
  );
END;
$function$;

-- Prevent redundant recursive evaluation when evaluate_achievements itself awards achievement XP
CREATE OR REPLACE FUNCTION public.ach_eval_member_xp()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $function$
BEGIN
  IF current_setting('nox.in_ach_eval', true) = '1' THEN
    RETURN NEW;
  END IF;
  PERFORM public.evaluate_achievements(NEW.id, 'PROGRESSION');
  RETURN NEW;
END;
$function$;
