-- A non-member's role is NULL, and NULL NOT IN (...) is NULL, so these guards silently let non-members through.

CREATE OR REPLACE FUNCTION public.pin_scan_chapter_note_ysql(p_note_id uuid, p_actor_id uuid, p_is_global_admin boolean, p_pinned boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
AS $function$
DECLARE
  v_note public.scan_chapter_notes;
  v_role text;
  v_actor_name text := 'Membro';
BEGIN
  IF p_actor_id IS NULL THEN RAISE EXCEPTION 'AUTHENTICATION_REQUIRED'; END IF;
  SELECT * INTO v_note FROM public.scan_chapter_notes WHERE id = p_note_id FOR UPDATE;
  IF NOT FOUND OR v_note.deleted_at IS NOT NULL THEN RAISE EXCEPTION 'CHAPTER_NOTE_NOT_FOUND'; END IF;
  SELECT role INTO v_role FROM public.scan_members WHERE scan_id = v_note.scan_id AND user_id = p_actor_id;
  IF COALESCE(v_role, '') NOT IN ('OWNER', 'ADMIN') AND NOT COALESCE(p_is_global_admin, false) THEN RAISE EXCEPTION 'CHAPTER_NOTE_PIN_FORBIDDEN'; END IF;
  UPDATE public.scan_chapter_notes SET is_pinned = COALESCE(p_pinned, false), updated_at = now() WHERE id = v_note.id;
  INSERT INTO public.scan_chapter_note_events (scan_id, production_chapter_id, note_id, actor_id, event_type)
  VALUES (v_note.scan_id, v_note.production_chapter_id, v_note.id, p_actor_id,
    CASE WHEN p_pinned THEN 'PINNED' ELSE 'UNPINNED' END);
  SELECT COALESCE(display_name, username, 'Membro') INTO v_actor_name FROM public.members WHERE id = p_actor_id;
  INSERT INTO public.scan_chapter_timeline (scan_id, production_chapter_id, stage_id, event_type, user_id, user_name, details)
  VALUES (v_note.scan_id, v_note.production_chapter_id, v_note.stage_id,
    CASE WHEN p_pinned THEN 'NOTE_PINNED' ELSE 'NOTE_UNPINNED' END,
    p_actor_id, COALESCE(v_actor_name, 'Membro'), jsonb_build_object('note_id', v_note.id));
  RETURN jsonb_build_object('success', true, 'note_id', v_note.id, 'is_pinned', COALESCE(p_pinned, false));
END;
$function$
;

CREATE OR REPLACE FUNCTION public.admin_override_scan_stage_ysql(p_chapter_stage_id uuid, p_actor_id uuid, p_is_global_admin boolean, p_action text, p_reason text, p_target_user_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
AS $function$
DECLARE
  v_stage public.scan_chapter_stages;
  v_workflow_stage public.scan_workflow_stages;
  v_member_role text;
  v_target_is_member boolean := false;
  v_actor_name text := 'Membro';
  v_chapter_id uuid;
  v_action text := upper(trim(COALESCE(p_action, '')));
BEGIN
  IF p_actor_id IS NULL THEN RAISE EXCEPTION 'AUTHENTICATION_REQUIRED'; END IF;
  IF length(trim(COALESCE(p_reason, ''))) < 3 THEN RAISE EXCEPTION 'OVERRIDE_REASON_REQUIRED'; END IF;
  IF v_action NOT IN ('FORCE_COMPLETE', 'FORCE_SKIP', 'REOPEN', 'RECLAIM', 'TRANSFER') THEN
    RAISE EXCEPTION 'OVERRIDE_ACTION_INVALID';
  END IF;
  SELECT * INTO v_stage
  FROM public.scan_chapter_stages
  WHERE id = p_chapter_stage_id
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'CHAPTER_STAGE_NOT_FOUND'; END IF;
  SELECT role INTO v_member_role
  FROM public.scan_members
  WHERE scan_id = v_stage.scan_id AND user_id = p_actor_id;
  IF COALESCE(v_member_role, '') NOT IN ('OWNER', 'ADMIN') AND NOT COALESCE(p_is_global_admin, false) THEN
    RAISE EXCEPTION 'STAGE_OVERRIDE_FORBIDDEN';
  END IF;
  SELECT * INTO v_workflow_stage
  FROM public.scan_workflow_stages
  WHERE id = v_stage.stage_id AND scan_id = v_stage.scan_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'WORKFLOW_STAGE_NOT_FOUND'; END IF;
  IF v_action = 'TRANSFER' THEN
    IF p_target_user_id IS NULL THEN RAISE EXCEPTION 'OVERRIDE_TRANSFER_TARGET_REQUIRED'; END IF;
    SELECT EXISTS (
      SELECT 1 FROM public.scan_members
      WHERE scan_id = v_stage.scan_id AND user_id = p_target_user_id
    ) INTO v_target_is_member;
    IF NOT v_target_is_member THEN RAISE EXCEPTION 'OVERRIDE_TRANSFER_TARGET_NOT_MEMBER'; END IF;
  END IF;
  IF v_action = 'FORCE_COMPLETE' THEN
    UPDATE public.scan_chapter_stages
    SET status = 'DONE', completed_at = now(), completed_by = p_actor_id,
        is_override = true, override_action = v_action, override_reason = trim(p_reason),
        override_by = p_actor_id, rejection_reason = NULL,
        last_activity_at = now(), updated_at = now()
    WHERE id = v_stage.id;
  ELSIF v_action = 'FORCE_SKIP' THEN
    UPDATE public.scan_chapter_stages
    SET status = 'SKIPPED', skip_reason = trim(p_reason), skipped_by = p_actor_id,
        is_override = true, override_action = v_action, override_reason = trim(p_reason),
        override_by = p_actor_id, last_activity_at = now(), updated_at = now()
    WHERE id = v_stage.id;
  ELSIF v_action = 'REOPEN' THEN
    UPDATE public.scan_chapter_stages
    SET status = 'AVAILABLE', previous_assigned_to = assigned_to, assigned_to = NULL,
        claimed_at = NULL, completed_at = NULL, completed_by = NULL,
        is_override = true, override_action = v_action, override_reason = trim(p_reason),
        override_by = p_actor_id, availability_version = COALESCE(availability_version, 1) + 1,
        availability_reason = 'admin_reopen', notified_available = false,
        last_activity_at = now(), updated_at = now()
    WHERE id = v_stage.id;
  ELSIF v_action = 'RECLAIM' THEN
    UPDATE public.scan_chapter_stages
    SET status = 'AVAILABLE', previous_assigned_to = assigned_to, assigned_to = NULL,
        claimed_at = NULL, is_override = true, override_action = v_action,
        override_reason = trim(p_reason), override_by = p_actor_id,
        availability_version = COALESCE(availability_version, 1) + 1,
        availability_reason = 'admin_reclaim', notified_available = false,
        last_activity_at = now(), updated_at = now()
    WHERE id = v_stage.id;
  ELSE
    UPDATE public.scan_chapter_stages
    SET status = 'IN_PROGRESS', previous_assigned_to = assigned_to,
        assigned_to = p_target_user_id, claimed_at = now(), is_override = true,
        override_action = v_action, override_reason = trim(p_reason), override_by = p_actor_id,
        last_activity_at = now(), updated_at = now()
    WHERE id = v_stage.id;
  END IF;
  SELECT COALESCE(display_name, username, 'Membro') INTO v_actor_name
  FROM public.members WHERE id = p_actor_id;
  v_chapter_id := COALESCE(v_stage.production_chapter_id, v_stage.chapter_id);
  INSERT INTO public.scan_chapter_timeline (
    scan_id, production_chapter_id, stage_id, stage_slug, event_type,
    user_id, user_name, details
  ) VALUES (
    v_stage.scan_id, v_chapter_id, v_stage.stage_id, v_workflow_stage.slug,
    'ADMIN_OVERRIDE', p_actor_id, COALESCE(v_actor_name, 'Membro'),
    jsonb_build_object('action', v_action, 'reason', trim(p_reason),
      'target_user_id', p_target_user_id)
  );
  PERFORM public.reconcile_scan_chapter_dependencies_ysql(v_chapter_id);
  RETURN jsonb_build_object('success', true, 'action', v_action);
END;
$function$
;
