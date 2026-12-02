-- Rollback for 20261201090000_chapter_email_relay.sql
--
-- Safe and additive-undo only. It does NOT delete notification rows, outbox
-- rows or health history. Before running in production, take the schema-only
-- backup (G3) and restore the previous definitions of the two replaced
-- functions from that backup:
--
--   public.trg_notification_derive_email()          (pre-guard body)
--   public.claim_scan_email_outbox_ysql(...)        (pre-relay body)
--
-- Apply this file in one transaction after restoring those two functions.

BEGIN;

DROP TRIGGER IF EXISTS trg_notifications_email_state_guard ON public.notifications;
DROP TRIGGER IF EXISTS trg_notifications_email_state ON public.notifications;

DROP FUNCTION IF EXISTS public.requeue_chapter_email(uuid, text);
DROP FUNCTION IF EXISTS public.chapter_email_relay_health();
DROP FUNCTION IF EXISTS public.count_chapter_email_states_ysql();
DROP FUNCTION IF EXISTS public.enqueue_pending_chapter_emails_ysql(integer);
DROP FUNCTION IF EXISTS public.guard_notification_email_state();
DROP FUNCTION IF EXISTS public.mark_notification_email_pending();
DROP FUNCTION IF EXISTS public.notification_email_payload(public.notifications);

DROP INDEX IF EXISTS public.idx_notifications_email_due;
ALTER TABLE public.notifications DROP CONSTRAINT IF EXISTS notifications_email_state_chk;
ALTER TABLE public.notifications
  DROP COLUMN IF EXISTS email_state,
  DROP COLUMN IF EXISTS email_attempts,
  DROP COLUMN IF EXISTS email_last_error,
  DROP COLUMN IF EXISTS email_next_attempt_at;

-- Kept on purpose: idempotent drop would lose the last SQLSTATE/audit trail.
-- Drop manually only after the incident review:
--   DROP TABLE IF EXISTS public.notification_email_relay_health;
-- The dedicated NOLOGIN role notification_email_relay and its table grants
-- remain; the two functions that ran as it are dropped above, so no privilege
-- path survives. This rollback NEVER creates, alters, or drops a role,
-- membership, or grant: a pre-existing relay role is left exactly as found.
-- Removing the role/grants is a separate manual step after review, and only
-- when the role was created by this migration. No automatic destructive rollback.

COMMIT;
