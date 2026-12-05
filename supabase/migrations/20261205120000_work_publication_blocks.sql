-- Work-level takedown (DMCA/admin): a blocked work can never be (re)published by the
-- Importer publication barrier, nor by re-import after a physical delete (keyed by slug).
-- Takedown: INSERT INTO public.work_publication_blocks (slug, work_id, reason) ...; UPDATE works SET published=false.
BEGIN;
CREATE TABLE IF NOT EXISTS public.work_publication_blocks (
  slug text PRIMARY KEY,
  work_id uuid,
  reason text NOT NULL,
  blocked_by uuid,
  blocked_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.work_publication_blocks ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS work_publication_blocks_work_id_idx ON public.work_publication_blocks (work_id);

CREATE OR REPLACE FUNCTION public.works_block_publish() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.published IS TRUE AND EXISTS (
    SELECT 1 FROM public.work_publication_blocks b
    WHERE b.slug = NEW.slug OR b.work_id = NEW.id
  ) THEN
    NEW.published := false;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS works_block_publish_trg ON public.works;
CREATE TRIGGER works_block_publish_trg
BEFORE INSERT OR UPDATE OF published, slug ON public.works
FOR EACH ROW EXECUTE FUNCTION public.works_block_publish();

DO $$ BEGIN
  IF to_regrole('nox_app') IS NOT NULL THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON public.work_publication_blocks TO nox_app';
    EXECUTE 'DROP POLICY IF EXISTS nox_app_all ON public.work_publication_blocks';
    EXECUTE 'CREATE POLICY nox_app_all ON public.work_publication_blocks FOR ALL TO nox_app USING (true) WITH CHECK (true)';
  END IF;
END $$;
COMMIT;
