-- Grant RLS policies on mihon_auth_codes and mihon_reading_sessions for runtime role nox_app

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_app') THEN
    DROP POLICY IF EXISTS nox_app_all ON public.mihon_auth_codes;
    CREATE POLICY nox_app_all ON public.mihon_auth_codes
      FOR ALL TO nox_app USING (true) WITH CHECK (true);

    DROP POLICY IF EXISTS nox_app_all ON public.mihon_reading_sessions;
    CREATE POLICY nox_app_all ON public.mihon_reading_sessions
      FOR ALL TO nox_app USING (true) WITH CHECK (true);
  END IF;
END $$;
