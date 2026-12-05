-- Allow general tasks (scan_tasks) with legacy or deleted workflow stage references
-- to be claimed safely without raising TASK_WORKFLOW_STAGE_NOT_FOUND.
CREATE OR REPLACE FUNCTION public.claim_scan_task_ysql(
  p_task_id uuid,
  p_actor_id uuid,
  p_is_global_admin boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
AS $function$
DECLARE
  v_task public.scan_tasks;
  v_stage public.scan_workflow_stages;
  v_member_role text;
  v_has_position boolean := false;
BEGIN
  IF p_actor_id IS NULL THEN RAISE EXCEPTION 'AUTHENTICATION_REQUIRED'; END IF;

  SELECT * INTO v_task FROM public.scan_tasks WHERE id = p_task_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'TASK_NOT_FOUND'; END IF;

  SELECT role INTO v_member_role
  FROM public.scan_members
  WHERE scan_id = v_task.scan_id AND user_id = p_actor_id;
  IF v_member_role IS NULL AND NOT COALESCE(p_is_global_admin, false) THEN
    RAISE EXCEPTION 'SCAN_MEMBERSHIP_REQUIRED';
  END IF;

  IF v_task.status IN ('DONE', 'CANCELLED', 'BLOCKED') THEN
    RAISE EXCEPTION 'TASK_NOT_CLAIMABLE';
  END IF;
  IF v_task.assigned_to IS NOT NULL AND v_task.assigned_to <> p_actor_id THEN
    RAISE EXCEPTION 'TASK_ALREADY_CLAIMED';
  END IF;
  IF v_task.assigned_to = p_actor_id AND v_task.status = 'IN_PROGRESS' THEN
    RETURN jsonb_build_object(
      'success', true,
      'task_id', v_task.id,
      'assigned_to', p_actor_id,
      'idempotent', true
    );
  END IF;

  IF v_member_role NOT IN ('OWNER', 'ADMIN') AND NOT COALESCE(p_is_global_admin, false)
     AND v_task.stage_id IS NOT NULL THEN
    SELECT * INTO v_stage
    FROM public.scan_workflow_stages
    WHERE id = v_task.stage_id AND scan_id = v_task.scan_id;

    IF FOUND AND COALESCE(array_length(v_stage.allowed_position_ids, 1), 0) > 0 THEN
      SELECT EXISTS (
        SELECT 1
        FROM public.scan_member_positions
        WHERE scan_id = v_task.scan_id
          AND user_id = p_actor_id
          AND position_id = ANY(v_stage.allowed_position_ids)
      ) INTO v_has_position;
      IF NOT v_has_position THEN RAISE EXCEPTION 'TASK_POSITION_REQUIRED'; END IF;
    END IF;
  END IF;

  UPDATE public.scan_tasks
  SET assigned_to = p_actor_id, status = 'IN_PROGRESS', updated_at = now()
  WHERE id = v_task.id;

  INSERT INTO public.scan_activity (scan_id, user_id, action, details)
  VALUES (v_task.scan_id, p_actor_id, 'TASK_CLAIMED', jsonb_build_object(
    'task_id', v_task.id, 'title', v_task.title
  ));

  RETURN jsonb_build_object(
    'success', true,
    'task_id', v_task.id,
    'assigned_to', p_actor_id,
    'idempotent', false
  );
END;
$function$;
