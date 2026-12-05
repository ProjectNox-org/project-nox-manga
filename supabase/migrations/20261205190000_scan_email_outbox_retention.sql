-- Additive: retention for the scan e-mail outbox (B-047).
--
-- Same policy as the account outbox (20261130150000): SENT rows are purged
-- after 7 days; FAILED rows stay as delivery evidence and are never purged.
--
-- A PROCESSING row whose lease expired more than 24h ago means the send was
-- interrupted and delivery is unknown. It is reconciled to FAILED without
-- re-sending, so the dispatcher can never duplicate a provider delivery.
-- CREATE OR REPLACE is idempotent; grants are applied below.
CREATE OR REPLACE FUNCTION public.purge_scan_email_outbox_ysql(
  p_limit integer DEFAULT 200
) RETURNS integer LANGUAGE plpgsql AS $fn$
DECLARE
  removed integer;
BEGIN
  UPDATE public.scan_email_outbox_ysql
     SET status = 'FAILED',
         delivery_status = 'FAILED',
         last_error = 'lease expirado sem confirmação do provedor; não reenviado (B-047)',
         lease_expires_at = NULL,
         worker_id = NULL
   WHERE status = 'PROCESSING'
     AND lease_expires_at IS NOT NULL
     AND lease_expires_at < now() - interval '24 hours';

  DELETE FROM public.scan_email_outbox_ysql
   WHERE id IN (
     SELECT id
       FROM public.scan_email_outbox_ysql
      WHERE status = 'SENT'
        AND sent_at IS NOT NULL
        AND sent_at < now() - interval '7 days'
      ORDER BY sent_at
      LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 1000))
   );
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END;
$fn$;

DO $do$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_app') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.purge_scan_email_outbox_ysql(integer) TO nox_app';
  END IF;
END $do$;
