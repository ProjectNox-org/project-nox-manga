-- P0 Scan Publicado Audit: Harden catalog/pipeline permissions, MANAGER parity,
-- chapter_scans management scope, and honest idempotency/error reporting without destructive deletion.

CREATE OR REPLACE FUNCTION public.admin_scan_may_manage(p_actor uuid, p_chapter uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $function$
  SELECT (
    EXISTS (
      SELECT 1 FROM public.scan_production_chapters pc
      JOIN public.scan_members sm ON sm.scan_id = pc.scan_id
      WHERE pc.target_chapter_id = p_chapter
        AND sm.user_id = p_actor
        AND COALESCE(sm.hidden_by_admin, false) = false
        AND sm.role IN ('OWNER', 'ADMIN', 'MANAGER')
    )
    OR EXISTS (
      SELECT 1 FROM public.chapter_scans cs
      JOIN public.scan_members sm ON sm.scan_id = cs.scan_id
      WHERE cs.chapter_id = p_chapter
        AND sm.user_id = p_actor
        AND COALESCE(sm.hidden_by_admin, false) = false
        AND sm.role IN ('OWNER', 'ADMIN', 'MANAGER')
    )
  );
$function$;

CREATE OR REPLACE FUNCTION public.admin_unpublish_chapter(
  p_chapter uuid,
  p_actor uuid,
  p_reason text,
  p_is_global boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  ch public.chapters%ROWTYPE;
  pc public.scan_production_chapters%ROWTYPE;
  st public.scan_workflow_stages%ROWTYPE;
  v_scan_id uuid;
  prev jsonb;
BEGIN
  IF p_actor IS NULL THEN RAISE EXCEPTION 'ACTOR_REQUIRED'; END IF;
  SELECT * INTO ch FROM public.chapters WHERE id = p_chapter FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'CHAPTER_NOT_FOUND'; END IF;
  IF ch.published_at IS NULL THEN RAISE EXCEPTION 'CHAPTER_NOT_PUBLISHED'; END IF;
  IF NOT COALESCE(p_is_global, false) AND NOT public.admin_scan_may_manage(p_actor, p_chapter) THEN
    RAISE EXCEPTION 'FORBIDDEN_SCAN_SCOPE';
  END IF;

  SELECT * INTO pc
    FROM public.scan_production_chapters
   WHERE target_chapter_id = p_chapter
   ORDER BY updated_at DESC
   LIMIT 1
   FOR UPDATE;

  v_scan_id := pc.scan_id;
  IF v_scan_id IS NULL THEN
    SELECT cs.scan_id INTO v_scan_id FROM public.chapter_scans cs WHERE cs.chapter_id = p_chapter LIMIT 1;
  END IF;

  prev := jsonb_build_object('chapter', to_jsonb(ch), 'production', to_jsonb(pc));
  UPDATE public.chapters SET published_at = NULL WHERE id = p_chapter;

  IF pc.id IS NOT NULL THEN
    UPDATE public.scan_production_chapters
       SET status = 'IN_PRODUCTION',
           current_stage_slug = 'pre_aprovado',
           publication_version = COALESCE(publication_version, 1) + 1,
           updated_at = now()
     WHERE id = pc.id;

    SELECT * INTO st
      FROM public.scan_workflow_stages
     WHERE scan_id = pc.scan_id AND slug = 'pre_aprovado'
     LIMIT 1;

    IF st.id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.scan_chapter_stages s
       WHERE s.production_chapter_id = pc.id
         AND s.stage_id = st.id
         AND s.status IN ('PENDING', 'IN_PROGRESS')
    ) THEN
      INSERT INTO public.scan_chapter_stages (scan_id, chapter_id, stage_id, status, production_chapter_id)
      VALUES (pc.scan_id, p_chapter, st.id, 'PENDING', pc.id);
    END IF;
  END IF;

  INSERT INTO public.chapter_publication_blocks (canonical_key, work_id, chapter_id, mode, reason, blocked_by)
  VALUES (public.admin_chapter_key(ch), ch.work_id, p_chapter, 'UNPUBLISHED_FOR_REVISION', COALESCE(p_reason, ''), p_actor)
  ON CONFLICT (canonical_key) DO UPDATE
    SET mode = 'UNPUBLISHED_FOR_REVISION',
        reason = COALESCE(p_reason, ''),
        blocked_by = p_actor,
        blocked_at = now();

  INSERT INTO public.admin_chapter_actions (action, chapter_id, production_chapter_id, work_id, scan_id, actor_id, reason, previous_state, result)
  VALUES (
    'UNPUBLISH',
    p_chapter,
    pc.id,
    ch.work_id,
    v_scan_id,
    p_actor,
    p_reason,
    prev,
    jsonb_build_object('published_at', NULL, 'stage', 'pre_aprovado', 'production_updated', pc.id IS NOT NULL)
  );

  RETURN jsonb_build_object(
    'ok', true,
    'action', 'UNPUBLISH',
    'chapter_id', p_chapter,
    'production_chapter_id', pc.id,
    'stage', CASE WHEN pc.id IS NOT NULL THEN 'pre_aprovado' ELSE NULL END
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_delete_chapter(
  p_chapter uuid,
  p_actor uuid,
  p_reason text,
  p_is_global boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  ch public.chapters%ROWTYPE;
  pc public.scan_production_chapters%ROWTYPE;
  v_scan_id uuid;
  prev jsonb;
BEGIN
  IF p_actor IS NULL THEN RAISE EXCEPTION 'ACTOR_REQUIRED'; END IF;
  SELECT * INTO ch FROM public.chapters WHERE id = p_chapter FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'CHAPTER_NOT_FOUND'; END IF;
  IF NOT COALESCE(p_is_global, false) AND NOT public.admin_scan_may_manage(p_actor, p_chapter) THEN
    RAISE EXCEPTION 'FORBIDDEN_SCAN_SCOPE';
  END IF;

  SELECT * INTO pc
    FROM public.scan_production_chapters
   WHERE target_chapter_id = p_chapter
   ORDER BY updated_at DESC
   LIMIT 1
   FOR UPDATE;

  IF ch.published_at IS NULL AND pc.id IS NULL AND EXISTS (
    SELECT 1 FROM public.chapter_publication_blocks b
     WHERE b.chapter_id = p_chapter AND b.mode = 'DELETED_ADMIN'
  ) THEN
    RAISE EXCEPTION 'CHAPTER_ALREADY_DELETED';
  END IF;

  v_scan_id := pc.scan_id;
  IF v_scan_id IS NULL THEN
    SELECT cs.scan_id INTO v_scan_id FROM public.chapter_scans cs WHERE cs.chapter_id = p_chapter LIMIT 1;
  END IF;

  prev := jsonb_build_object('chapter', to_jsonb(ch), 'production', to_jsonb(pc));
  UPDATE public.chapters SET published_at = NULL WHERE id = p_chapter;

  IF pc.id IS NOT NULL THEN
    DELETE FROM public.scan_chapter_stages WHERE production_chapter_id = pc.id;
    DELETE FROM public.scan_production_files WHERE production_chapter_id = pc.id;
    DELETE FROM public.scan_chapter_timeline WHERE production_chapter_id = pc.id;
    DELETE FROM public.scan_production_chapters WHERE id = pc.id;
  END IF;

  INSERT INTO public.chapter_publication_blocks (canonical_key, work_id, chapter_id, mode, reason, blocked_by)
  VALUES (public.admin_chapter_key(ch), ch.work_id, p_chapter, 'DELETED_ADMIN', COALESCE(p_reason, ''), p_actor)
  ON CONFLICT (canonical_key) DO UPDATE
    SET mode = 'DELETED_ADMIN',
        reason = COALESCE(p_reason, ''),
        blocked_by = p_actor,
        blocked_at = now();

  INSERT INTO public.admin_chapter_actions (action, chapter_id, production_chapter_id, work_id, scan_id, actor_id, reason, previous_state, result)
  VALUES (
    'DELETE',
    p_chapter,
    pc.id,
    ch.work_id,
    v_scan_id,
    p_actor,
    p_reason,
    prev,
    jsonb_build_object('unpublished', true, 'production_removed', pc.id IS NOT NULL)
  );

  RETURN jsonb_build_object(
    'ok', true,
    'action', 'DELETE',
    'chapter_id', p_chapter,
    'production_removed', pc.id IS NOT NULL
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.unpublish_scan_production_chapter_ysql(
  p_production_chapter_id uuid,
  p_actor_id uuid,
  p_is_global_admin boolean DEFAULT false,
  p_reason text DEFAULT NULL::text
)
RETURNS jsonb
LANGUAGE plpgsql
AS $function$
DECLARE
  c public.scan_production_chapters;
  r text;
BEGIN
  SELECT * INTO c FROM public.scan_production_chapters WHERE id = p_production_chapter_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'PRODUCTION_CHAPTER_NOT_FOUND'; END IF;

  SELECT role INTO r
    FROM public.scan_members
   WHERE scan_id = c.scan_id
     AND user_id = p_actor_id
     AND COALESCE(hidden_by_admin, false) = false;

  IF NOT COALESCE(p_is_global_admin, false) AND COALESCE(r, '') NOT IN ('OWNER', 'ADMIN', 'MANAGER') THEN
    RAISE EXCEPTION 'UNPUBLISH_FORBIDDEN';
  END IF;

  UPDATE public.scan_production_chapters
     SET status = 'UNPUBLISHED', updated_at = now()
   WHERE id = c.id;

  IF c.target_chapter_id IS NOT NULL THEN
    UPDATE public.chapters SET published_at = NULL WHERE id = c.target_chapter_id;
  END IF;

  INSERT INTO public.scan_chapter_timeline (scan_id, production_chapter_id, event_type, user_id, details)
  VALUES (c.scan_id, c.id, 'UNPUBLISHED', p_actor_id, jsonb_build_object('reason', p_reason));

  RETURN jsonb_build_object('success', true, 'status', 'UNPUBLISHED');
END;
$function$;

CREATE OR REPLACE FUNCTION public.delete_scan_production_chapter_ysql(
  p_production_chapter_id uuid,
  p_confirmation text,
  p_reason text,
  p_actor_id uuid,
  p_is_global_admin boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
AS $function$
DECLARE
  c public.scan_production_chapters;
  r text;
  expected text;
  v_was_published boolean;
  v_vault_keys jsonb := '[]'::jsonb;
BEGIN
  SELECT * INTO c FROM public.scan_production_chapters WHERE id = p_production_chapter_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'PRODUCTION_CHAPTER_NOT_FOUND'; END IF;

  SELECT role INTO r
    FROM public.scan_members
   WHERE scan_id = c.scan_id
     AND user_id = p_actor_id
     AND COALESCE(hidden_by_admin, false) = false;

  IF NOT COALESCE(p_is_global_admin, false) AND COALESCE(r, '') NOT IN ('OWNER', 'ADMIN', 'MANAGER') THEN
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
    AND provider = 'PRIVATE_VAULT'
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
$function$;

DO $$ BEGIN
  IF to_regrole('nox_app') IS NOT NULL THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.admin_scan_may_manage(uuid,uuid) TO nox_app';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.admin_unpublish_chapter(uuid,uuid,text,boolean) TO nox_app';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.admin_delete_chapter(uuid,uuid,text,boolean) TO nox_app';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.unpublish_scan_production_chapter_ysql(uuid,uuid,boolean,text) TO nox_app';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.delete_scan_production_chapter_ysql(uuid,text,text,uuid,boolean) TO nox_app';
  END IF;
END $$;
