-- Migration: Legal consent versioning on members + persistent multi-provider quota,
-- Mailjet stored-contact guard, and recipient suppression registry (PG 18).
-- Strictly additive & idempotent.

ALTER TABLE public.members
  ADD COLUMN IF NOT EXISTS terms_version text,
  ADD COLUMN IF NOT EXISTS terms_accepted_at timestamptz,
  ADD COLUMN IF NOT EXISTS privacy_version_acknowledged text,
  ADD COLUMN IF NOT EXISTS privacy_acknowledged_at timestamptz;

CREATE TABLE IF NOT EXISTS public.email_provider_quota_counters (
  provider text NOT NULL,
  window_kind text NOT NULL,
  window_key text NOT NULL,
  used_count integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, window_kind, window_key),
  CONSTRAINT chk_email_quota_provider CHECK (provider IN ('brevo', 'sendpulse', 'mailjet', 'resend')),
  CONSTRAINT chk_email_quota_window CHECK (window_kind IN ('HOUR', 'DAY', 'MONTH')),
  CONSTRAINT chk_email_quota_nonneg CHECK (used_count >= 0)
);

CREATE TABLE IF NOT EXISTS public.email_provider_known_contacts (
  provider text NOT NULL,
  recipient_hash text NOT NULL,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, recipient_hash),
  CONSTRAINT chk_email_known_provider CHECK (provider IN ('brevo', 'sendpulse', 'mailjet', 'resend'))
);

CREATE INDEX IF NOT EXISTS idx_email_provider_known_contacts_provider
  ON public.email_provider_known_contacts (provider, first_seen_at);

CREATE TABLE IF NOT EXISTS public.email_recipient_suppressions (
  recipient_hash text NOT NULL,
  provider text NOT NULL,
  reason text NOT NULL,
  blocks_mandatory boolean NOT NULL DEFAULT false,
  last_event text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (recipient_hash, provider, reason),
  CONSTRAINT chk_email_suppression_provider CHECK (provider IN ('brevo', 'sendpulse', 'mailjet', 'resend', 'global'))
);

CREATE INDEX IF NOT EXISTS idx_email_recipient_suppressions_hash
  ON public.email_recipient_suppressions (recipient_hash);

ALTER TABLE public.email_provider_quota_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_provider_known_contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_recipient_suppressions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE
  public.email_provider_quota_counters,
  public.email_provider_known_contacts,
  public.email_recipient_suppressions
  FROM PUBLIC;

DO $do$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.email_provider_quota_counters, public.email_provider_known_contacts, public.email_recipient_suppressions FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.email_provider_quota_counters, public.email_provider_known_contacts, public.email_recipient_suppressions FROM authenticated';
  END IF;
  IF to_regrole('nox_app') IS NOT NULL THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.email_provider_quota_counters, public.email_provider_known_contacts, public.email_recipient_suppressions TO nox_app';
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'email_provider_quota_counters' AND policyname = 'nox_app_all') THEN
      CREATE POLICY nox_app_all ON public.email_provider_quota_counters FOR ALL TO nox_app USING (true) WITH CHECK (true);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'email_provider_known_contacts' AND policyname = 'nox_app_all') THEN
      CREATE POLICY nox_app_all ON public.email_provider_known_contacts FOR ALL TO nox_app USING (true) WITH CHECK (true);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'email_recipient_suppressions' AND policyname = 'nox_app_all') THEN
      CREATE POLICY nox_app_all ON public.email_recipient_suppressions FOR ALL TO nox_app USING (true) WITH CHECK (true);
    END IF;
  END IF;
END $do$;
