-- Migration: Email subsystem reliability hardening (observability, two-branch crash recovery, safe requeue)
-- Strictly additive & idempotent for PostgreSQL 18 alongside Importer V3 and blue/green releases.

ALTER TABLE public.scan_email_outbox_ysql
  ADD COLUMN IF NOT EXISTS entity_type text,
  ADD COLUMN IF NOT EXISTS entity_id text,
  ADD COLUMN IF NOT EXISTS expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS metadata jsonb,
  ADD COLUMN IF NOT EXISTS failure_class text,
  ADD COLUMN IF NOT EXISTS deferred_count integer NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_scan_email_outbox_ysql_recoverable
  ON public.scan_email_outbox_ysql (status, failure_class, created_at)
  WHERE status = 'FAILED';

ALTER TABLE public.account_email_outbox
  ADD COLUMN IF NOT EXISTS delivery_status text DEFAULT 'QUEUED',
  ADD COLUMN IF NOT EXISTS failure_class text,
  ADD COLUMN IF NOT EXISTS expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS deferred_count integer NOT NULL DEFAULT 0;

-- Replace claim_scan_email_outbox_ysql with two-branch crash recovery & expiry fencing
CREATE OR REPLACE FUNCTION public.claim_scan_email_outbox_ysql(
  p_limit integer DEFAULT 20,
  p_specific_id uuid DEFAULT NULL,
  p_lease_seconds integer DEFAULT 300,
  p_worker_id text DEFAULT 'scan-mailer'
) RETURNS SETOF public.scan_email_outbox_ysql LANGUAGE plpgsql AS $$
BEGIN
  PERFORM public.enqueue_pending_chapter_emails_ysql(p_limit);

  -- Branch A: lease expired BEFORE network request started -> safe to return to PENDING
  UPDATE public.scan_email_outbox_ysql o
     SET status = 'PENDING',
         delivery_status = 'QUEUED',
         lease_expires_at = NULL,
         worker_id = NULL,
         last_error = COALESCE(o.last_error, 'lease_expired_before_network_send')
   WHERE o.status = 'PROCESSING'
     AND o.lease_expires_at IS NOT NULL
     AND o.lease_expires_at < now()
     AND o.send_started_at IS NULL;

  -- Branch B: lease expired AFTER network request started -> delivery uncertain, NEVER blind re-send
  UPDATE public.scan_email_outbox_ysql o
     SET status = 'DELIVERY_UNCERTAIN',
         delivery_status = 'RETRYABLE',
         lease_expires_at = NULL,
         worker_id = NULL,
         last_error = COALESCE(o.last_error, 'lease_expired_after_network_start_uncertain')
   WHERE o.status = 'PROCESSING'
     AND o.lease_expires_at IS NOT NULL
     AND o.lease_expires_at < now()
     AND o.send_started_at IS NOT NULL;

  -- Mark already-expired PENDING rows as EXPIRED before claiming
  UPDATE public.scan_email_outbox_ysql o
     SET status = 'FAILED',
         delivery_status = 'EXPIRED',
         failure_class = 'EXPIRED',
         lease_expires_at = NULL,
         worker_id = NULL,
         last_error = 'message_expired_before_dispatch'
   WHERE o.status = 'PENDING'
     AND o.expires_at IS NOT NULL
     AND o.expires_at <= now();

  RETURN QUERY
  WITH candidates AS (
    SELECT id
    FROM public.scan_email_outbox_ysql
    WHERE (p_specific_id IS NULL AND status = 'PENDING'
      AND scheduled_at <= now() AND (lease_expires_at IS NULL OR lease_expires_at < now()))
       OR (p_specific_id IS NOT NULL AND id = p_specific_id AND status IN ('PENDING', 'PROCESSING')
           AND (lease_expires_at IS NULL OR lease_expires_at <= now()))
    ORDER BY CASE priority WHEN 'HIGH' THEN 0 WHEN 'NORMAL' THEN 1 ELSE 2 END,
      scheduled_at, created_at
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 20), 100))
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.scan_email_outbox_ysql o
  SET status = 'PROCESSING',
      attempts = o.attempts + 1,
      worker_id = p_worker_id,
      lease_expires_at = now() + make_interval(secs => GREATEST(30, p_lease_seconds))
  WHERE o.id IN (SELECT id FROM candidates)
  RETURNING o.*;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_scan_email_outbox_ysql(integer, uuid, integer, text) FROM PUBLIC;
DO $do$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_app') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.claim_scan_email_outbox_ysql(integer, uuid, integer, text) TO nox_app';
  END IF;
END $do$;

-- Audited helper to safely requeue recoverable FAILED rows (quota/outage/domain/auth/transient)
-- Strictly excludes PERMANENT_4XX, EXPIRED, DELIVERY_UNCERTAIN, and CANCELLED.
CREATE OR REPLACE FUNCTION public.requeue_recoverable_email_outbox(
  p_max_age_hours integer DEFAULT 72,
  p_limit integer DEFAULT 100
) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  requeued_count integer := 0;
  v_hours integer := GREATEST(1, LEAST(COALESCE(p_max_age_hours, 72), 168));
  v_limit integer := GREATEST(1, LEAST(COALESCE(p_limit, 100), 500));
BEGIN
  WITH picked AS (
    SELECT id
      FROM public.scan_email_outbox_ysql
     WHERE status = 'FAILED'
       AND failure_class IN ('QUOTA', 'RATE_LIMIT', 'DOMAIN_UNVERIFIED', 'AUTH_CONFIG', 'TRANSIENT')
       AND created_at >= now() - make_interval(hours => v_hours)
       AND (expires_at IS NULL OR expires_at > now())
     ORDER BY created_at ASC
     LIMIT v_limit
     FOR UPDATE SKIP LOCKED
  )
  UPDATE public.scan_email_outbox_ysql o
     SET status = 'PENDING',
         delivery_status = 'QUEUED',
         scheduled_at = now(),
         attempts = 0,
         lease_expires_at = NULL,
         worker_id = NULL,
         send_started_at = NULL,
         last_error = COALESCE(o.last_error, 'requeued_recoverable')
   FROM picked
   WHERE o.id = picked.id;

  GET DIAGNOSTICS requeued_count = ROW_COUNT;
  RETURN requeued_count;
END;
$$;

REVOKE ALL ON FUNCTION public.requeue_recoverable_email_outbox(integer, integer) FROM PUBLIC;
DO $do$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_app') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.requeue_recoverable_email_outbox(integer, integer) TO nox_app';
  END IF;
END $do$;
