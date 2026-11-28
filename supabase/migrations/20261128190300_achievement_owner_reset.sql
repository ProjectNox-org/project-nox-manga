\set ON_ERROR_STOP on
BEGIN;
CREATE TABLE IF NOT EXISTS public.achievement_user_resets (
  user_id uuid PRIMARY KEY, reset_at timestamptz NOT NULL DEFAULT now(), baseline jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE TABLE IF NOT EXISTS public.achievement_owner_cleanup_bak_20261128 (
  kind text, payload jsonb, created_at timestamptz DEFAULT now()
);
INSERT INTO public.achievement_owner_cleanup_bak_20261128(kind,payload)
  SELECT 'grant', to_jsonb(m) FROM member_achievements m WHERE user_id='732fbe87-5040-41fb-9983-0aedb2af44c8';
INSERT INTO public.achievement_owner_cleanup_bak_20261128(kind,payload)
  SELECT 'event', to_jsonb(e) FROM achievement_unlock_events e WHERE user_id='732fbe87-5040-41fb-9983-0aedb2af44c8';
INSERT INTO public.achievement_owner_cleanup_bak_20261128(kind,payload)
  SELECT 'award', to_jsonb(a) FROM xp_awards a WHERE user_id='732fbe87-5040-41fb-9983-0aedb2af44c8' AND source='ACHIEVEMENT';
SELECT coalesce(sum(amount),0) AS revert_xp FROM xp_awards WHERE user_id='732fbe87-5040-41fb-9983-0aedb2af44c8' AND source='ACHIEVEMENT';
\echo revert_from_awards
DELETE FROM member_achievements WHERE user_id='732fbe87-5040-41fb-9983-0aedb2af44c8';
DELETE FROM achievement_unlock_events WHERE user_id='732fbe87-5040-41fb-9983-0aedb2af44c8';
DELETE FROM xp_awards WHERE user_id='732fbe87-5040-41fb-9983-0aedb2af44c8' AND source='ACHIEVEMENT';
UPDATE members SET
  xp = greatest(0, coalesce(xp,0) - (SELECT coalesce(sum((payload->>'amount')::int),0) FROM achievement_owner_cleanup_bak_20261128 WHERE kind='award')),
  season_xp = greatest(0, coalesce(season_xp,0) - (SELECT coalesce(sum((payload->>'amount')::int),0) FROM achievement_owner_cleanup_bak_20261128 WHERE kind='award')),
  lifetime_xp = greatest(0, coalesce(lifetime_xp,0) - (SELECT coalesce(sum((payload->>'amount')::int),0) FROM achievement_owner_cleanup_bak_20261128 WHERE kind='award'))
WHERE id='732fbe87-5040-41fb-9983-0aedb2af44c8';
INSERT INTO achievement_user_resets(user_id, reset_at, baseline)
VALUES ('732fbe87-5040-41fb-9983-0aedb2af44c8', now(), public.achievement_metrics('732fbe87-5040-41fb-9983-0aedb2af44c8'))
ON CONFLICT (user_id) DO UPDATE SET reset_at=excluded.reset_at, baseline=excluded.baseline;
CREATE OR REPLACE FUNCTION public.evaluate_achievements(p_user uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE m jsonb := public.achievement_metrics(p_user); base jsonb := '{}'::jsonb; a record; v integer; b integer; out jsonb := '[]'::jsonb; ins integer;
BEGIN
  IF m = '{}'::jsonb THEN RETURN out; END IF;
  SELECT baseline INTO base FROM achievement_user_resets WHERE user_id=p_user;
  FOR a IN SELECT id,title,condition_type,condition_value,xp_reward FROM achievements WHERE retired_at IS NULL LOOP
    v := coalesce((m->>upper(a.condition_type))::int, (m->>a.condition_type)::int, NULL);
    CONTINUE WHEN v IS NULL OR v < a.condition_value;
    b := coalesce((base->>upper(a.condition_type))::int, (base->>a.condition_type)::int, NULL);
    CONTINUE WHEN b IS NOT NULL AND v <= b;
    INSERT INTO member_achievements(user_id, achievement_id, unlocked_at) VALUES (p_user, a.id, now()) ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS ins = ROW_COUNT; CONTINUE WHEN ins = 0;
    INSERT INTO achievement_unlock_events(user_id, achievement_id, xp) VALUES (p_user, a.id, a.xp_reward) ON CONFLICT DO NOTHING;
    IF a.xp_reward > 0 THEN
      UPDATE members SET xp=coalesce(xp,0)+a.xp_reward, season_xp=coalesce(season_xp,0)+a.xp_reward, lifetime_xp=coalesce(lifetime_xp,0)+a.xp_reward WHERE id=p_user;
      INSERT INTO xp_awards(user_id, source, amount, meta, created_at) VALUES (p_user,'ACHIEVEMENT',a.xp_reward,jsonb_build_object('achievement_id',a.id),now());
    END IF;
    out := out || jsonb_build_array(jsonb_build_object('id',a.id,'title',a.title,'xp',a.xp_reward));
  END LOOP;
  RETURN out;
END $$;
COMMIT;
