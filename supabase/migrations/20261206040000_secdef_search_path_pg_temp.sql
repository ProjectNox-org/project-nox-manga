-- B-071: SECURITY DEFINER functions owned by postgres must pin pg_temp LAST in search_path.
-- If pg_temp is absent it is searched FIRST for relations, so any login role can shadow a table
-- with a temp table + trigger and run code as the function owner (superuser).

CREATE OR REPLACE FUNCTION public.nox_secdef_search_path_fix(p_oid oid)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_path text;
BEGIN
  SELECT substr(c, length('search_path=') + 1) INTO v_path
  FROM pg_proc p, unnest(p.proconfig) c
  WHERE p.oid = p_oid AND c LIKE 'search_path=%';

  IF v_path IS NULL THEN
    v_path := 'public';
  ELSIF v_path IN ('""', '') THEN
    v_path := NULL;
  ELSIF v_path ~ '(^|,\s*)pg_temp\s*$' THEN
    RETURN;
  END IF;

  EXECUTE format('ALTER FUNCTION %s SET search_path = %s', p_oid::regprocedure,
                 coalesce(v_path || ', ', '') || 'pg_temp');
END
$$;

DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE p.prosecdef AND p.prokind IN ('f', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  LOOP
    PERFORM public.nox_secdef_search_path_fix(r.oid);
  END LOOP;
END
$$;

-- Keep the invariant for functions created or replaced by later migrations.
CREATE OR REPLACE FUNCTION public.nox_secdef_search_path_guard()
RETURNS event_trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT c.objid FROM pg_event_trigger_ddl_commands() c
    JOIN pg_proc p ON p.oid = c.objid
    WHERE c.classid = 'pg_proc'::regclass AND p.prosecdef
  LOOP
    PERFORM public.nox_secdef_search_path_fix(r.objid);
  END LOOP;
END
$$;

DROP EVENT TRIGGER IF EXISTS nox_secdef_search_path_guard;
CREATE EVENT TRIGGER nox_secdef_search_path_guard ON ddl_command_end
  WHEN TAG IN ('CREATE FUNCTION', 'ALTER FUNCTION', 'CREATE PROCEDURE', 'ALTER PROCEDURE')
  EXECUTE FUNCTION public.nox_secdef_search_path_guard();
