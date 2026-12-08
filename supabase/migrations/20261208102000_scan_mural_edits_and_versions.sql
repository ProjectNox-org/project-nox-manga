-- #50: Scan Mural edits metadata & immutable version history table.
-- Idempotent & safe across PG18, YugabyteDB YSQL, and Supabase roles.

ALTER TABLE public.scan_mural_posts
  ADD COLUMN IF NOT EXISTS edited_at timestamptz,
  ADD COLUMN IF NOT EXISTS edited_by uuid REFERENCES public.members(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS public.scan_mural_post_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id uuid NOT NULL REFERENCES public.scan_mural_posts(id) ON DELETE CASCADE,
  scan_id uuid NOT NULL REFERENCES public.scans(id) ON DELETE CASCADE,
  version_number integer NOT NULL,
  title text NOT NULL,
  content text NOT NULL,
  post_type text NOT NULL,
  edited_by uuid REFERENCES public.members(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_scan_mural_post_versions_post
  ON public.scan_mural_post_versions (post_id, version_number DESC);

CREATE INDEX IF NOT EXISTS idx_scan_mural_post_versions_scan
  ON public.scan_mural_post_versions (scan_id, created_at DESC);

REVOKE ALL ON public.scan_mural_post_versions FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_app') THEN
    REVOKE ALL ON public.scan_mural_post_versions FROM nox_app;
    GRANT SELECT, INSERT ON public.scan_mural_post_versions TO nox_app;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_readonly') THEN
    GRANT SELECT ON public.scan_mural_post_versions TO nox_readonly;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_worker') THEN
    GRANT SELECT ON public.scan_mural_post_versions TO nox_worker;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated')
     AND to_regprocedure('auth.uid()') IS NOT NULL THEN
    ALTER TABLE public.scan_mural_post_versions ENABLE ROW LEVEL SECURITY;

    REVOKE ALL ON public.scan_mural_post_versions FROM anon, authenticated;
    GRANT SELECT ON public.scan_mural_post_versions TO authenticated;

    DROP POLICY IF EXISTS scan_mural_post_versions_select ON public.scan_mural_post_versions;
    CREATE POLICY scan_mural_post_versions_select ON public.scan_mural_post_versions
      FOR SELECT TO authenticated
      USING (
        EXISTS (
          SELECT 1
          FROM public.scan_members sm
          WHERE sm.scan_id = scan_mural_post_versions.scan_id
            AND sm.user_id = auth.uid()
            AND sm.role IN ('OWNER', 'ADMIN', 'MANAGER')
            AND COALESCE(sm.hidden_by_admin, false) = false
        )
        OR EXISTS (
          SELECT 1
          FROM public.access_roles ar
          WHERE ar.user_id = auth.uid()
            AND ar.role IN ('ADMIN', 'MODERATOR')
            AND ar.suspended = false
        )
      );
  ELSE
    ALTER TABLE public.scan_mural_post_versions DISABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS scan_mural_post_versions_select ON public.scan_mural_post_versions;
  END IF;
END
$$;

-- Rollback (down) SQL:
-- DROP POLICY IF EXISTS scan_mural_post_versions_select ON public.scan_mural_post_versions;
-- DROP INDEX IF EXISTS public.idx_scan_mural_post_versions_scan;
-- DROP INDEX IF EXISTS public.idx_scan_mural_post_versions_post;
-- DROP TABLE IF EXISTS public.scan_mural_post_versions;
-- ALTER TABLE public.scan_mural_posts DROP COLUMN IF EXISTS edited_by, DROP COLUMN IF EXISTS edited_at;
