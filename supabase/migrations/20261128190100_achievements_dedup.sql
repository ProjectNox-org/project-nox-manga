\set ON_ERROR_STOP on
BEGIN;
ALTER TABLE achievements ADD COLUMN IF NOT EXISTS canonical_id text;
ALTER TABLE achievements ADD COLUMN IF NOT EXISTS retired_at timestamptz;
CREATE TABLE IF NOT EXISTS achievement_dedup_audit (
  retired_id text PRIMARY KEY, canonical_id text NOT NULL, retired_at timestamptz NOT NULL DEFAULT now(),
  condition_type text, condition_value int, xp_retired int, xp_canonical int, reason text
);
INSERT INTO achievement_dedup_audit(retired_id, canonical_id, condition_type, condition_value, xp_retired, xp_canonical, reason)
SELECT l.id, c.id, l.condition_type, l.condition_value, l.xp_reward, c.xp_reward,
       'mesma metrica+limiar; canonico preservado, legado aposentado'
FROM achievements l JOIN achievements c ON c.id = CASE l.id
  WHEN 'reader_100' THEN 'read_100' WHEN 'reader_1000' THEN 'read_1000'
  WHEN 'reader_250' THEN 'read_250' WHEN 'reader_5' THEN 'read_5'
  WHEN 'reader_500' THEN 'read_500' WHEN 'lib_5' THEN 'library_5'
  WHEN 'lib_50' THEN 'library_50' WHEN 'completed_1' THEN 'complete_1'
  WHEN 'completed_3' THEN 'complete_3' WHEN 'completed_5' THEN 'complete_5'
  WHEN 'completed_10' THEN 'complete_10' WHEN 'first_page' THEN 'read_1' END
WHERE l.id IN ('reader_100','reader_1000','reader_250','reader_5','reader_500','lib_5','lib_50','completed_1','completed_3','completed_5','completed_10','first_page')
ON CONFLICT (retired_id) DO NOTHING;
UPDATE achievements a SET canonical_id = d.canonical_id, retired_at = coalesce(a.retired_at, now())
FROM achievement_dedup_audit d WHERE a.id = d.retired_id;
CREATE OR REPLACE FUNCTION public.evaluate_achievements(p_user uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE m jsonb := public.achievement_metrics(p_user); a record; v integer; out jsonb := '[]'::jsonb; ins integer;
BEGIN
  IF m = '{}'::jsonb THEN RETURN out; END IF;
  FOR a IN SELECT id,title,condition_type,condition_value,xp_reward FROM achievements WHERE retired_at IS NULL LOOP
    v := coalesce((m->>upper(a.condition_type))::int, (m->>a.condition_type)::int, NULL);
    CONTINUE WHEN v IS NULL OR v < a.condition_value;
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
