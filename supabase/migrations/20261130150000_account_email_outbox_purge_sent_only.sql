-- Additive: purge only delivered (SENT) account notices.
--
-- The original 20261130120000 purge removed every terminal row older than the
-- retention window, including FAILED. A terminal FAILED row is the only
-- evidence that a security notice was never delivered, so it must stay visible
-- for manual handling. This migration replaces the function on top of an
-- already-applied base migration; CREATE OR REPLACE keeps the existing grants.
--
-- Only SENT is deleted. PENDING/PROCESSING/FAILED are never purged here.
-- A persistent FAILED row therefore remains visible and keeps the composed
-- endpoint degraded (503) on every round until an operator resolves it; there
-- is no automatic acknowledgement. Clearing it safely needs a future, audited
-- procedure (delivery verification), not a purge.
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
