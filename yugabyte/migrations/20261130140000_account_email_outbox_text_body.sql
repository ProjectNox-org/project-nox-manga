-- YSQL variant of 20261130140000_account_email_outbox_text_body.sql.
--
-- Keep the behavioural body below equivalent to the Supabase variant. The only
-- difference is the access-control tail: this project does not enable RLS on
-- YSQL (see yugabyte/migrations/20261130010000_auth_abuse_buckets_lockdown.sql).

ALTER TABLE public.account_email_outbox
  ADD COLUMN IF NOT EXISTS text_body text;

DO $do$ BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conname = 'account_email_outbox_text_body_len'
       AND conrelid = 'public.account_email_outbox'::regclass
  ) THEN
    EXECUTE 'ALTER TABLE public.account_email_outbox
             ADD CONSTRAINT account_email_outbox_text_body_len
             CHECK (text_body IS NULL OR length(text_body) <= 2048)';
  END IF;
END $do$;

-- DROP + CREATE is required because a RETURNS TABLE signature cannot change
-- through CREATE OR REPLACE. text_body is nullable so pre-existing rows keep
-- flowing through as HTML-only.
DROP FUNCTION IF EXISTS public.claim_account_email_outbox(integer, text, integer);

CREATE FUNCTION public.claim_account_email_outbox(
  p_limit integer,
  p_worker_id text,
  p_lease_seconds integer DEFAULT 120
) RETURNS TABLE (
  id uuid,
  recipient_email text,
  subject text,
  html_body text,
  text_body text,
  attempts integer,
  lease_version bigint
) LANGUAGE plpgsql AS $fn$
BEGIN
  UPDATE public.account_email_outbox o
     SET status = 'FAILED',
         terminal_at = now(),
         lease_expires_at = NULL,
         worker_id = NULL,
         last_error = COALESCE(o.last_error, 'lease_expired_attempts_exhausted')
   WHERE o.id IN (
     SELECT x.id
       FROM public.account_email_outbox x
      WHERE x.status = 'PROCESSING'
        AND x.lease_expires_at < now()
        AND x.attempts >= 5
      ORDER BY x.lease_expires_at
      LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 10), 50))
      FOR UPDATE SKIP LOCKED
   );

  RETURN QUERY
  WITH picked AS (
    SELECT o.id
      FROM public.account_email_outbox o
     WHERE (o.status = 'PENDING' AND o.scheduled_at <= now())
        OR (o.status = 'PROCESSING' AND o.lease_expires_at < now() AND o.attempts < 5)
     ORDER BY o.scheduled_at, o.created_at
     LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 10), 50))
     FOR UPDATE SKIP LOCKED
  )
  UPDATE public.account_email_outbox t
     SET status = 'PROCESSING',
         attempts = t.attempts + 1,
         worker_id = p_worker_id,
         lease_version = t.lease_version + 1,
         send_started_at = now(),
         lease_expires_at = now()
           + ((GREATEST(30, LEAST(COALESCE(p_lease_seconds, 120), 900)) || ' seconds')::interval)
    FROM picked
   WHERE t.id = picked.id
  RETURNING t.id, t.recipient_email, t.subject, t.html_body, t.text_body, t.attempts, t.lease_version;
END;
$fn$;

DO $do$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_app') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.claim_account_email_outbox(integer, text, integer) TO nox_app';
  END IF;
END $do$;
