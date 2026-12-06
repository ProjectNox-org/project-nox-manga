-- Project Nox P0 Homologation — Pipeline Integrity, Mandatory Deadlines & Manager Consistency
-- Idempotent & additive update to Scan pipeline RPCs and provider constraint.

ALTER TABLE public.scan_production_files
  DROP CONSTRAINT IF EXISTS scan_production_files_provider_check;

ALTER TABLE public.scan_production_files
  ADD CONSTRAINT scan_production_files_provider_check
  CHECK (provider = ANY (ARRAY['TELEGRAM'::text, 'STORAGE'::text, 'BRIDGE'::text, 'PRIVATE_VAULT'::text]));

-- ---------------------------------------------------------------------------
-- 1. CLAIM STAGE: mandatory D+0..D+3 deadline for ALL claimable stages (incl. RAW)
--    + supports allowed_position_ids OR position_id, and OWNER/ADMIN/MANAGER.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.claim_scan_chapter_stage_ysql(
  p_chapter_stage_id uuid,
  p_actor_id uuid,
  p_is_global_admin boolean DEFAULT false,
  p_due_at timestamptz DEFAULT NULL,
  p_notes text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_stage public.scan_chapter_stages;
  v_workflow_stage public.scan_workflow_stages;
  v_member_role text;
  v_actor_name text := 'Membro';
  v_has_required_position boolean := false;
  v_admin_intervention boolean := false;
  v_rows_updated integer;
  v_sp_today date;
  v_chosen_sp_date date;
  v_normalized_due_at timestamptz := NULL;
  v_is_deadline_required boolean := false;
  v_req_positions uuid[];
BEGIN
  IF p_actor_id IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_stage FROM public.scan_chapter_stages WHERE id = p_chapter_stage_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CHAPTER_STAGE_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  IF v_stage.status = 'IN_PROGRESS' AND v_stage.assigned_to = p_actor_id THEN
    RETURN jsonb_build_object('success', true, 'status', 'IN_PROGRESS', 'idempotent', true, 'due_at', v_stage.due_at);
  END IF;

  SELECT role INTO v_member_role
  FROM public.scan_members
  WHERE scan_id = v_stage.scan_id
    AND user_id = p_actor_id
    AND COALESCE(hidden_by_admin, false) = false;

  IF v_member_role IS NULL AND NOT COALESCE(p_is_global_admin, false) THEN
    RAISE EXCEPTION 'SCAN_MEMBERSHIP_REQUIRED' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_workflow_stage
  FROM public.scan_workflow_stages
  WHERE id = v_stage.stage_id AND scan_id = v_stage.scan_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'WORKFLOW_STAGE_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  IF v_workflow_stage.slug = 'publicado' THEN
    RAISE EXCEPTION 'FINAL_STAGE_NOT_CLAIMABLE' USING ERRCODE = '22023';
  END IF;

  IF v_workflow_stage.slug = 'pre_aprovado' THEN
    IF COALESCE(v_member_role, '') NOT IN ('OWNER', 'ADMIN', 'MANAGER') AND NOT COALESCE(p_is_global_admin, false) THEN
      RAISE EXCEPTION 'LEADERSHIP_CLAIM_REQUIRED' USING ERRCODE = '42501';
    END IF;
    v_admin_intervention := true;
  ELSE
    v_req_positions := COALESCE(v_workflow_stage.allowed_position_ids, ARRAY[]::uuid[]);
    IF (v_req_positions IS NULL OR array_length(v_req_positions, 1) IS NULL) AND v_workflow_stage.position_id IS NOT NULL THEN
      v_req_positions := ARRAY[v_workflow_stage.position_id];
    END IF;

    IF v_req_positions IS NOT NULL AND array_length(v_req_positions, 1) > 0 THEN
      SELECT EXISTS (
        SELECT 1
        FROM public.scan_member_positions smp
        JOIN public.scan_positions sp ON sp.id = smp.position_id
        WHERE smp.scan_id = v_stage.scan_id
          AND smp.user_id = p_actor_id
          AND COALESCE(smp.hidden_by_admin, false) = false
          AND COALESCE(sp.is_active, true) = true
          AND smp.position_id = ANY(v_req_positions)
      ) INTO v_has_required_position;

      IF NOT v_has_required_position THEN
        IF COALESCE(v_member_role, '') IN ('OWNER', 'ADMIN', 'MANAGER') OR COALESCE(p_is_global_admin, false) THEN
          v_admin_intervention := true;
        ELSE
          RAISE EXCEPTION 'STAGE_POSITION_REQUIRED' USING ERRCODE = '42501';
        END IF;
      END IF;
    END IF;
  END IF;

  v_is_deadline_required := v_workflow_stage.slug IN (
    'raw', 'raw_provider', 'traducao', 'clean_redraw', 'clean', 'typeset', 'revisor_qc', 'qc', 'revisao'
  );

  v_sp_today := (now() AT TIME ZONE 'America/Sao_Paulo')::date;

  IF v_is_deadline_required THEN
    IF p_due_at IS NULL THEN
      RAISE EXCEPTION 'DEADLINE_SELECTION_REQUIRED' USING ERRCODE = '22023';
    END IF;
    v_chosen_sp_date := (p_due_at AT TIME ZONE 'America/Sao_Paulo')::date;
    IF v_chosen_sp_date < v_sp_today THEN
      RAISE EXCEPTION 'DEADLINE_CANNOT_BE_IN_PAST' USING ERRCODE = '22023';
    END IF;
    IF v_chosen_sp_date > v_sp_today + 3 THEN
      RAISE EXCEPTION 'DEADLINE_EXCEEDS_MAX_THREE_DAYS' USING ERRCODE = '22023';
    END IF;
    v_normalized_due_at := ((v_chosen_sp_date + interval '23 hours 59 minutes 59.999 seconds') AT TIME ZONE 'America/Sao_Paulo');
  ELSIF p_due_at IS NOT NULL THEN
    v_chosen_sp_date := (p_due_at AT TIME ZONE 'America/Sao_Paulo')::date;
    IF v_chosen_sp_date < v_sp_today THEN
      RAISE EXCEPTION 'DEADLINE_CANNOT_BE_IN_PAST' USING ERRCODE = '22023';
    END IF;
    IF v_chosen_sp_date > v_sp_today + 3 THEN
      RAISE EXCEPTION 'DEADLINE_EXCEEDS_MAX_THREE_DAYS' USING ERRCODE = '22023';
    END IF;
    v_normalized_due_at := ((v_chosen_sp_date + interval '23 hours 59 minutes 59.999 seconds') AT TIME ZONE 'America/Sao_Paulo');
  END IF;

  UPDATE public.scan_chapter_stages
  SET status = 'IN_PROGRESS',
      assigned_to = p_actor_id,
      claimed_at = now(),
      due_at = COALESCE(v_normalized_due_at, due_at),
      original_due_at = COALESCE(v_normalized_due_at, original_due_at, due_at),
      notes = COALESCE(NULLIF(trim(p_notes), ''), notes),
      extension_count = 0,
      extended_at = NULL,
      due_warning_sent_at = NULL,
      last_activity_at = now(),
      updated_at = now()
  WHERE id = v_stage.id
    AND status IN ('AVAILABLE', 'REWORK')
    AND (assigned_to IS NULL OR assigned_to = p_actor_id);

  GET DIAGNOSTICS v_rows_updated = ROW_COUNT;
  IF v_rows_updated = 0 THEN
    RAISE EXCEPTION 'STAGE_ALREADY_CLAIMED' USING ERRCODE = '23505';
  END IF;

  SELECT COALESCE(display_name, username, 'Membro') INTO v_actor_name
  FROM public.members WHERE id = p_actor_id;

  INSERT INTO public.scan_chapter_timeline (
    scan_id, production_chapter_id, stage_id, stage_slug, event_type, user_id, user_name, details
  ) VALUES (
    v_stage.scan_id,
    COALESCE(v_stage.production_chapter_id, v_stage.chapter_id),
    v_stage.stage_id,
    v_workflow_stage.slug,
    'CLAIMED',
    p_actor_id,
    COALESCE(v_actor_name, 'Membro'),
    jsonb_build_object(
      'stage_name', v_workflow_stage.name,
      'is_admin_intervention', v_admin_intervention,
      'due_at', v_normalized_due_at,
      'notes', NULLIF(trim(p_notes), '')
    )
  );

  RETURN jsonb_build_object(
    'success', true,
    'status', 'IN_PROGRESS',
    'due_at', v_normalized_due_at,
    'is_admin_intervention', v_admin_intervention
  );
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. EXTEND DEADLINE: accept OWNER/ADMIN/MANAGER + strict D+3 from anchor
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.extend_scan_chapter_stage_ysql(
  p_chapter_stage_id uuid,
  p_actor_id uuid,
  p_is_global_admin boolean DEFAULT false,
  p_new_due_at timestamptz DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_stage public.scan_chapter_stages;
  v_workflow_stage public.scan_workflow_stages;
  v_actor_name text := 'Membro';
  v_old_due_at timestamptz;
  v_anchor_sp_date date;
  v_max_sp_date date;
  v_old_sp_date date;
  v_new_sp_date date;
  v_new_due_at timestamptz;
  v_member_role text;
BEGIN
  IF p_actor_id IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_stage
  FROM public.scan_chapter_stages
  WHERE id = p_chapter_stage_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'CHAPTER_STAGE_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  IF v_stage.status <> 'IN_PROGRESS' THEN
    RAISE EXCEPTION 'STAGE_NOT_IN_PROGRESS' USING ERRCODE = '22023';
  END IF;

  SELECT role INTO v_member_role
  FROM public.scan_members
  WHERE scan_id = v_stage.scan_id AND user_id = p_actor_id AND COALESCE(hidden_by_admin, false) = false;

  IF v_stage.assigned_to IS DISTINCT FROM p_actor_id THEN
    IF NOT COALESCE(p_is_global_admin, false) AND COALESCE(v_member_role, '') NOT IN ('OWNER', 'ADMIN', 'MANAGER') THEN
      RAISE EXCEPTION 'STAGE_NOT_ASSIGNED_TO_ACTOR' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF v_stage.due_at IS NULL THEN
    RAISE EXCEPTION 'NO_DEADLINE_REGISTERED' USING ERRCODE = '22023';
  END IF;

  v_old_due_at := v_stage.due_at;
  IF v_old_due_at <= now() THEN
    RAISE EXCEPTION 'DEADLINE_ALREADY_EXPIRED' USING ERRCODE = '22023';
  END IF;

  v_anchor_sp_date := (COALESCE(v_stage.claimed_at, v_stage.created_at, now()) AT TIME ZONE 'America/Sao_Paulo')::date;
  v_max_sp_date := v_anchor_sp_date + 3;
  v_old_sp_date := (v_old_due_at AT TIME ZONE 'America/Sao_Paulo')::date;

  IF p_new_due_at IS NULL THEN
    IF v_old_sp_date >= v_max_sp_date THEN
      RAISE EXCEPTION 'DEADLINE_EXCEEDS_MAX_THREE_DAYS' USING ERRCODE = '22023';
    END IF;
    v_new_sp_date := LEAST(v_old_sp_date + 1, v_max_sp_date);
  ELSE
    v_new_sp_date := (p_new_due_at AT TIME ZONE 'America/Sao_Paulo')::date;
    IF v_new_sp_date <= v_old_sp_date THEN
      RAISE EXCEPTION 'DEADLINE_EXTENSION_MUST_ADVANCE' USING ERRCODE = '22023';
    END IF;
    IF v_new_sp_date > v_max_sp_date THEN
      RAISE EXCEPTION 'DEADLINE_EXCEEDS_MAX_THREE_DAYS' USING ERRCODE = '22023';
    END IF;
  END IF;

  v_new_due_at := ((v_new_sp_date + interval '23 hours 59 minutes 59.999 seconds') AT TIME ZONE 'America/Sao_Paulo');

  UPDATE public.scan_chapter_stages
  SET due_at = v_new_due_at,
      extension_count = COALESCE(extension_count, 0) + 1,
      extended_at = now(),
      due_warning_sent_at = NULL,
      last_activity_at = now(),
      updated_at = now()
  WHERE id = v_stage.id;

  SELECT * INTO v_workflow_stage FROM public.scan_workflow_stages WHERE id = v_stage.stage_id;
  SELECT COALESCE(display_name, username, 'Membro') INTO v_actor_name FROM public.members WHERE id = p_actor_id;

  INSERT INTO public.scan_chapter_timeline (
    scan_id, production_chapter_id, stage_id, stage_slug, event_type, user_id, user_name, details
  ) VALUES (
    v_stage.scan_id,
    COALESCE(v_stage.production_chapter_id, v_stage.chapter_id),
    v_stage.stage_id,
    COALESCE(v_workflow_stage.slug, 'etapa'),
    'EXTENDED',
    p_actor_id,
    COALESCE(v_actor_name, 'Membro'),
    jsonb_build_object(
      'previous_due_at', v_old_due_at,
      'new_due_at', v_new_due_at,
      'max_allowed_sp_date', v_max_sp_date,
      'stage_name', COALESCE(v_workflow_stage.name, 'Etapa')
    )
  );

  RETURN jsonb_build_object(
    'success', true,
    'due_at', v_new_due_at,
    'extension_count', COALESCE(v_stage.extension_count, 0) + 1,
    'max_due_date', v_max_sp_date
  );
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. RECONCILE DEPENDENCIES (incl. REWORK blocking when upstream reopens)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reconcile_scan_chapter_dependencies_ysql(p_production_chapter_id uuid)
RETURNS void
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_output record;
  v_stage record;
  v_dependency text;
  v_dependencies_satisfied boolean;
  v_dependency_stage record;
  v_dependency_has_output boolean;
  v_dep_satisfied_one boolean;
BEGIN
  FOR v_output IN
    SELECT id, stage_slug, input_files
    FROM public.scan_production_files
    WHERE production_chapter_id = p_production_chapter_id
      AND is_current = true
      AND jsonb_array_length(COALESCE(input_files, '[]'::jsonb)) > 0
  LOOP
    IF EXISTS (
      SELECT 1
      FROM jsonb_array_elements(v_output.input_files) AS input_file
      WHERE COALESCE(input_file->>'file_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
        AND NOT EXISTS (
          SELECT 1
          FROM public.scan_production_files captured
          WHERE captured.id = (input_file->>'file_id')::uuid
            AND captured.is_current = true
        )
    ) THEN
      UPDATE public.scan_production_files
      SET is_stale = true,
          stale_reason = 'Um insumo usado nesta entrega foi removido ou atualizado.'
      WHERE id = v_output.id;

      UPDATE public.scan_chapter_stages chapter_stage
      SET status = 'REWORK',
          rejection_reason = 'Um insumo usado nesta entrega foi removido ou atualizado. Revalidação necessária.',
          completed_at = NULL,
          completed_by = NULL,
          last_activity_at = now(),
          updated_at = now()
      FROM public.scan_workflow_stages workflow_stage
      WHERE chapter_stage.production_chapter_id = p_production_chapter_id
        AND workflow_stage.id = chapter_stage.stage_id
        AND workflow_stage.slug = v_output.stage_slug
        AND chapter_stage.status IN ('DONE', 'AVAILABLE', 'IN_PROGRESS');
    END IF;
  END LOOP;

  FOR v_stage IN
    SELECT chapter_stage.id, chapter_stage.status, workflow_stage.dependencies,
           workflow_stage.requires_output, workflow_stage.slug
    FROM public.scan_chapter_stages chapter_stage
    JOIN public.scan_workflow_stages workflow_stage ON workflow_stage.id = chapter_stage.stage_id
    WHERE chapter_stage.production_chapter_id = p_production_chapter_id
      AND COALESCE(array_length(workflow_stage.dependencies, 1), 0) > 0
      AND chapter_stage.status IN ('PENDING', 'BLOCKED', 'AVAILABLE', 'IN_PROGRESS', 'DONE', 'REWORK')
    ORDER BY workflow_stage.display_order ASC
  LOOP
    v_dependencies_satisfied := true;
    FOREACH v_dependency IN ARRAY COALESCE(v_stage.dependencies, ARRAY[]::text[]) LOOP
      SELECT chapter_stage.status, workflow_stage.requires_output, workflow_stage.output_type, workflow_stage.slug, workflow_stage.id
      INTO v_dependency_stage
      FROM public.scan_chapter_stages chapter_stage
      JOIN public.scan_workflow_stages workflow_stage ON workflow_stage.id = chapter_stage.stage_id
      WHERE chapter_stage.production_chapter_id = p_production_chapter_id
        AND (
          workflow_stage.slug = v_dependency
          OR (v_dependency = 'clean' AND workflow_stage.slug = 'clean_redraw')
          OR (v_dependency = 'clean_redraw' AND workflow_stage.slug = 'clean')
          OR (v_dependency = 'raw' AND workflow_stage.slug = 'raw_provider')
          OR (v_dependency = 'raw_provider' AND workflow_stage.slug = 'raw')
          OR (v_dependency = 'revisao' AND workflow_stage.slug = 'revisor_qc')
          OR (v_dependency = 'revisor_qc' AND workflow_stage.slug = 'revisao')
        )
      LIMIT 1;

      v_dep_satisfied_one := true;
      IF NOT FOUND OR v_dependency_stage.status NOT IN ('DONE', 'SKIPPED') THEN
        v_dep_satisfied_one := false;
      ELSIF v_dependency_stage.status = 'DONE'
        AND COALESCE(v_dependency_stage.requires_output, true)
        AND COALESCE(v_dependency_stage.output_type, 'FILE') <> 'NONE'
        AND v_dependency_stage.slug NOT IN ('revisor_qc', 'qc', 'revisao', 'pre_aprovado', 'publicado')
      THEN
        SELECT EXISTS (
          SELECT 1
          FROM public.scan_production_files
          WHERE production_chapter_id = p_production_chapter_id
            AND stage_id = v_dependency_stage.id
            AND is_current = true
            AND COALESCE(is_stale, false) = false
        ) INTO v_dependency_has_output;
        IF NOT v_dependency_has_output THEN
          v_dep_satisfied_one := false;
        END IF;
      END IF;

      IF NOT v_dep_satisfied_one THEN
        v_dependencies_satisfied := false;
        EXIT;
      END IF;
    END LOOP;

    IF v_dependencies_satisfied AND v_stage.status IN ('PENDING', 'BLOCKED') THEN
      UPDATE public.scan_chapter_stages
      SET status = 'AVAILABLE',
          availability_version = COALESCE(availability_version, 1) + 1,
          availability_reason = 'dependencies_satisfied',
          notified_available = false,
          last_activity_at = now(),
          updated_at = now()
      WHERE id = v_stage.id
        AND status IN ('PENDING', 'BLOCKED');
    ELSIF NOT v_dependencies_satisfied AND v_stage.status IN ('AVAILABLE', 'IN_PROGRESS', 'DONE', 'REWORK') THEN
      UPDATE public.scan_chapter_stages
      SET status = 'BLOCKED',
          assigned_to = NULL,
          claimed_at = NULL,
          due_at = NULL,
          original_due_at = NULL,
          completed_at = NULL,
          completed_by = NULL,
          availability_reason = 'upstream_reopened',
          last_activity_at = now(),
          updated_at = now()
      WHERE id = v_stage.id;

      UPDATE public.scan_production_files
      SET is_stale = true,
          stale_reason = 'Etapa a montante reaberta para correção.'
      WHERE production_chapter_id = p_production_chapter_id
        AND stage_slug = v_stage.slug
        AND is_current = true;
    END IF;
  END LOOP;
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. RETURN STAGE: allow OWNER/ADMIN/MANAGER + alias matching
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.return_scan_chapter_stage_ysql(
  p_source_stage_id uuid,
  p_actor_id uuid,
  p_is_global_admin boolean,
  p_target_stage_slug text,
  p_reason text
) RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_source public.scan_chapter_stages;
  v_source_workflow public.scan_workflow_stages;
  v_target public.scan_chapter_stages;
  v_target_workflow public.scan_workflow_stages;
  v_member_role text;
  v_actor_name text := 'Membro';
  v_availability_version integer;
  v_chapter_id uuid;
  v_has_source_position boolean := false;
  v_devolved_stage public.scan_chapter_stages;
BEGIN
  IF p_actor_id IS NULL THEN RAISE EXCEPTION 'AUTHENTICATION_REQUIRED' USING ERRCODE = '42501'; END IF;
  IF length(trim(COALESCE(p_reason, ''))) < 3 THEN
    RAISE EXCEPTION 'REWORK_REASON_REQUIRED' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_source FROM public.scan_chapter_stages WHERE id = p_source_stage_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'CHAPTER_STAGE_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;

  SELECT * INTO v_source_workflow FROM public.scan_workflow_stages WHERE id = v_source.stage_id;

  SELECT role INTO v_member_role
  FROM public.scan_members
  WHERE scan_id = v_source.scan_id AND user_id = p_actor_id AND COALESCE(hidden_by_admin, false) = false;

  IF v_member_role IS NULL AND NOT COALESCE(p_is_global_admin, false) THEN
    RAISE EXCEPTION 'SCAN_MEMBERSHIP_REQUIRED' USING ERRCODE = '42501';
  END IF;

  IF COALESCE(v_member_role, '') NOT IN ('OWNER', 'ADMIN', 'MANAGER') AND NOT COALESCE(p_is_global_admin, false) THEN
    IF v_source.assigned_to IS DISTINCT FROM p_actor_id THEN
      IF v_source_workflow.allowed_position_ids IS NOT NULL AND array_length(v_source_workflow.allowed_position_ids, 1) > 0 THEN
        SELECT EXISTS (
          SELECT 1 FROM public.scan_member_positions smp
          WHERE smp.scan_id = v_source.scan_id AND smp.user_id = p_actor_id
            AND COALESCE(smp.hidden_by_admin, false) = false
            AND smp.position_id = ANY(v_source_workflow.allowed_position_ids)
        ) INTO v_has_source_position;
      END IF;
      IF NOT v_has_source_position THEN
        RAISE EXCEPTION 'STAGE_RETURN_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  v_chapter_id := COALESCE(v_source.production_chapter_id, v_source.chapter_id);

  SELECT chapter_stage.* INTO v_target
  FROM public.scan_chapter_stages chapter_stage
  JOIN public.scan_workflow_stages workflow_stage ON workflow_stage.id = chapter_stage.stage_id
  WHERE chapter_stage.scan_id = v_source.scan_id
    AND COALESCE(chapter_stage.production_chapter_id, chapter_stage.chapter_id) = v_chapter_id
    AND (
      workflow_stage.slug = p_target_stage_slug
      OR (p_target_stage_slug = 'clean' AND workflow_stage.slug = 'clean_redraw')
      OR (p_target_stage_slug = 'clean_redraw' AND workflow_stage.slug = 'clean')
      OR (p_target_stage_slug = 'revisao' AND workflow_stage.slug = 'revisor_qc')
      OR (p_target_stage_slug = 'revisor_qc' AND workflow_stage.slug = 'revisao')
      OR (p_target_stage_slug = 'typesetter' AND workflow_stage.slug = 'typeset')
    )
  FOR UPDATE OF chapter_stage;
  IF NOT FOUND THEN RAISE EXCEPTION 'REWORK_TARGET_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;

  SELECT * INTO v_target_workflow
  FROM public.scan_workflow_stages
  WHERE id = v_target.stage_id AND scan_id = v_source.scan_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'WORKFLOW_STAGE_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;

  v_availability_version := COALESCE(v_target.availability_version, 1) + 1;
  UPDATE public.scan_chapter_stages
  SET status = 'REWORK',
      rejection_reason = trim(p_reason),
      return_to_stage_id = v_source.id,
      previous_assigned_to = assigned_to,
      assigned_to = NULL,
      claimed_at = NULL,
      due_at = NULL,
      original_due_at = NULL,
      completed_at = NULL,
      completed_by = NULL,
      availability_version = v_availability_version,
      availability_reason = 'rework',
      notified_available = false,
      last_activity_at = now(),
      updated_at = now()
  WHERE id = v_target.id;

  IF v_source.id <> v_target.id THEN
    UPDATE public.scan_chapter_stages
    SET status = 'BLOCKED',
        assigned_to = NULL,
        claimed_at = NULL,
        due_at = NULL,
        original_due_at = NULL,
        completed_at = NULL,
        completed_by = NULL,
        availability_reason = 'rework_returned_upstream',
        last_activity_at = now(),
        updated_at = now()
    WHERE id = v_source.id;

    UPDATE public.scan_production_files
    SET is_stale = true,
        stale_reason = 'Etapa devolvida para correção a montante.'
    WHERE production_chapter_id = v_chapter_id
      AND stage_id = v_source.stage_id
      AND is_current = true;
  END IF;

  UPDATE public.scan_production_chapters
  SET checklist_state = COALESCE(checklist_state, '{}'::jsonb) - 'editorial_conference',
      updated_at = now()
  WHERE id = v_chapter_id;

  SELECT COALESCE(display_name, username, 'Membro') INTO v_actor_name
  FROM public.members WHERE id = p_actor_id;

  INSERT INTO public.scan_chapter_timeline (
    scan_id, production_chapter_id, stage_id, stage_slug, event_type,
    user_id, user_name, details
  ) VALUES (
    v_source.scan_id, v_chapter_id, v_target.stage_id, v_target_workflow.slug,
    'REWORK_REQUESTED', p_actor_id, COALESCE(v_actor_name, 'Membro'),
    jsonb_build_object(
      'reason', trim(p_reason),
      'source_stage_id', v_source.id,
      'source_stage_slug', COALESCE(v_source_workflow.slug, ''),
      'target_stage_slug', v_target_workflow.slug,
      'availability_version', v_availability_version
    )
  );

  PERFORM public.reconcile_scan_chapter_dependencies_ysql(v_chapter_id);

  SELECT * INTO v_devolved_stage FROM public.scan_chapter_stages WHERE id = v_target.id;
  UPDATE public.scan_production_chapters
  SET current_stage_slug = v_target_workflow.slug,
      status = CASE WHEN status = 'PUBLISHED' THEN 'PUBLISHED' ELSE 'IN_PRODUCTION' END,
      updated_at = now()
  WHERE id = v_chapter_id;

  RETURN jsonb_build_object(
    'success', true,
    'status', 'REWORK',
    'target_stage_id', v_target.id,
    'target_stage_slug', v_target_workflow.slug,
    'availability_version', v_availability_version
  );
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. COMPLETE STAGE: enforce IN_PROGRESS/REWORK + upstream dependencies + aliases
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.complete_scan_chapter_stage_ysql(
  p_chapter_stage_id uuid,
  p_actor_id uuid,
  p_is_global_admin boolean,
  p_notes text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_stage public.scan_chapter_stages;
  v_workflow_stage public.scan_workflow_stages;
  v_member_role text;
  v_actor_name text;
  v_open_uploads integer;
  v_has_file boolean;
  v_upstream_inputs jsonb := '[]'::jsonb;
  v_chapter_id uuid;
  v_dep text;
  v_dep_stage record;
  v_dep_has_file boolean;
BEGIN
  SELECT * INTO v_stage FROM public.scan_chapter_stages WHERE id = p_chapter_stage_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'CHAPTER_STAGE_NOT_FOUND'; END IF;
  IF v_stage.status = 'DONE' THEN RETURN jsonb_build_object('success', true, 'status', 'DONE', 'idempotent', true); END IF;

  IF v_stage.status NOT IN ('IN_PROGRESS', 'REWORK') THEN
    RAISE EXCEPTION 'STAGE_COMPLETION_NOT_ALLOWED';
  END IF;

  SELECT role INTO v_member_role
  FROM public.scan_members
  WHERE scan_id = v_stage.scan_id
    AND user_id = p_actor_id
    AND COALESCE(hidden_by_admin, false) = false;

  IF v_member_role IS NULL AND NOT COALESCE(p_is_global_admin, false) THEN
    RAISE EXCEPTION 'SCAN_MEMBERSHIP_REQUIRED';
  END IF;

  IF NOT COALESCE(p_is_global_admin, false)
     AND COALESCE(v_member_role, '') NOT IN ('OWNER', 'ADMIN', 'MANAGER')
     AND v_stage.assigned_to IS DISTINCT FROM p_actor_id
  THEN
    RAISE EXCEPTION 'STAGE_COMPLETION_NOT_ALLOWED';
  END IF;

  SELECT * INTO v_workflow_stage FROM public.scan_workflow_stages WHERE id = v_stage.stage_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'WORKFLOW_STAGE_NOT_FOUND'; END IF;

  v_chapter_id := COALESCE(v_stage.production_chapter_id, v_stage.chapter_id);

  -- Enforce upstream dependencies even for leadership/global admins
  FOREACH v_dep IN ARRAY COALESCE(v_workflow_stage.dependencies, ARRAY[]::text[]) LOOP
    SELECT cs.status, ws.requires_output, ws.output_type, ws.slug, ws.id
    INTO v_dep_stage
    FROM public.scan_chapter_stages cs
    JOIN public.scan_workflow_stages ws ON ws.id = cs.stage_id
    WHERE COALESCE(cs.production_chapter_id, cs.chapter_id) = v_chapter_id
      AND (
        ws.slug = v_dep
        OR (v_dep = 'clean' AND ws.slug = 'clean_redraw')
        OR (v_dep = 'clean_redraw' AND ws.slug = 'clean')
        OR (v_dep = 'raw' AND ws.slug = 'raw_provider')
        OR (v_dep = 'raw_provider' AND ws.slug = 'raw')
        OR (v_dep = 'revisao' AND ws.slug = 'revisor_qc')
        OR (v_dep = 'revisor_qc' AND ws.slug = 'revisao')
      )
    LIMIT 1;

    IF NOT FOUND OR v_dep_stage.status NOT IN ('DONE', 'SKIPPED') THEN
      RAISE EXCEPTION 'STAGE_DEPENDENCIES_NOT_MET';
    END IF;

    IF v_dep_stage.status = 'DONE'
       AND COALESCE(v_dep_stage.requires_output, true)
       AND COALESCE(v_dep_stage.output_type, 'FILE') <> 'NONE'
       AND v_dep_stage.slug NOT IN ('revisor_qc', 'qc', 'revisao', 'pre_aprovado', 'publicado')
    THEN
      SELECT EXISTS (
        SELECT 1 FROM public.scan_production_files
        WHERE production_chapter_id = v_chapter_id
          AND stage_id = v_dep_stage.id
          AND is_current = true
          AND COALESCE(is_stale, false) = false
      ) INTO v_dep_has_file;
      IF NOT v_dep_has_file THEN
        RAISE EXCEPTION 'STAGE_DEPENDENCIES_NOT_MET';
      END IF;
    END IF;
  END LOOP;

  SELECT count(*) INTO v_open_uploads
  FROM public.scan_pipeline_upload_attempts
  WHERE production_chapter_id = v_chapter_id
    AND stage_id = v_stage.stage_id
    AND status IN ('UPLOADING', 'FAILED')
    AND expires_at > now();
  IF v_open_uploads > 0 THEN RAISE EXCEPTION 'UPLOADS_PENDING'; END IF;

  IF COALESCE(v_workflow_stage.requires_output, true)
     AND COALESCE(v_workflow_stage.output_type, 'FILE') <> 'NONE'
     AND v_workflow_stage.slug NOT IN ('revisor_qc', 'qc', 'revisao', 'pre_aprovado', 'publicado')
  THEN
    SELECT EXISTS (
      SELECT 1 FROM public.scan_production_files
      WHERE production_chapter_id = v_chapter_id
        AND stage_id = v_stage.stage_id
        AND is_current = true
    ) INTO v_has_file;
    IF NOT v_has_file THEN RAISE EXCEPTION 'STAGE_OUTPUT_REQUIRED'; END IF;
  END IF;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'stage_slug', production_file.stage_slug, 'file_id', production_file.id,
    'file_name', production_file.file_name, 'delivery_key', production_file.delivery_key,
    'version', production_file.version
  ) ORDER BY production_file.file_name, production_file.version), '[]'::jsonb)
  INTO v_upstream_inputs
  FROM public.scan_production_files production_file
  WHERE production_file.production_chapter_id = v_chapter_id
    AND production_file.is_current = true
    AND (
      production_file.stage_slug = ANY(COALESCE(v_workflow_stage.dependencies, ARRAY[]::text[]))
      OR ('clean_redraw' = ANY(COALESCE(v_workflow_stage.dependencies, ARRAY[]::text[])) AND production_file.stage_slug = 'clean')
      OR ('clean' = ANY(COALESCE(v_workflow_stage.dependencies, ARRAY[]::text[])) AND production_file.stage_slug = 'clean_redraw')
      OR ('raw' = ANY(COALESCE(v_workflow_stage.dependencies, ARRAY[]::text[])) AND production_file.stage_slug = 'raw_provider')
      OR ('raw_provider' = ANY(COALESCE(v_workflow_stage.dependencies, ARRAY[]::text[])) AND production_file.stage_slug = 'raw')
    );

  UPDATE public.scan_production_files
  SET input_files = v_upstream_inputs,
      is_stale = false,
      stale_reason = NULL
  WHERE production_chapter_id = v_chapter_id
    AND stage_id = v_stage.stage_id
    AND is_current = true;

  UPDATE public.scan_chapter_stages
  SET status = 'DONE',
      completed_at = now(),
      completed_by = p_actor_id,
      notes = COALESCE(p_notes, notes),
      rejection_reason = NULL,
      return_to_stage_id = NULL,
      last_activity_at = now(),
      updated_at = now()
  WHERE id = v_stage.id;

  SELECT COALESCE(display_name, username, 'Membro') INTO v_actor_name
  FROM public.members WHERE id = p_actor_id;

  INSERT INTO public.scan_chapter_timeline (
    scan_id, production_chapter_id, stage_id, stage_slug, event_type, user_id, user_name, details
  ) VALUES (
    v_stage.scan_id, v_chapter_id, v_stage.stage_id,
    v_workflow_stage.slug, 'COMPLETED', p_actor_id, COALESCE(v_actor_name, 'Membro'),
    jsonb_build_object('notes', p_notes, 'lineage', v_upstream_inputs)
  );

  PERFORM public.reconcile_scan_chapter_dependencies_ysql(v_chapter_id);
  RETURN jsonb_build_object('success', true, 'status', 'DONE', 'input_file_count', jsonb_array_length(v_upstream_inputs));
END;
$$;
