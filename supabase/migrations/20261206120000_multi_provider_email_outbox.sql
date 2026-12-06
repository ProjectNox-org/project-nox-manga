-- Migration: Multi-provider email observability & routing columns (Brevo + Sender + SendPulse)
--
-- Strictly additive and idempotent. Safe for PostgreSQL 18 alongside Importer V3
-- and concurrent zero-downtime blue/green SvelteKit releases.
--
-- Preserves all existing rows, constraints, RLS policies, and worker functions.

ALTER TABLE public.scan_email_outbox_ysql
  ADD COLUMN IF NOT EXISTS event_type text,
  ADD COLUMN IF NOT EXISTS provider text,
  ADD COLUMN IF NOT EXISTS provider_latency_ms integer,
  ADD COLUMN IF NOT EXISTS enqueued_to_sent_ms integer,
  ADD COLUMN IF NOT EXISTS delivered_at timestamptz,
  ADD COLUMN IF NOT EXISTS provider_event text;

CREATE INDEX IF NOT EXISTS idx_scan_email_outbox_ysql_provider_pending
  ON public.scan_email_outbox_ysql (provider, status, scheduled_at)
  WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_scan_email_outbox_ysql_provider_msg_id
  ON public.scan_email_outbox_ysql (provider_message_id)
  WHERE provider_message_id IS NOT NULL;

ALTER TABLE public.account_email_outbox
  ADD COLUMN IF NOT EXISTS event_type text DEFAULT 'ACCOUNT_EMAIL_CHANGE_NOTICE',
  ADD COLUMN IF NOT EXISTS provider text DEFAULT 'sendpulse',
  ADD COLUMN IF NOT EXISTS provider_message_id text,
  ADD COLUMN IF NOT EXISTS provider_latency_ms integer,
  ADD COLUMN IF NOT EXISTS delivered_at timestamptz,
  ADD COLUMN IF NOT EXISTS provider_event text;

CREATE INDEX IF NOT EXISTS idx_account_email_outbox_provider_msg_id
  ON public.account_email_outbox (provider_message_id)
  WHERE provider_message_id IS NOT NULL;
