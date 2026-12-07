-- Preserve manual read/unread strict Anti-XP contract:
-- When batch manual marking runs via WITH cfg AS (SELECT set_config('nox.skip_reading_ach_eval', '1', true)),
-- the AFTER INSERT/UPDATE trigger on public.reading skips achievement evaluation so manual checkmarks award 0 XP.
-- Normal reading sessions in the Reader / Mihon leave the setting unset and continue evaluating achievements normally.

CREATE OR REPLACE FUNCTION public.ach_eval_row()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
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
    IF pg_catalog.current_setting('nox.skip_reading_ach_eval', true) = '1' THEN
      RETURN NEW;
    END IF;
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
$function$;
