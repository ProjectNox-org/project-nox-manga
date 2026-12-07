-- Enforce structural integrity between public.members and public.access_roles
-- 1. Backfill missing access_roles rows for any existing member
INSERT INTO public.access_roles (user_id, role, suspended)
SELECT m.id, 'USER', false
FROM public.members m
LEFT JOIN public.access_roles ar ON ar.user_id = m.id
WHERE ar.user_id IS NULL
ON CONFLICT (user_id) DO NOTHING;

-- 2. Remove any residual access_roles row without a corresponding member
DELETE FROM public.access_roles ar
WHERE NOT EXISTS (
  SELECT 1 FROM public.members m WHERE m.id = ar.user_id
);

-- 3. Add FK ON DELETE CASCADE so member deletions can never leave orphan roles
DO $do$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.access_roles'::regclass
      AND contype = 'f'
      AND conname = 'access_roles_user_id_fkey'
  ) THEN
    ALTER TABLE public.access_roles
      ADD CONSTRAINT access_roles_user_id_fkey
      FOREIGN KEY (user_id) REFERENCES public.members(id) ON DELETE CASCADE;
  END IF;
END
$do$;

-- 4. Automatically guarantee a baseline 'USER' access_roles row on every member insert
CREATE OR REPLACE FUNCTION public.ensure_member_access_role()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  INSERT INTO public.access_roles (user_id, role, suspended)
  VALUES (NEW.id, 'USER', false)
  ON CONFLICT (user_id) DO NOTHING;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.ensure_member_access_role() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_members_ensure_access_role ON public.members;
CREATE TRIGGER trg_members_ensure_access_role
  AFTER INSERT ON public.members
  FOR EACH ROW
  EXECUTE FUNCTION public.ensure_member_access_role();
