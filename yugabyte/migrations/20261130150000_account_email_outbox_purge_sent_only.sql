-- Additive (YSQL parity): purge only delivered (SENT) account notices.
--
-- See supabase/migrations/20261130150000_account_email_outbox_purge_sent_only.sql.
-- Applied on top of 20261130120000; CREATE OR REPLACE keeps existing grants.
-- Only SENT is deleted. PENDING/PROCESSING/FAILED are never purged here.
-- A persistent FAILED row keeps the endpoint degraded (503) on every round
-- until an operator resolves it; there is no automatic acknowledgement, and
-- clearing it safely needs a future audited procedure, not a purge.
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
      WHERE status = 'SENT'
        AND terminal_at IS NOT NULL
        AND terminal_at < now() - interval '7 days'
      ORDER BY terminal_at
      LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 1000))
   );
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END;
$fn$;
