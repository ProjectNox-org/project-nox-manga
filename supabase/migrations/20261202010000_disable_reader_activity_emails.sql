-- Migration: Disable reader/social activity emails at the database relay source
-- while preserving 100% of in-app notifications (including trg_chapter_publish_notify),
-- all scan production pipeline emails, and all account/security emails.
--
-- Additive and idempotent. Safe to run on PostgreSQL 18 alongside Importer V3.

-- 1. Never mark new reader chapter/work notifications as PENDING for email -----

CREATE OR REPLACE FUNCTION public.mark_notification_email_pending() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF NEW.type IN ('NEW_CHAPTER', 'CHAPTER_PUBLISHED', 'BULK_CHAPTERS', 'NEW_WORK', 'WORK_UPDATED') THEN
    NEW.email_state := 'NONE';
    NEW.email_attempts := 0;
    NEW.email_last_error := NULL;
  END IF;
  RETURN NEW;
END;
$$;

-- 2. Relay becomes a safe no-op drain for legacy PENDING reader chapter rows --

CREATE OR REPLACE FUNCTION public.enqueue_pending_chapter_emails_ysql(p_limit integer DEFAULT 50)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_drained integer := 0;
BEGIN
  WITH drained AS (
    UPDATE public.notifications n
       SET email_state = 'NONE',
           email_last_error = NULL
     WHERE n.id IN (
       SELECT sub.id
         FROM public.notifications sub
        WHERE sub.email_state = 'PENDING'
          AND sub.type IN ('NEW_CHAPTER', 'CHAPTER_PUBLISHED', 'BULK_CHAPTERS', 'NEW_WORK', 'WORK_UPDATED')
        ORDER BY sub.email_next_attempt_at NULLS FIRST, sub.id
        LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 50), 500))
        FOR UPDATE SKIP LOCKED
     )
    RETURNING n.id
  )
  SELECT count(*)::int INTO v_drained FROM drained;

  IF to_regclass('public.notification_email_relay_health') IS NOT NULL THEN
    UPDATE public.notification_email_relay_health
       SET last_sqlstate = NULL,
           last_failed_at = NULL,
           last_ok_at = COALESCE(last_ok_at, now())
     WHERE id = 1
       AND last_sqlstate IS NOT NULL;
  END IF;

  -- Zero rows enqueued to scan_email_outbox_ysql.
  RETURN 0;
END;
$$;

DO $do$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'notification_email_relay') THEN
    EXECUTE 'ALTER FUNCTION public.enqueue_pending_chapter_emails_ysql(integer) OWNER TO notification_email_relay';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_app') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.enqueue_pending_chapter_emails_ysql(integer) TO nox_app';
  END IF;
END $do$;

-- Drain any pre-existing PENDING chapter/work notifications without queueing email.
SELECT public.enqueue_pending_chapter_emails_ysql(500);

-- 3. Cancel pre-existing PENDING reader-activity rows in scan_email_outbox_ysql
--    Strictly scoped to scan_id IS NULL and disabled reader notification types;
--    never touches scan pipeline rows (scan_id IS NOT NULL), SECURITY_*, TICKET_*,
--    or account_email_outbox.
DO $do$ BEGIN
  IF to_regclass('public.scan_email_outbox_ysql') IS NOT NULL
     AND to_regclass('public.notifications') IS NOT NULL THEN
    UPDATE public.scan_email_outbox_ysql o
       SET status = 'CANCELLED',
           delivery_status = 'SKIPPED',
           last_error = 'reader_email_disabled',
           lease_expires_at = NULL,
           worker_id = NULL
     WHERE o.scan_id IS NULL
       AND o.status = 'PENDING'
       AND EXISTS (
         SELECT 1
           FROM public.notifications n
          WHERE o.idempotency_key = 'email:' || n.id
            AND n.type IN (
              'NEW_CHAPTER',
              'CHAPTER_PUBLISHED',
              'BULK_CHAPTERS',
              'NEW_WORK',
              'WORK_UPDATED',
              'MENTION',
              'ROLE_MENTION',
              'REPLY_COMMENT',
              'COMMENT',
              'LEVEL_UP',
              'ACHIEVEMENT',
              'MURAL_POST',
              'LIKE',
              'REACTION',
              'GENERIC'
            )
       );
  END IF;
END $do$;
