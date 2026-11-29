BEGIN;
CREATE TABLE IF NOT EXISTS public.achievement_unlock_events (
  id bigserial PRIMARY KEY,
  user_id uuid NOT NULL,
  achievement_id text NOT NULL,
  xp integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  seen_at timestamptz,
  UNIQUE (user_id, achievement_id)
);
DO $$
BEGIN
  IF to_regrole('nox_app') IS NOT NULL THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON public.achievement_unlock_events TO nox_app';
    EXECUTE 'GRANT USAGE, SELECT ON SEQUENCE public.achievement_unlock_events_id_seq TO nox_app';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.achievement_metrics(p_user uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE m jsonb;
BEGIN
  SELECT jsonb_build_object(
    'ACCOUNT_CREATED', 1,
    'PROFILE_UPDATED', CASE WHEN coalesce(bio,'') <> '' THEN 1 ELSE 0 END,
    'AVATAR_UPLOADED', CASE WHEN avatar_id IS NOT NULL THEN 1 ELSE 0 END,
    'BANNER_UPLOADED', CASE WHEN banner_id IS NOT NULL THEN 1 ELSE 0 END,
    'BANNER_EQUIPPED', CASE WHEN equipped_banner_id IS NOT NULL THEN 1 ELSE 0 END,
    'TITLE_EQUIPPED', CASE WHEN equipped_title_id IS NOT NULL THEN 1 ELSE 0 END,
    'FRAME_EQUIPPED', CASE WHEN avatar_frame_id IS NOT NULL THEN 1 ELSE 0 END,
    'NAME_COLOR_EQUIPPED', CASE WHEN name_color IS NOT NULL AND name_color <> '' THEN 1 ELSE 0 END,
    'CHAPTERS_READ', (SELECT count(DISTINCT r.chapter_id) FROM reading r WHERE r.user_id = p_user AND r.completed_at IS NOT NULL),
    'WORKS_STARTED', (SELECT count(DISTINCT c.work_id) FROM reading r JOIN chapters c ON c.id=r.chapter_id WHERE r.user_id=p_user),
    'COMMENTS_POSTED', (SELECT count(*) FROM comments c WHERE c.user_id=p_user),
    'LIKES_RECEIVED', (SELECT count(*) FROM comment_likes cl JOIN comments c ON c.id=cl.comment_id WHERE c.user_id=p_user),
    'FAVORITES_COUNT', (SELECT count(*) FROM library l WHERE l.user_id=p_user AND l.favorite=true),
    'LIBRARY_COUNT', (SELECT count(*) FROM library l WHERE l.user_id=p_user),
    'ITEMS_PURCHASED', (SELECT count(*) FROM member_inventory mi WHERE mi.user_id=p_user),
    'DISTANT_SKY_CHAPTERS', (SELECT count(DISTINCT r.chapter_id) FROM reading r JOIN chapters c ON c.id=r.chapter_id JOIN works w ON w.id=c.work_id WHERE r.user_id=p_user AND r.completed_at IS NOT NULL AND w.slug='distant-sky')
  ) INTO m FROM members WHERE id=p_user;
  RETURN coalesce(m,'{}'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION public.evaluate_achievements(p_user uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE
  m jsonb := public.achievement_metrics(p_user);
  a record; v integer; out jsonb := '[]'::jsonb; ins integer;
BEGIN
  IF m = '{}'::jsonb THEN RETURN out; END IF;
  FOR a IN SELECT id,title,condition_type,condition_value,xp_reward FROM achievements LOOP
    v := coalesce((m->>upper(a.condition_type))::int, (m->>a.condition_type)::int, NULL);
    CONTINUE WHEN v IS NULL OR v < a.condition_value;
    INSERT INTO member_achievements(user_id, achievement_id, unlocked_at)
      VALUES (p_user, a.id, now()) ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS ins = ROW_COUNT;
    CONTINUE WHEN ins = 0;
    INSERT INTO achievement_unlock_events(user_id, achievement_id, xp) VALUES (p_user, a.id, a.xp_reward) ON CONFLICT DO NOTHING;
    IF a.xp_reward > 0 THEN
      UPDATE members SET xp = coalesce(xp,0)+a.xp_reward,
        season_xp = coalesce(season_xp,0)+a.xp_reward,
        lifetime_xp = coalesce(lifetime_xp,0)+a.xp_reward
        WHERE id=p_user;
      INSERT INTO xp_awards(user_id, source, amount, meta, created_at)
        VALUES (p_user, 'ACHIEVEMENT', a.xp_reward, jsonb_build_object('achievement_id',a.id), now());
    END IF;
    out := out || jsonb_build_array(jsonb_build_object('id',a.id,'title',a.title,'xp',a.xp_reward));
  END LOOP;
  RETURN out;
END $$;
DO $$
BEGIN
  IF to_regrole('nox_app') IS NOT NULL THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.achievement_metrics(uuid) TO nox_app';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.evaluate_achievements(uuid) TO nox_app';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.ach_eval_row() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  PERFORM public.evaluate_achievements(NEW.user_id);
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS ach_eval_reading ON reading;
CREATE TRIGGER ach_eval_reading AFTER INSERT OR UPDATE ON reading FOR EACH ROW EXECUTE FUNCTION public.ach_eval_row();
DROP TRIGGER IF EXISTS ach_eval_library ON library;
CREATE TRIGGER ach_eval_library AFTER INSERT OR UPDATE ON library FOR EACH ROW EXECUTE FUNCTION public.ach_eval_row();
DROP TRIGGER IF EXISTS ach_eval_comments ON comments;
CREATE TRIGGER ach_eval_comments AFTER INSERT ON comments FOR EACH ROW EXECUTE FUNCTION public.ach_eval_row();
CREATE OR REPLACE FUNCTION public.ach_eval_member() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  PERFORM public.evaluate_achievements(NEW.id);
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS ach_eval_members ON members;
CREATE TRIGGER ach_eval_members AFTER UPDATE OF bio, avatar_id, banner_id, equipped_banner_id, equipped_title_id, avatar_frame_id, name_color ON members FOR EACH ROW EXECUTE FUNCTION public.ach_eval_member();
COMMIT;
