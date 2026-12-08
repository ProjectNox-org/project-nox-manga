-- #51: Personal Scan Notifications cleanup policy + SECURITY DEFINER RPC clear_scan_notifications_ysql.
-- Deletes ONLY caller's personal rows in public.scan_notifications; never touches operational tables or audit_log.
-- Idempotent & safe across PG18, YugabyteDB YSQL, and Supabase roles.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated')
     AND to_regprocedure('auth.uid()') IS NOT NULL THEN
    GRANT DELETE ON public.scan_notifications TO authenticated;
    DROP POLICY IF EXISTS scan_notifs_delete ON public.scan_notifications;
    CREATE POLICY scan_notifs_delete ON public.scan_notifications
      FOR DELETE TO authenticated
      USING (user_id = auth.uid());
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION public.clear_scan_notifications_ysql(
  p_scan_id uuid,
  p_user_id uuid,
  p_mode text,
  p_notification_id uuid DEFAULT NULL
)
RETURNS TABLE (deleted_count integer, unread_count integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_mode text := lower(btrim(COALESCE(p_mode, '')));
  v_deleted integer := 0;
  v_unread integer := 0;
BEGIN
  IF p_scan_id IS NULL OR p_user_id IS NULL THEN
    RAISE EXCEPTION 'NOTIFICATION_ARGUMENT_INVALID' USING ERRCODE = '22023';
  END IF;

  IF v_mode NOT IN ('one', 'read', 'unread', 'all') THEN
    RAISE EXCEPTION 'INVALID_CLEAR_MODE' USING ERRCODE = '22023';
  END IF;

  IF v_mode = 'one' AND p_notification_id IS NULL THEN
    RAISE EXCEPTION 'NOTIFICATION_ID_REQUIRED' USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.scan_members sm
    WHERE sm.scan_id = p_scan_id
      AND sm.user_id = p_user_id
      AND COALESCE(sm.hidden_by_admin, false) = false
  ) THEN
    RAISE EXCEPTION 'SCAN_MEMBERSHIP_REQUIRED' USING ERRCODE = '42501';
  END IF;

  IF v_mode = 'one' THEN
    DELETE FROM public.scan_notifications sn
    WHERE sn.scan_id = p_scan_id
      AND sn.user_id = p_user_id
      AND sn.id = p_notification_id;
  ELSIF v_mode = 'read' THEN
    DELETE FROM public.scan_notifications sn
    WHERE sn.scan_id = p_scan_id
      AND sn.user_id = p_user_id
      AND sn.is_read = true;
  ELSIF v_mode = 'unread' THEN
    DELETE FROM public.scan_notifications sn
    WHERE sn.scan_id = p_scan_id
      AND sn.user_id = p_user_id
      AND sn.is_read = false;
  ELSE
    DELETE FROM public.scan_notifications sn
    WHERE sn.scan_id = p_scan_id
      AND sn.user_id = p_user_id;
  END IF;

  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  SELECT count(*)::integer INTO v_unread
  FROM public.scan_notifications sn
  WHERE sn.scan_id = p_scan_id
    AND sn.user_id = p_user_id
    AND sn.is_read = false;

  RETURN QUERY SELECT v_deleted, v_unread;
END;
$$;

REVOKE ALL ON FUNCTION public.clear_scan_notifications_ysql(uuid, uuid, text, uuid) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_app') THEN
    GRANT EXECUTE ON FUNCTION public.clear_scan_notifications_ysql(uuid, uuid, text, uuid) TO nox_app;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    GRANT EXECUTE ON FUNCTION public.clear_scan_notifications_ysql(uuid, uuid, text, uuid) TO authenticated;
  END IF;
END
$$;

-- Rollback (down) SQL:
-- DROP FUNCTION IF EXISTS public.clear_scan_notifications_ysql(uuid, uuid, text, uuid);
-- DROP POLICY IF EXISTS scan_notifs_delete ON public.scan_notifications;
