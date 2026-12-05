-- B-034: a work takedown (work_publication_blocks) must also stop serving its media.
-- nox-api /midia/:id serves only access_class = 'PUBLIC'; this flips the work's own media
-- (chapter pages, media.chapter_id, cover) to 'TAKEDOWN' and back when the block is removed.
-- Media still referenced by another non-blocked work (shared pages/covers) stays PUBLIC.
-- The edge caches /media/ for 1 year: the takedown procedure must also purge the zone cache.
BEGIN;
CREATE OR REPLACE FUNCTION public.work_takedown_media(p_work uuid, p_block boolean) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE n integer;
BEGIN
  IF p_work IS NULL THEN RETURN 0; END IF;
  CREATE TEMP TABLE IF NOT EXISTS _takedown_media (id uuid PRIMARY KEY) ON COMMIT DROP;
  TRUNCATE _takedown_media;
  INSERT INTO _takedown_media
    SELECT p.media_id FROM public.pages p JOIN public.chapters c ON c.id = p.chapter_id
     WHERE c.work_id = p_work AND p.media_id IS NOT NULL
    UNION SELECT m.id FROM public.media m JOIN public.chapters c ON c.id = m.chapter_id WHERE c.work_id = p_work
    UNION SELECT w.cover_id FROM public.works w WHERE w.id = p_work AND w.cover_id IS NOT NULL;
  IF p_block THEN
    -- Keep media another visible work still needs. One hash join over pages (no index on
    -- pages.media_id): a few seconds per takedown, which is a rare admin action.
    ANALYZE _takedown_media;
    DELETE FROM _takedown_media t USING (
      SELECT p.media_id AS id FROM public.pages p
        JOIN _takedown_media x ON x.id = p.media_id
        JOIN public.chapters c ON c.id = p.chapter_id
       WHERE c.work_id <> p_work
         AND NOT EXISTS (SELECT 1 FROM public.work_publication_blocks b WHERE b.work_id = c.work_id)
      UNION
      SELECT w.cover_id FROM public.works w
        JOIN _takedown_media x ON x.id = w.cover_id
       WHERE w.id <> p_work
         AND NOT EXISTS (SELECT 1 FROM public.work_publication_blocks b WHERE b.work_id = w.id)
    ) s WHERE t.id = s.id;
    UPDATE public.media m SET access_class = 'TAKEDOWN'
      FROM _takedown_media t WHERE m.id = t.id AND m.access_class = 'PUBLIC';
  ELSE
    -- Keep media another still-blocked work references.
    DELETE FROM _takedown_media t USING (
      SELECT p.media_id AS id FROM public.pages p
        JOIN _takedown_media x ON x.id = p.media_id
        JOIN public.chapters c ON c.id = p.chapter_id
       WHERE c.work_id <> p_work
         AND EXISTS (SELECT 1 FROM public.work_publication_blocks b WHERE b.work_id = c.work_id)
      UNION
      SELECT w.cover_id FROM public.works w
        JOIN _takedown_media x ON x.id = w.cover_id
       WHERE w.id <> p_work
         AND EXISTS (SELECT 1 FROM public.work_publication_blocks b WHERE b.work_id = w.id)
    ) s WHERE t.id = s.id;
    UPDATE public.media m SET access_class = 'PUBLIC'
      FROM _takedown_media t WHERE m.id = t.id AND m.access_class = 'TAKEDOWN';
  END IF;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION public.work_takedown_media(uuid, boolean) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.work_publication_blocks_media() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP IN ('DELETE', 'UPDATE') THEN
    PERFORM public.work_takedown_media(COALESCE(OLD.work_id, (SELECT id FROM public.works WHERE slug = OLD.slug)), false);
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    PERFORM public.work_takedown_media(COALESCE(NEW.work_id, (SELECT id FROM public.works WHERE slug = NEW.slug)), true);
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS work_publication_blocks_media_trg ON public.work_publication_blocks;
CREATE TRIGGER work_publication_blocks_media_trg
AFTER INSERT OR UPDATE OF work_id, slug OR DELETE ON public.work_publication_blocks
FOR EACH ROW EXECUTE FUNCTION public.work_publication_blocks_media();
COMMIT;
