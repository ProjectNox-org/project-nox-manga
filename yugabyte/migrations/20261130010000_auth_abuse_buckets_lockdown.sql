-- Lockdown for the server-only abuse counters.
--
-- Additive on purpose: 20261130000000_auth_abuse_buckets.sql is already in the
-- YSQL migration ledger, so its checksum must never change. This migration
-- carries the hardening that was almost folded into it.
--
-- YSQL path uses privileges only: RLS is NOT enabled here because this project
-- has no verified YSQL RLS behaviour and the deployed cluster must not be told
-- otherwise. The table is protected by removing every grant except the app
-- role's. Where the deployed connection role owns the table, owner privileges
-- still apply, so YSQL access control rests on the app credential and TLS, not
-- on RLS. Verified on PostgreSQL by scripts/test-auth-abuse-limit-postgres.mjs;
-- YSQL itself is unverified.
--
-- service_role, anon and authenticated only exist on Supabase-shaped clusters;
-- each revoke is skipped when the role is absent. nox_app is optional too.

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
  END IF;
END $do$;
