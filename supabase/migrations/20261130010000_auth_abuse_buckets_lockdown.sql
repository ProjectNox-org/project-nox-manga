-- Lockdown for the server-only abuse counters.
--
-- Additive on purpose: 20261130000000_auth_abuse_buckets.sql is already in the
-- migration ledger, so its checksum must never change. This migration carries
-- the hardening that was almost folded into it.
--
-- Postgres/Supabase path: RLS default-deny plus no table privileges for the
-- roles that reach the database through PostgREST. service_role is revoked on
-- purpose: it carries BYPASSRLS, so a grant there would expose subject hashes
-- over the API, and nothing in this repo reads this table through the service
-- client (src/lib/server/auth-abuse-limit.ts uses withYugabyteTransaction).
-- nox_app is optional: it only exists where the app role is provisioned, and
-- it is the one non-owner role allowed to run the ensure/bump/gc DML.
--
-- Deliberate: no FORCE ROW LEVEL SECURITY. The owner connection (migrations and
-- admin tooling) must keep working, and YSQL support for FORCE RLS is not
-- verified here.

ALTER TABLE public.auth_abuse_buckets ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.auth_abuse_buckets FROM PUBLIC;

DO $do$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.auth_abuse_buckets FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.auth_abuse_buckets FROM authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.auth_abuse_buckets FROM service_role';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.auth_abuse_buckets TO nox_app';
    EXECUTE 'DROP POLICY IF EXISTS nox_app_all ON public.auth_abuse_buckets';
    EXECUTE 'CREATE POLICY nox_app_all ON public.auth_abuse_buckets FOR ALL TO nox_app USING (true) WITH CHECK (true)';
  END IF;
END $do$;
