BEGIN;
CREATE TABLE IF NOT EXISTS public.chapter_publication_blocks (
  canonical_key text PRIMARY KEY,
  work_id uuid,
  chapter_id uuid,
  mode text NOT NULL CHECK (mode IN ('UNPUBLISHED_FOR_REVISION','DELETED_ADMIN')),
  reason text,
  blocked_by uuid,
  blocked_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS public.admin_chapter_actions (
  id bigserial PRIMARY KEY,
  action text NOT NULL CHECK (action IN ('UNPUBLISH','DELETE')),
  chapter_id uuid,
  production_chapter_id uuid,
  work_id uuid,
  scan_id uuid,
  actor_id uuid,
  reason text,
  previous_state jsonb,
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION public.admin_chapter_key(p_chapter public.chapters)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(p_chapter.canonical_chapter_key, p_chapter.work_id::text || ':' || COALESCE(p_chapter.display_number, p_chapter.number::text, p_chapter.id::text))
$$;

CREATE OR REPLACE FUNCTION public.admin_scan_may_manage(p_actor uuid, p_chapter uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.scan_production_chapters pc
    JOIN public.scan_members sm ON sm.scan_id = pc.scan_id
    WHERE pc.target_chapter_id = p_chapter AND sm.user_id = p_actor
      AND sm.role IN ('OWNER','ADMIN')
  )
$$;

CREATE OR REPLACE FUNCTION public.admin_unpublish_chapter(p_chapter uuid, p_actor uuid, p_reason text, p_is_global boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  ch public.chapters%ROWTYPE;
  pc public.scan_production_chapters%ROWTYPE;
  st public.scan_workflow_stages%ROWTYPE;
  prev jsonb;
BEGIN
  IF p_actor IS NULL THEN RAISE EXCEPTION 'ACTOR_REQUIRED'; END IF;
  SELECT * INTO ch FROM public.chapters WHERE id = p_chapter FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'CHAPTER_NOT_FOUND'; END IF;
  IF ch.published_at IS NULL THEN RAISE EXCEPTION 'CHAPTER_NOT_PUBLISHED'; END IF;
  IF NOT COALESCE(p_is_global,false) AND NOT public.admin_scan_may_manage(p_actor, p_chapter) THEN
    RAISE EXCEPTION 'FORBIDDEN_SCAN_SCOPE';
  END IF;
  SELECT * INTO pc FROM public.scan_production_chapters WHERE target_chapter_id = p_chapter ORDER BY updated_at DESC LIMIT 1 FOR UPDATE;
  prev := jsonb_build_object('chapter', to_jsonb(ch), 'production', to_jsonb(pc));
  UPDATE public.chapters SET published_at = NULL WHERE id = p_chapter;
  IF pc.id IS NOT NULL THEN
    UPDATE public.scan_production_chapters
       SET status = 'IN_PRODUCTION', current_stage_slug = 'pre_aprovado',
           publication_version = COALESCE(publication_version,1) + 1,
           updated_at = now()
     WHERE id = pc.id;
    SELECT * INTO st FROM public.scan_workflow_stages WHERE scan_id = pc.scan_id AND slug = 'pre_aprovado' LIMIT 1;
    IF st.id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.scan_chapter_stages s
      WHERE s.production_chapter_id = pc.id AND s.stage_id = st.id AND s.status IN ('PENDING','IN_PROGRESS')
    ) THEN
      INSERT INTO public.scan_chapter_stages (scan_id, chapter_id, stage_id, status, production_chapter_id)
      VALUES (pc.scan_id, p_chapter, st.id, 'PENDING', pc.id);
    END IF;
  END IF;
  INSERT INTO public.chapter_publication_blocks (canonical_key, work_id, chapter_id, mode, reason, blocked_by)
  VALUES (public.admin_chapter_key(ch), ch.work_id, p_chapter, 'UNPUBLISHED_FOR_REVISION', COALESCE(p_reason,''), p_actor)
  ON CONFLICT (canonical_key) DO UPDATE SET mode='UNPUBLISHED_FOR_REVISION', reason=COALESCE(p_reason,''), blocked_by=p_actor, blocked_at=now();
  INSERT INTO public.admin_chapter_actions (action, chapter_id, production_chapter_id, work_id, scan_id, actor_id, reason, previous_state, result)
  VALUES ('UNPUBLISH', p_chapter, pc.id, ch.work_id, pc.scan_id, p_actor, p_reason, prev,
          jsonb_build_object('published_at', NULL, 'stage','pre_aprovado'));
  RETURN jsonb_build_object('ok', true, 'action','UNPUBLISH','chapter_id',p_chapter,'production_chapter_id',pc.id,'stage','pre_aprovado');
END $$;

CREATE OR REPLACE FUNCTION public.admin_delete_chapter(p_chapter uuid, p_actor uuid, p_reason text, p_is_global boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  ch public.chapters%ROWTYPE;
  pc public.scan_production_chapters%ROWTYPE;
  prev jsonb;
BEGIN
  IF p_actor IS NULL THEN RAISE EXCEPTION 'ACTOR_REQUIRED'; END IF;
  SELECT * INTO ch FROM public.chapters WHERE id = p_chapter FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'CHAPTER_NOT_FOUND'; END IF;
  IF NOT COALESCE(p_is_global,false) AND NOT public.admin_scan_may_manage(p_actor, p_chapter) THEN
    RAISE EXCEPTION 'FORBIDDEN_SCAN_SCOPE';
  END IF;
  SELECT * INTO pc FROM public.scan_production_chapters WHERE target_chapter_id = p_chapter ORDER BY updated_at DESC LIMIT 1 FOR UPDATE;
  prev := jsonb_build_object('chapter', to_jsonb(ch), 'production', to_jsonb(pc));
  UPDATE public.chapters SET published_at = NULL WHERE id = p_chapter;
  IF pc.id IS NOT NULL THEN
    DELETE FROM public.scan_chapter_stages WHERE production_chapter_id = pc.id;
    DELETE FROM public.scan_production_files WHERE production_chapter_id = pc.id;
    DELETE FROM public.scan_chapter_timeline WHERE production_chapter_id = pc.id;
    DELETE FROM public.scan_production_chapters WHERE id = pc.id;
  END IF;
  INSERT INTO public.chapter_publication_blocks (canonical_key, work_id, chapter_id, mode, reason, blocked_by)
  VALUES (public.admin_chapter_key(ch), ch.work_id, p_chapter, 'DELETED_ADMIN', COALESCE(p_reason,''), p_actor)
  ON CONFLICT (canonical_key) DO UPDATE SET mode='DELETED_ADMIN', reason=COALESCE(p_reason,''), blocked_by=p_actor, blocked_at=now();
  INSERT INTO public.admin_chapter_actions (action, chapter_id, production_chapter_id, work_id, scan_id, actor_id, reason, previous_state, result)
  VALUES ('DELETE', p_chapter, pc.id, ch.work_id, pc.scan_id, p_actor, p_reason, prev,
          jsonb_build_object('unpublished', true, 'production_removed', pc.id IS NOT NULL));
  RETURN jsonb_build_object('ok', true, 'action','DELETE','chapter_id',p_chapter,'production_removed', pc.id IS NOT NULL);
END $$;

CREATE OR REPLACE FUNCTION public.chapters_block_autopublish() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.published_at IS NOT NULL THEN
    IF EXISTS (
      SELECT 1 FROM public.chapter_publication_blocks b
      WHERE b.canonical_key = public.admin_chapter_key(NEW)
    ) THEN
      NEW.published_at := NULL;
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS chapters_block_autopublish_trg ON public.chapters;
CREATE TRIGGER chapters_block_autopublish_trg
BEFORE INSERT OR UPDATE ON public.chapters
FOR EACH ROW EXECUTE FUNCTION public.chapters_block_autopublish();

DO $$ BEGIN
  IF to_regrole('nox_app') IS NOT NULL THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON public.chapter_publication_blocks TO nox_app';
    EXECUTE 'GRANT SELECT, INSERT ON public.admin_chapter_actions TO nox_app';
    EXECUTE 'GRANT USAGE, SELECT ON SEQUENCE public.admin_chapter_actions_id_seq TO nox_app';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.admin_unpublish_chapter(uuid,uuid,text,boolean) TO nox_app';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.admin_delete_chapter(uuid,uuid,text,boolean) TO nox_app';
  END IF;
END $$;
COMMIT;
