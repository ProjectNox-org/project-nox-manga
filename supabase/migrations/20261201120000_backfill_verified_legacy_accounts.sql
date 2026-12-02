-- Surgical, idempotent backfill of legacy verified accounts migrated before
-- auth.users.email_confirmed_at was populated.
--
-- Scope: ONLY rows where auth.users.email_confirmed_at IS NULL AND the legacy
-- public."user" table already recorded "emailVerified" = true for the same id.
-- Unverified accounts, empty-password shells, and accounts without proof of
-- verification remain untouched.

DO $do$
BEGIN
  IF to_regclass('auth.users') IS NOT NULL AND to_regclass('public."user"') IS NOT NULL THEN
    UPDATE auth.users u
       SET email_confirmed_at = COALESCE(pu."updatedAt", pu."createdAt", u.created_at, now()),
           updated_at = COALESCE(u.updated_at, now())
      FROM public."user" pu
     WHERE pu.id::text = u.id::text
       AND pu."emailVerified" IS TRUE
       AND u.email_confirmed_at IS NULL;
  END IF;
END $do$;
