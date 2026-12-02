-- Additive follow-up to 20261130120000_account_email_outbox.sql: store the
-- plain-text alternative of the security notice so Brevo receives both parts
-- (htmlContent + textContent) on every delivery and on every retry.
--
-- text_body is nullable on purpose: rows queued before this migration keep
-- working and are still delivered HTML-only. New rows always carry it.
-- The base migration is not edited; the claim function is replaced because a
-- RETURNS TABLE signature cannot change in place.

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

-- DROP + CREATE is required: PostgreSQL (and YSQL) refuse CREATE OR REPLACE
-- when the OUT parameter list differs. Recreated below with the same predicates
-- and semantics as the base migration, plus text_body in the projection.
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
  -- Output parameters share their names with columns, so every column is
  -- qualified with the table alias.
  -- 5 = ACCOUNT_EMAIL_MAX_ATTEMPTS (src/lib/server/account-email-outbox.ts).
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

-- The DROP above removed the app-role grant; restore it exactly as the base
-- migration did, and only where the role exists.
DO $do$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_app') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.claim_account_email_outbox(integer, text, integer) TO nox_app';
  END IF;
END $do$;
