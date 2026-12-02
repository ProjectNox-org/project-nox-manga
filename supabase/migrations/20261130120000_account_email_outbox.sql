-- Durable outbox for the "your e-mail address was changed" security notice.
--
-- Additive and self-contained: it creates a new table plus two functions and
-- touches nothing that exists today (no scan queue, no importer, no
-- scan_email_outbox_ysql). The table is written by applyEmailChange (same
-- transaction as the address swap) and drained by the internal email-processor
-- endpoint; see docs/account-email-notice-cutover.md.
--
-- Guarantee this table provides: the notice row is durable and has a bounded
-- number of delivery attempts. It does NOT promise eventual delivery (the
-- scheduler may be stopped, attempts are capped, failures are terminal) and it
-- does NOT promise exactly-once (a worker that loses its lease after the
-- provider accepted the message can resend it; the fencing only keeps the stored
-- state consistent).
--
-- PII: recipient_email is the OLD address and is required to send. The NEW
-- address is never stored - only a masked form inside html_body. Terminal rows
-- are purged 7 days after they reach a terminal state.
--
-- FK target is auth.users, not public.members: auth.users is the table the
-- e-mail change actually mutates, and public.members is not created by any
-- migration in this repo (it only exists in test fixtures). ON DELETE CASCADE
-- drops a still-pending notice together with the account.

CREATE TABLE IF NOT EXISTS public.account_email_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  recipient_email text NOT NULL,
  subject text NOT NULL,
  html_body text NOT NULL,
  status text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'PROCESSING', 'SENT', 'FAILED')),
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  idempotency_key text NOT NULL UNIQUE,
  scheduled_at timestamptz NOT NULL DEFAULT now(),
  send_started_at timestamptz,
  lease_expires_at timestamptz,
  worker_id text,
  lease_version bigint NOT NULL DEFAULT 0,
  sent_at timestamptz,
  terminal_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT account_email_outbox_html_body_len CHECK (length(html_body) <= 2048),
  CONSTRAINT account_email_outbox_last_error_len CHECK (last_error IS NULL OR length(last_error) <= 300)
);

-- Claim scan, branch 1: due PENDING rows, already ordered by the index so the
-- ORDER BY scheduled_at, created_at in claim_account_email_outbox is free.
CREATE INDEX IF NOT EXISTS account_email_outbox_due_idx
  ON public.account_email_outbox (scheduled_at, created_at)
  WHERE status = 'PENDING';

-- Claim scan, branch 2: expired PROCESSING leases. A partial index keeps this
-- small: at any time only in-flight rows appear in it.
CREATE INDEX IF NOT EXISTS account_email_outbox_lease_idx
  ON public.account_email_outbox (lease_expires_at)
  WHERE status = 'PROCESSING';

-- Purge scan: terminal rows ordered by when they became terminal.
CREATE INDEX IF NOT EXISTS account_email_outbox_terminal_idx
  ON public.account_email_outbox (terminal_at)
  WHERE terminal_at IS NOT NULL;

-- Claim + lease with fencing. attempts is incremented here and ONLY here, so
-- the retry ceiling counts real delivery attempts rather than failures.
-- A PROCESSING row whose lease expired at or past the ceiling becomes terminal
-- first, so it can never be claimed again.
CREATE OR REPLACE FUNCTION public.claim_account_email_outbox(
  p_limit integer,
  p_worker_id text,
  p_lease_seconds integer DEFAULT 120
) RETURNS TABLE (
  id uuid,
  recipient_email text,
  subject text,
  html_body text,
  attempts integer,
  lease_version bigint
) LANGUAGE plpgsql AS $fn$
BEGIN
  -- '#variable_conflict use_column' is not used: the output parameters of
  -- RETURNS TABLE are named like the columns (id, attempts, lease_version), so
  -- every column reference below is qualified with the table alias instead.
  -- 5 = ACCOUNT_EMAIL_MAX_ATTEMPTS (src/lib/server/account-email-outbox.ts).
  -- Bounded, ordered batch: without LIMIT this UPDATE would lock every
  -- exhausted expired lease at once. Ordering by the lease index keeps it
  -- cheap and SKIP LOCKED stops it colliding with a concurrent claim/complete;
  -- anything skipped is terminalized on the next round.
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
  RETURNING t.id, t.recipient_email, t.subject, t.html_body, t.attempts, t.lease_version;
END;
$fn$;

-- Bounded purge of terminal rows past the retention window.
-- Policy for non-terminal rows is explicit and intentional: PENDING and
-- PROCESSING are NEVER purged here. A pending notice either gets delivered or
-- reaches FAILED through the attempt ceiling (including the lease-expiry path
-- above); silently deleting it would erase the only evidence that a security
-- notice is still outstanding.
CREATE OR REPLACE FUNCTION public.purge_account_email_outbox(
  p_limit integer DEFAULT 200
) RETURNS integer LANGUAGE plpgsql AS $fn$
DECLARE
  removed integer;
BEGIN
  DELETE FROM public.account_email_outbox
   WHERE id IN (
     SELECT id
       FROM public.account_email_outbox
      WHERE terminal_at IS NOT NULL
        AND terminal_at < now() - interval '7 days'
      ORDER BY terminal_at
      LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 1000))
   );
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END;
$fn$;

-- Minimal access surface: owner-only by default, RLS on with no policies, and
-- nothing granted to PUBLIC. nox_app is optional and only granted where it is
-- provisioned. Deliberate: no FORCE ROW LEVEL SECURITY - the owner connection
-- (migrations, admin tooling, the outbox worker) must keep working.
ALTER TABLE public.account_email_outbox ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.account_email_outbox FROM PUBLIC;

DO $do$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.account_email_outbox FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.account_email_outbox FROM authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.account_email_outbox FROM service_role';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.account_email_outbox TO nox_app';
    EXECUTE 'DROP POLICY IF EXISTS nox_app_all ON public.account_email_outbox';
    EXECUTE 'CREATE POLICY nox_app_all ON public.account_email_outbox FOR ALL TO nox_app USING (true) WITH CHECK (true)';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.claim_account_email_outbox(integer, text, integer) TO nox_app';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.purge_account_email_outbox(integer) TO nox_app';
  END IF;
END $do$;
