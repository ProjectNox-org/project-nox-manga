-- #34: Hardening privileges on public.comment_reactions (immutable reaction rows: SELECT, INSERT, DELETE only for nox_app; revoke PUBLIC and nox_importer).
-- Idempotent & safe across PG18, YugabyteDB YSQL, and Supabase roles.

REVOKE ALL ON public.comment_reactions FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_importer') THEN
    REVOKE ALL ON public.comment_reactions FROM nox_importer;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_app') THEN
    REVOKE UPDATE ON public.comment_reactions FROM nox_app;
    GRANT SELECT, INSERT, DELETE ON public.comment_reactions TO nox_app;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_readonly') THEN
    GRANT SELECT ON public.comment_reactions TO nox_readonly;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_worker') THEN
    GRANT SELECT ON public.comment_reactions TO nox_worker;
  END IF;
END
$$;

-- Rollback (down) SQL:
-- DO $$
-- BEGIN
--   IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_app') THEN
--     GRANT SELECT, INSERT, UPDATE, DELETE ON public.comment_reactions TO nox_app;
--   END IF;
--   IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_importer') THEN
--     GRANT SELECT, INSERT, UPDATE, DELETE ON public.comment_reactions TO nox_importer;
--   END IF;
-- END
-- $$;
