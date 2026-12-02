-- Project Nox P0 Supremo — Core Scans Migration (Idempotent & Additive)
-- Covers:
--  1. Schema extensions (invites.position_ids, references.notes, academy.material_type/target_position_ids,
--     qc_issues.region_label/file_version, channels.allowed_position_ids, notifications type relaxation)
--  2. Authoritative claim_scan_chapter_stage_ysql (0..3 days America/Sao_Paulo inclusive 23:59:59)
--  3. Authoritative extend_scan_chapter_stage_ysql (multi-step up to claim date + 3 days, blocks post-expiry)
--  4. Cascade return_scan_chapter_stage_ysql & reconcile_scan_chapter_dependencies_ysql
--  5. Pipeline internal delete_scan_production_chapter_ysql (OWNER/ADMIN, supports PUBLISHED internal record)
--  6. Role-hierarchical create_scan_invite_ysql (OWNER->ADMIN/MEMBER, ADMIN->MEMBER only, never OWNER)
--  7. Authoritative mark_scan_notification_read_ysql (single or all unread)
--  8. Enriched process_expired_scan_stages_ysql (idempotent auto-drop + structured event list)

-- ---------------------------------------------------------------------------
-- 1. ADDITIVE SCHEMA COLUMNS & CONSTRAINTS
-- ---------------------------------------------------------------------------

ALTER TABLE public.scan_invites
  ADD COLUMN IF NOT EXISTS position_ids uuid[] NOT NULL DEFAULT '{}'::uuid[];

ALTER TABLE public.work_references
  ADD COLUMN IF NOT EXISTS notes text,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT now();

ALTER TABLE public.scan_academy_tutorials
  ADD COLUMN IF NOT EXISTS material_type text NOT NULL DEFAULT 'TUTORIAL',
  ADD COLUMN IF NOT EXISTS target_position_ids uuid[] NOT NULL DEFAULT '{}'::uuid[];

ALTER TABLE public.scan_chapter_qc_issues
  ADD COLUMN IF NOT EXISTS region_label text,
  ADD COLUMN IF NOT EXISTS file_version integer;

ALTER TABLE public.scan_channels
  ADD COLUMN IF NOT EXISTS allowed_position_ids uuid[] NOT NULL DEFAULT '{}'::uuid[];

ALTER TABLE public.scan_chapter_stages
  ADD COLUMN IF NOT EXISTS claimed_at timestamptz,
  ADD COLUMN IF NOT EXISTS original_due_at timestamptz,
  ADD COLUMN IF NOT EXISTS due_at timestamptz,
  ADD COLUMN IF NOT EXISTS extension_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS extended_at timestamptz,
  ADD COLUMN IF NOT EXISTS due_warning_sent_at timestamptz;

ALTER TABLE public.scan_production_files
  ADD COLUMN IF NOT EXISTS is_stale boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS stale_reason text;

-- Drop narrow CHECK constraint on scan_notifications.type if present
DO $$
DECLARE
  v_conname text;
BEGIN
  SELECT c.conname INTO v_conname
  FROM pg_constraint c
  WHERE c.conrelid = 'public.scan_notifications'::regclass
    AND c.contype = 'c'
    AND pg_get_constraintdef(c.oid) ILIKE '%type%';
  IF v_conname IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.scan_notifications DROP CONSTRAINT %I', v_conname);
  END IF;
EXCEPTION WHEN undefined_table OR undefined_object THEN
  NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_scan_notifications_user_unread
  ON public.scan_notifications(scan_id, user_id, is_read, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_scan_chapter_stages_due_in_progress
  ON public.scan_chapter_stages(status, due_at)
  WHERE status = 'IN_PROGRESS' AND assigned_to IS NOT NULL AND due_at IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 2. CLAIM STAGE WITH STRICT 0..3 DAY SAO PAULO WINDOW
-- ---------------------------------------------------------------------------

DROP FUNCTION IF EXISTS public.claim_scan_chapter_stage_ysql(uuid, uuid, boolean);
DROP FUNCTION IF EXISTS public.claim_scan_chapter_stage_ysql(uuid, uuid, boolean, timestamptz, text);

CREATE OR REPLACE FUNCTION public.claim_scan_chapter_stage_ysql(
  p_chapter_stage_id uuid,
  p_actor_id uuid,
  p_is_global_admin boolean DEFAULT false,
  p_due_at timestamptz DEFAULT NULL,
  p_notes text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql AS $$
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
    IF COALESCE(v_member_role, '') NOT IN ('OWNER', 'ADMIN') AND NOT COALESCE(p_is_global_admin, false) THEN
      RAISE EXCEPTION 'LEADERSHIP_CLAIM_REQUIRED' USING ERRCODE = '42501';
    END IF;
    v_admin_intervention := true;
  ELSIF v_workflow_stage.allowed_position_ids IS NOT NULL
      AND array_length(v_workflow_stage.allowed_position_ids, 1) > 0 THEN
    SELECT EXISTS (
      SELECT 1
      FROM public.scan_member_positions smp
      JOIN public.scan_positions sp ON sp.id = smp.position_id
      WHERE smp.scan_id = v_stage.scan_id
        AND smp.user_id = p_actor_id
        AND COALESCE(smp.hidden_by_admin, false) = false
        AND COALESCE(sp.is_active, true) = true
        AND smp.position_id = ANY(v_workflow_stage.allowed_position_ids)
    ) INTO v_has_required_position;

    IF NOT v_has_required_position THEN
      IF COALESCE(v_member_role, '') IN ('OWNER', 'ADMIN') OR COALESCE(p_is_global_admin, false) THEN
        v_admin_intervention := true;
      ELSE
        RAISE EXCEPTION 'STAGE_POSITION_REQUIRED' USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  v_is_deadline_required := v_workflow_stage.slug IN (
    'traducao', 'clean_redraw', 'clean', 'typeset', 'revisor_qc', 'qc', 'revisao'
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
-- 3. EXTEND DEADLINE (MULTI-STEP CAPPED AT CLAIM DATE + 3 DAYS, NO POST-EXPIRY)
-- ---------------------------------------------------------------------------

DROP FUNCTION IF EXISTS public.extend_scan_chapter_stage_ysql(uuid, uuid);
DROP FUNCTION IF EXISTS public.extend_scan_chapter_stage_ysql(uuid, uuid, boolean);
DROP FUNCTION IF EXISTS public.extend_scan_chapter_stage_ysql(uuid, uuid, boolean, timestamptz);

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
    IF NOT COALESCE(p_is_global_admin, false) AND COALESCE(v_member_role, '') NOT IN ('OWNER', 'ADMIN') THEN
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
    'new_due_at', v_new_due_at,
    'previous_due_at', v_old_due_at,
    'extension_count', COALESCE(v_stage.extension_count, 0) + 1,
    'max_due_date', v_max_sp_date
  );
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. RETURN / REOPEN WITH TRANSITIVE DOWNSTREAM CASCADE INVALIDATION
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.reconcile_scan_chapter_dependencies_ysql(p_production_chapter_id uuid)
RETURNS void LANGUAGE plpgsql AS $$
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

  -- Check if any downstream stage currently has unmet dependencies -> move back to BLOCKED
  FOR v_stage IN
    SELECT chapter_stage.id, chapter_stage.status, workflow_stage.dependencies,
           workflow_stage.requires_output, workflow_stage.slug
    FROM public.scan_chapter_stages chapter_stage
    JOIN public.scan_workflow_stages workflow_stage ON workflow_stage.id = chapter_stage.stage_id
    WHERE chapter_stage.production_chapter_id = p_production_chapter_id
      AND COALESCE(array_length(workflow_stage.dependencies, 1), 0) > 0
      AND chapter_stage.status IN ('PENDING', 'BLOCKED', 'AVAILABLE', 'IN_PROGRESS', 'DONE')
    ORDER BY workflow_stage.display_order ASC
  LOOP
    v_dependencies_satisfied := true;
    FOREACH v_dependency IN ARRAY COALESCE(v_stage.dependencies, ARRAY[]::text[]) LOOP
      SELECT chapter_stage.status, workflow_stage.requires_output, workflow_stage.id
      INTO v_dependency_stage
      FROM public.scan_chapter_stages chapter_stage
      JOIN public.scan_workflow_stages workflow_stage ON workflow_stage.id = chapter_stage.stage_id
      WHERE chapter_stage.production_chapter_id = p_production_chapter_id
        AND (
          workflow_stage.slug = v_dependency
          OR (v_dependency = 'clean' AND workflow_stage.slug = 'clean_redraw')
          OR (v_dependency = 'clean_redraw' AND workflow_stage.slug = 'clean')
          OR (v_dependency = 'revisao' AND workflow_stage.slug = 'revisor_qc')
          OR (v_dependency = 'revisor_qc' AND workflow_stage.slug = 'revisao')
        )
      LIMIT 1;

      v_dep_satisfied_one := true;
      IF NOT FOUND OR v_dependency_stage.status NOT IN ('DONE', 'SKIPPED') THEN
        v_dep_satisfied_one := false;
      ELSIF v_dependency_stage.status = 'DONE' AND COALESCE(v_dependency_stage.requires_output, true) THEN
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
    ELSIF NOT v_dependencies_satisfied AND v_stage.status IN ('AVAILABLE', 'IN_PROGRESS', 'DONE') THEN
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

CREATE OR REPLACE FUNCTION public.return_scan_chapter_stage_ysql(
  p_source_stage_id uuid,
  p_actor_id uuid,
  p_is_global_admin boolean,
  p_target_stage_slug text,
  p_reason text
) RETURNS jsonb LANGUAGE plpgsql AS $$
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

  IF COALESCE(v_member_role, '') NOT IN ('OWNER', 'ADMIN') AND NOT COALESCE(p_is_global_admin, false) THEN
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

  -- Mark target current files as stale (preserve history!) only if explicitly returned for fix,
  -- while invalidating editorial conference & downstream stages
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

  -- Update current_stage_slug on production chapter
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
-- 5. INTERNAL PIPELINE CHAPTER DELETE (ALLOWS PUBLISHED PIPELINE RECORD WITHOUT UNPUBLISHING CATALOG)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.delete_scan_production_chapter_ysql(
  p_production_chapter_id uuid,
  p_confirmation text,
  p_reason text,
  p_actor_id uuid,
  p_is_global_admin boolean DEFAULT false
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  c public.scan_production_chapters;
  r text;
  expected text;
  v_was_published boolean;
  v_vault_keys jsonb := '[]'::jsonb;
BEGIN
  SELECT * INTO c FROM public.scan_production_chapters WHERE id = p_production_chapter_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'PRODUCTION_CHAPTER_NOT_FOUND'; END IF;

  SELECT role INTO r FROM public.scan_members WHERE scan_id = c.scan_id AND user_id = p_actor_id AND COALESCE(hidden_by_admin, false) = false;
  IF COALESCE(r, '') NOT IN ('OWNER', 'ADMIN') THEN
    RAISE EXCEPTION 'DELETE_FORBIDDEN';
  END IF;

  expected := COALESCE(c.chapter_label, c.chapter_number::text);
  IF trim(COALESCE(p_confirmation, '')) NOT IN (c.chapter_number::text, expected, 'CONFIRMAR', trim(COALESCE(c.chapter_label, ''))) THEN
    RAISE EXCEPTION 'CONFIRMATION_INVALID';
  END IF;

  v_was_published := (c.status = 'PUBLISHED');

  SELECT COALESCE(jsonb_agg(file_key), '[]'::jsonb)
    INTO v_vault_keys
  FROM public.scan_production_files
  WHERE production_chapter_id = c.id
    AND storage_backend = 'PRIVATE_VAULT'
    AND file_key IS NOT NULL;

  -- Delete ONLY internal pipeline rows; NEVER touch public.chapters, public.pages, or public.chapter_scans
  DELETE FROM public.scan_notifications WHERE scan_id = c.scan_id AND deep_link LIKE '%' || c.id::text || '%';
  DELETE FROM public.scan_chapter_qc_issues WHERE production_chapter_id = c.id;
  DELETE FROM public.scan_chapter_notes WHERE production_chapter_id = c.id;
  DELETE FROM public.scan_production_files WHERE production_chapter_id = c.id;
  DELETE FROM public.scan_chapter_stages WHERE production_chapter_id = c.id;
  DELETE FROM public.scan_chapter_timeline WHERE production_chapter_id = c.id;
  DELETE FROM public.scan_production_chapters WHERE id = c.id;

  INSERT INTO public.scan_activity (scan_id, user_id, action, details)
  VALUES (
    c.scan_id,
    p_actor_id,
    'PRODUCTION_CHAPTER_DELETED',
    jsonb_build_object(
      'production_chapter_id', c.id,
      'work_id', c.work_id,
      'chapter_number', c.chapter_number,
      'was_published_pipeline_record', v_was_published,
      'public_chapter_preserved', true,
      'reason', COALESCE(NULLIF(trim(p_reason), ''), 'Registro removido da pipeline interna')
    )
  );

  RETURN jsonb_build_object(
    'success', true,
    'chapter_number', c.chapter_number,
    'was_published_pipeline_record', v_was_published,
    'public_chapter_preserved', true,
    'deleted_vault_keys', v_vault_keys
  );
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. HIERARCHICAL INVITES (OWNER->ADMIN/MEMBER, ADMIN->MEMBER ONLY, NEVER OWNER)
-- ---------------------------------------------------------------------------

DROP FUNCTION IF EXISTS public.create_scan_invite_ysql(uuid, uuid, text, integer);
DROP FUNCTION IF EXISTS public.create_scan_invite_ysql(uuid, uuid, text, integer, uuid[]);

CREATE OR REPLACE FUNCTION public.create_scan_invite_ysql(
  p_scan_id uuid,
  p_actor_id uuid,
  p_role text DEFAULT 'MEMBER'::text,
  p_hours integer DEFAULT 24,
  p_position_ids uuid[] DEFAULT '{}'::uuid[]
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_code text;
  v_invite_id uuid;
  v_expires timestamptz;
  v_actor_role text;
  v_clean_positions uuid[] := '{}'::uuid[];
BEGIN
  IF p_scan_id IS NULL OR p_actor_id IS NULL THEN
    RAISE EXCEPTION 'INVITE_ARGUMENT_INVALID' USING ERRCODE = '22023';
  END IF;

  SELECT role INTO v_actor_role
  FROM public.scan_members
  WHERE scan_id = p_scan_id AND user_id = p_actor_id AND COALESCE(hidden_by_admin, false) = false;

  IF COALESCE(v_actor_role, '') NOT IN ('OWNER', 'ADMIN') THEN
    RAISE EXCEPTION 'INVITE_MANAGEMENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF p_role = 'OWNER' THEN
    RAISE EXCEPTION 'INVITE_OWNER_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF p_role NOT IN ('ADMIN', 'MEMBER') THEN
    RAISE EXCEPTION 'INVITE_ROLE_INVALID' USING ERRCODE = '22023';
  END IF;

  IF p_role = 'ADMIN' AND v_actor_role <> 'OWNER' THEN
    RAISE EXCEPTION 'INVITE_ADMIN_REQUIRES_OWNER' USING ERRCODE = '42501';
  END IF;

  IF p_hours IS NULL OR p_hours < 1 OR p_hours > 720 THEN
    RAISE EXCEPTION 'INVITE_EXPIRY_INVALID' USING ERRCODE = '22023';
  END IF;

  IF p_position_ids IS NOT NULL AND array_length(p_position_ids, 1) > 0 THEN
    SELECT COALESCE(array_agg(DISTINCT sp.id), '{}'::uuid[]) INTO v_clean_positions
    FROM public.scan_positions sp
    WHERE sp.scan_id = p_scan_id
      AND sp.id = ANY(p_position_ids)
      AND COALESCE(sp.is_active, true) = true;
  END IF;

  v_code := replace(gen_random_uuid()::text, '-', '');
  v_expires := now() + make_interval(hours => p_hours);

  INSERT INTO public.scan_invites (scan_id, code, role, position_id, position_ids, created_by, expires_at, status)
  VALUES (
    p_scan_id,
    v_code,
    p_role,
    CASE WHEN array_length(v_clean_positions, 1) > 0 THEN v_clean_positions[1] ELSE NULL END,
    v_clean_positions,
    p_actor_id,
    v_expires,
    'PENDING'
  )
  RETURNING id INTO v_invite_id;

  RETURN jsonb_build_object(
    'id', v_invite_id,
    'code', v_code,
    'role', p_role,
    'position_ids', v_clean_positions,
    'expires_at', v_expires
  );
END;
$$;

-- ---------------------------------------------------------------------------
-- 7. MARK SCAN NOTIFICATION READ (SINGLE OR ALL, AUTHORITATIVE UNREAD COUNT)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.mark_scan_notification_read_ysql(
  p_scan_id uuid,
  p_user_id uuid,
  p_notification_id uuid DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  v_updated integer := 0;
  v_unread integer := 0;
BEGIN
  IF p_scan_id IS NULL OR p_user_id IS NULL THEN
    RAISE EXCEPTION 'NOTIFICATION_ARGUMENT_INVALID' USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.scan_members
    WHERE scan_id = p_scan_id AND user_id = p_user_id AND COALESCE(hidden_by_admin, false) = false
  ) THEN
    RAISE EXCEPTION 'SCAN_MEMBERSHIP_REQUIRED' USING ERRCODE = '42501';
  END IF;

  IF p_notification_id IS NOT NULL THEN
    UPDATE public.scan_notifications
    SET is_read = true,
        read_at = COALESCE(read_at, now())
    WHERE id = p_notification_id
      AND scan_id = p_scan_id
      AND user_id = p_user_id
      AND is_read = false;
    GET DIAGNOSTICS v_updated = ROW_COUNT;
  ELSE
    UPDATE public.scan_notifications
    SET is_read = true,
        read_at = COALESCE(read_at, now())
    WHERE scan_id = p_scan_id
      AND user_id = p_user_id
      AND is_read = false;
    GET DIAGNOSTICS v_updated = ROW_COUNT;
  END IF;

  SELECT count(*)::int INTO v_unread
  FROM public.scan_notifications
  WHERE scan_id = p_scan_id
    AND user_id = p_user_id
    AND is_read = false;

  RETURN jsonb_build_object(
    'success', true,
    'updated_count', v_updated,
    'unread_count', v_unread
  );
END;
$$;

-- ---------------------------------------------------------------------------
-- 8. AUTO-DROP EXPIRED STAGES (IDEMPOTENT + RETURNS STRUCTURED EVENTS)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.process_expired_scan_stages_ysql(
  p_scan_id uuid DEFAULT NULL::uuid,
  p_only_test_chapters boolean DEFAULT false
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  r RECORD;
  v_devolved_count integer := 0;
  v_availability_version integer;
  v_devolved_ids uuid[] := '{}';
  v_events jsonb := '[]'::jsonb;
BEGIN
  FOR r IN
    SELECT
      cs.id AS stage_id,
      cs.scan_id,
      cs.assigned_to,
      cs.due_at,
      cs.extension_count,
      cs.availability_version,
      cs.production_chapter_id,
      cs.chapter_id,
      cs.notes,
      ws.id AS workflow_stage_id,
      ws.name AS stage_name,
      ws.slug AS stage_slug,
      pc.chapter_number,
      pc.chapter_title,
      pc.checklist_state,
      w.title AS work_title
    FROM public.scan_chapter_stages cs
    JOIN public.scan_workflow_stages ws ON ws.id = cs.stage_id
    JOIN public.scan_production_chapters pc ON pc.id = COALESCE(cs.production_chapter_id, cs.chapter_id)
    JOIN public.works w ON w.id = pc.work_id
    WHERE cs.status = 'IN_PROGRESS'
      AND cs.assigned_to IS NOT NULL
      AND cs.due_at IS NOT NULL
      AND cs.due_at < now()
      AND cs.due_at >= '2026-12-01T00:00:00Z'::timestamptz
      AND (p_scan_id IS NULL OR cs.scan_id = p_scan_id)
      AND (
        NOT p_only_test_chapters
        OR (COALESCE(pc.checklist_state->>'is_synthetic_fixture', 'false'))::boolean IS TRUE
      )
    FOR UPDATE OF cs
  LOOP
    v_availability_version := COALESCE(r.availability_version, 1) + 1;

    UPDATE public.scan_chapter_stages
    SET status = 'AVAILABLE',
        previous_assigned_to = r.assigned_to,
        assigned_to = NULL,
        claimed_at = NULL,
        due_at = NULL,
        original_due_at = NULL,
        availability_version = v_availability_version,
        availability_reason = 'expired_returned_to_queue',
        notified_available = false,
        notes = CASE
          WHEN notes IS NULL OR notes = '' THEN '[Devolução Automática - Prazo Expirado]'
          ELSE notes || ' | [Devolução Automática - Prazo Expirado]'
        END,
        last_activity_at = now(),
        updated_at = now()
    WHERE id = r.stage_id;

    INSERT INTO public.scan_chapter_timeline (
      scan_id, production_chapter_id, stage_id, stage_slug, event_type,
      user_id, user_name, details
    ) VALUES (
      r.scan_id,
      COALESCE(r.production_chapter_id, r.chapter_id),
      r.workflow_stage_id,
      r.stage_slug,
      'EXPIRED_DEVOLUTION',
      r.assigned_to,
      'Sistema (Expiração de Prazo)',
      jsonb_build_object(
        'reason', 'Prazo de entrega expirado sem conclusão da etapa',
        'previous_assignee', r.assigned_to,
        'due_at', r.due_at,
        'extension_count', r.extension_count,
        'availability_version', v_availability_version,
        'preview_isolated_mode', p_only_test_chapters
      )
    );

    v_events := v_events || jsonb_build_array(jsonb_build_object(
      'stage_id', r.stage_id,
      'scan_id', r.scan_id,
      'production_chapter_id', COALESCE(r.production_chapter_id, r.chapter_id),
      'workflow_stage_id', r.workflow_stage_id,
      'stage_slug', r.stage_slug,
      'stage_name', r.stage_name,
      'chapter_number', r.chapter_number,
      'work_title', r.work_title,
      'previous_assignee', r.assigned_to,
      'due_at', r.due_at,
      'availability_version', v_availability_version
    ));

    v_devolved_ids := array_append(v_devolved_ids, r.stage_id);
    v_devolved_count := v_devolved_count + 1;
  END LOOP;

  RETURN jsonb_build_object(
    'success', true,
    'devolved_count', v_devolved_count,
    'devolved_stage_ids', v_devolved_ids,
    'events', v_events,
    'only_test_chapters', p_only_test_chapters
  );
END;
$$;
