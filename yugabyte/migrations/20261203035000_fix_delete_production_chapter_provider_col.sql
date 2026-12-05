-- Fix: scan_production_files stores vault backend in column "provider", not "storage_backend".
-- Referencing storage_backend raised PG 42703 ("column storage_backend does not exist")
-- on every deleteProductionChapter call.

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
