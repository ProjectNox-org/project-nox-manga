-- Phase A fixture: pre-migration schema for the chapter e-mail relay tests.
--
-- This file is applied with a single fixed pg.Client in a DISPOSABLE cluster.
-- It creates the roles before any schema DDL, then the minimal verbatim
-- schema. The original legacy e-mail trigger and the chapter fan-out trigger
-- are applied from their real migrations immediately after this file by the
-- test, so T8/T12 compare against the actual historical bodies (no copy drift).
--
-- Deliberately NOT here: Importer tables, production data, DROP DATABASE.

DO $do$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_app') THEN
    CREATE ROLE nox_app LOGIN PASSWORD 'nox_app_local';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_outsider') THEN
    CREATE ROLE nox_outsider NOLOGIN;
  END IF;
END $do$;

CREATE SCHEMA IF NOT EXISTS auth;
CREATE TABLE IF NOT EXISTS auth.users (
  id uuid PRIMARY KEY,
  email text,
  email_confirmed_at timestamptz
);
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
$$;

CREATE TABLE IF NOT EXISTS public.members (
  id uuid PRIMARY KEY,
  username text,
  display_name text
);
CREATE TABLE IF NOT EXISTS public.scans (id uuid PRIMARY KEY);
CREATE TABLE IF NOT EXISTS public.works (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL DEFAULT '',
  published boolean NOT NULL DEFAULT false
);
CREATE TABLE IF NOT EXISTS public.chapters (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_id uuid NOT NULL REFERENCES public.works(id) ON DELETE CASCADE,
  number numeric(8,2) NOT NULL CHECK (number >= 0),
  title text NOT NULL DEFAULT '',
  published_at timestamptz,
  source_id uuid UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(work_id, number)
);
CREATE TABLE IF NOT EXISTS public.library (
  user_id uuid REFERENCES public.members(id) ON DELETE CASCADE,
  work_id uuid REFERENCES public.works(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'READING' CHECK (status IN ('READING','PLANNED','COMPLETED')),
  favorite boolean NOT NULL DEFAULT false,
  following boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(user_id, work_id)
);
CREATE TABLE IF NOT EXISTS public.notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
  kind text NOT NULL DEFAULT 'system',
  body text NOT NULL DEFAULT '',
  href text NOT NULL DEFAULT '/' CHECK (href ~ '^/'),
  dedupe_key text NOT NULL,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  actor_user_id uuid REFERENCES public.members(id) ON DELETE SET NULL,
  title text,
  type text NOT NULL DEFAULT 'SYSTEM',
  entity_type text,
  entity_id text,
  priority text NOT NULL DEFAULT 'NORMAL' CHECK (priority IN ('URGENT','NORMAL','INFO')),
  scan_id uuid REFERENCES public.scans(id) ON DELETE CASCADE,
  context text,
  UNIQUE(user_id, dedupe_key)
);

-- Legacy queue (base + the ALTERs the legacy trigger depends on).
CREATE TABLE IF NOT EXISTS public.scan_email_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scan_id uuid REFERENCES public.scans(id) ON DELETE CASCADE,
  notification_id uuid REFERENCES public.notifications(id) ON DELETE CASCADE,
  recipient_user_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
  recipient_email text NOT NULL,
  subject text NOT NULL,
  html_body text NOT NULL,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','PROCESSING','SENT','FAILED','CANCELLED')),
  attempts int NOT NULL DEFAULT 0,
  last_error text,
  idempotency_key text UNIQUE,
  scheduled_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  provider_message_id text,
  delivery_status text NOT NULL DEFAULT 'QUEUED',
  priority text NOT NULL DEFAULT 'NORMAL' CHECK (priority IN ('HIGH','NORMAL','LOW')),
  claimed_at timestamptz,
  claimed_by text,
  lease_expires_at timestamptz
);

-- Live YSQL queue (verbatim shape; the claim is replaced by the migration).
CREATE TABLE IF NOT EXISTS public.scan_email_outbox_ysql (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scan_id uuid REFERENCES public.scans(id) ON DELETE CASCADE,
  recipient_user_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
  recipient_email text NOT NULL,
  subject text NOT NULL,
  html_body text NOT NULL,
  status text NOT NULL DEFAULT 'PENDING',
  delivery_status text NOT NULL DEFAULT 'QUEUED',
  priority text NOT NULL DEFAULT 'NORMAL',
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  idempotency_key text NOT NULL UNIQUE,
  scheduled_at timestamptz NOT NULL DEFAULT now(),
  send_started_at timestamptz,
  provider_request_key text,
  provider_message_id text,
  lease_expires_at timestamptz,
  worker_id text,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION public.claim_scan_email_outbox_ysql(
  p_limit integer DEFAULT 20,
  p_specific_id uuid DEFAULT NULL,
  p_lease_seconds integer DEFAULT 300,
  p_worker_id text DEFAULT 'scan-mailer'
) RETURNS SETOF public.scan_email_outbox_ysql LANGUAGE plpgsql AS $$
BEGIN
  RETURN QUERY
  WITH candidates AS (
    SELECT id
    FROM public.scan_email_outbox_ysql
    WHERE (p_specific_id IS NULL AND status = 'PENDING'
      AND scheduled_at <= now() AND (lease_expires_at IS NULL OR lease_expires_at < now()))
       OR (p_specific_id IS NOT NULL AND id = p_specific_id AND status IN ('PENDING', 'PROCESSING'))
    ORDER BY CASE priority WHEN 'HIGH' THEN 0 WHEN 'NORMAL' THEN 1 ELSE 2 END,
      scheduled_at, created_at
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 20), 100))
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.scan_email_outbox_ysql o
  SET status = 'PROCESSING', attempts = o.attempts + 1,
      worker_id = p_worker_id,
      lease_expires_at = now() + make_interval(secs => GREATEST(30, p_lease_seconds))
  WHERE o.id IN (SELECT id FROM candidates)
  RETURNING o.*;
END;
$$;

-- RLS is real: the app role only sees/edits its own rows; the count/relay
-- functions are SECURITY DEFINER (owner) so they see the whole queue.
ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS notifications_select_own ON public.notifications;
CREATE POLICY notifications_select_own ON public.notifications
  FOR SELECT TO nox_app USING (user_id = auth.uid());
DROP POLICY IF EXISTS notifications_update_own ON public.notifications;
CREATE POLICY notifications_update_own ON public.notifications
  FOR UPDATE TO nox_app USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());

GRANT USAGE ON SCHEMA public, auth TO nox_app;
GRANT SELECT, INSERT, UPDATE ON public.notifications TO nox_app;
GRANT SELECT, INSERT, UPDATE ON public.scan_email_outbox_ysql TO nox_app;
GRANT INSERT, SELECT ON public.chapters, public.library, public.works, public.scans TO nox_app;
GRANT EXECUTE ON FUNCTION public.claim_scan_email_outbox_ysql(integer, uuid, integer, text) TO nox_app;

-- Seeds: three members, one work, one chapter, two followers (one without an
-- address) and one non-follower. account_email_outbox is created by its own
-- migration in the test and stays empty, ready for the real account round.
INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('11111111-1111-4111-8111-111111111111', 'qa@example.test', now()),
  ('22222222-2222-4222-8222-222222222222', 'reader@example.test', now()),
  ('33333333-3333-4333-8333-333333333333', NULL, now())
ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email;

INSERT INTO public.members (id, username, display_name) VALUES
  ('11111111-1111-4111-8111-111111111111', 'qa', 'QA User'),
  ('22222222-2222-4222-8222-222222222222', 'reader', 'Reader Two'),
  ('33333333-3333-4333-8333-333333333333', 'noemail', 'No Email')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.works (id, title, published) VALUES
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Fixture Work', true)
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.library (user_id, work_id, status, favorite, following) VALUES
  ('11111111-1111-4111-8111-111111111111', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'READING', false, true),
  ('22222222-2222-4222-8222-222222222222', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'PLANNED', true, false)
ON CONFLICT (user_id, work_id) DO NOTHING;
