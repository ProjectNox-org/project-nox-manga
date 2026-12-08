-- P0 Supremo Performance: denormalized adult tag flag on works + trigger sync + hot-path indexes.
-- Compatible with PG 18.7, idempotent, preserves importer contract (DEFAULT false NOT NULL),
-- and avoids any high-write multi-expression GIN/trigram indexes on works.

ALTER TABLE public.works
  ADD COLUMN IF NOT EXISTS has_adult_tag boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION public.is_adult_tag_row(p_slug text, p_name text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT
    LOWER(COALESCE(p_slug, '')) IN (
      'adulto', 'adulto-18', '18', 'plus-18', '18-plus', 'mais-18', 'adult',
      'hentai', 'manga-hentai', 'comics-hentai', 'pornhwa', 'nsfw', 'smut',
      'erotica', 'erotico', 'futanari', 'incesto', 'incest', 'creampie',
      'gozar-dentro-creampie', 'ahegao', 'bdsm', 'netorare', 'sex-toys',
      'violencia-sexual', 'sem-censura', 'com-censura', 'orgia', 'orgy',
      'gangbang', 'mindbreak', 'loli', 'lolicon', 'shotacon', 'shota',
      'pedofilia', 'doujinshi-18', 'conteudo-adulto', 'sexo-explicito',
      'pornografia', 'pornografico', 'porno', 'explicit', 'explicito'
    )
    OR COALESCE(p_name, '') ILIKE '%+18%'
    OR COALESCE(p_name, '') ILIKE '%18+%'
    OR COALESCE(p_name, '') ILIKE '%hentai%'
    OR COALESCE(p_name, '') ILIKE '%nsfw%'
    OR LOWER(BTRIM(COALESCE(p_name, ''))) IN (
      'adulto', 'adulto (+18)', 'adult', 'pornhwa', 'manga hentai',
      'comics hentai', 'ahegao', 'netorare', 'bdsm', 'futanari',
      'gozar dentro (creampie)', 'creampie', 'incesto', 'incest',
      'sex toys', 'violência sexual', 'violencia sexual', 'sem censura',
      'com censura', 'smut', 'erotica', 'erótico', 'erotico',
      'pornográfico', 'pornografico', 'conteúdo adulto', 'conteudo adulto',
      'sexo explícito', 'sexo explicito'
    );
$$;

REVOKE ALL ON FUNCTION public.is_adult_tag_row(text, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.recompute_work_has_adult_tag(p_work_id uuid)
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_has_adult boolean;
BEGIN
  IF p_work_id IS NULL THEN
    RETURN;
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM public.work_tags wt
      JOIN public.tags t ON t.id = wt.tag_id
     WHERE wt.work_id = p_work_id
       AND public.is_adult_tag_row(t.slug, t.name)
  )
  INTO v_has_adult;

  UPDATE public.works w
     SET has_adult_tag = COALESCE(v_has_adult, false)
   WHERE w.id = p_work_id
     AND w.has_adult_tag IS DISTINCT FROM COALESCE(v_has_adult, false);
END;
$$;

REVOKE ALL ON FUNCTION public.recompute_work_has_adult_tag(uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.trg_work_tags_sync_adult_flag()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.recompute_work_has_adult_tag(OLD.work_id);
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.work_id IS DISTINCT FROM NEW.work_id THEN
    PERFORM public.recompute_work_has_adult_tag(OLD.work_id);
  END IF;

  PERFORM public.recompute_work_has_adult_tag(NEW.work_id);
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.trg_work_tags_sync_adult_flag() FROM PUBLIC;

DROP TRIGGER IF EXISTS work_tags_sync_adult_flag ON public.work_tags;
CREATE TRIGGER work_tags_sync_adult_flag
  AFTER INSERT OR UPDATE OR DELETE ON public.work_tags
  FOR EACH ROW EXECUTE FUNCTION public.trg_work_tags_sync_adult_flag();

CREATE OR REPLACE FUNCTION public.trg_tags_sync_adult_flag()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_work_id uuid;
BEGIN
  IF public.is_adult_tag_row(OLD.slug, OLD.name) IS NOT DISTINCT FROM public.is_adult_tag_row(NEW.slug, NEW.name) THEN
    RETURN NEW;
  END IF;

  FOR v_work_id IN
    SELECT DISTINCT wt.work_id
      FROM public.work_tags wt
     WHERE wt.tag_id = NEW.id
  LOOP
    PERFORM public.recompute_work_has_adult_tag(v_work_id);
  END LOOP;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.trg_tags_sync_adult_flag() FROM PUBLIC;

DROP TRIGGER IF EXISTS tags_sync_adult_flag ON public.tags;
CREATE TRIGGER tags_sync_adult_flag
  AFTER UPDATE OF slug, name ON public.tags
  FOR EACH ROW EXECUTE FUNCTION public.trg_tags_sync_adult_flag();

-- Backfill existing works idempotently.
UPDATE public.works w
   SET has_adult_tag = true
 WHERE w.has_adult_tag = false
   AND EXISTS (
     SELECT 1
       FROM public.work_tags wt
       JOIN public.tags t ON t.id = wt.tag_id
      WHERE wt.work_id = w.id
        AND public.is_adult_tag_row(t.slug, t.name)
   );

UPDATE public.works w
   SET has_adult_tag = false
 WHERE w.has_adult_tag = true
   AND NOT EXISTS (
     SELECT 1
       FROM public.work_tags wt
       JOIN public.tags t ON t.id = wt.tag_id
      WHERE wt.work_id = w.id
        AND public.is_adult_tag_row(t.slug, t.name)
   );

-- Hot-path indexes (idempotent).
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'chapter_views'
       AND column_name = 'work_id'
  ) THEN
    CREATE INDEX IF NOT EXISTS idx_chapter_views_viewed_at_work
      ON public.chapter_views (viewed_at DESC, work_id);
  END IF;

  IF to_regclass('public.comments') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_comments_chapter_created
      ON public.comments (chapter_id, created_at DESC)
      WHERE chapter_id IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_comments_work_root_created
      ON public.comments (work_id, created_at DESC)
      WHERE chapter_id IS NULL;
  END IF;

  IF to_regclass('public.members') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_members_season_rank
      ON public.members (COALESCE(season_xp, 0) DESC, created_at ASC, id ASC)
      WHERE is_test = false;
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_works_normal_latest_chapter
  ON public.works (latest_chapter_published_at DESC, id DESC)
  WHERE published = true
    AND latest_chapter_published_at IS NOT NULL
    AND has_adult_tag = false
    AND UPPER(BTRIM(COALESCE(content_rating, ''))) = 'GENERAL'
    AND age_rating IS NOT NULL
    AND age_rating < 18;

CREATE INDEX IF NOT EXISTS idx_works_normal_first_published
  ON public.works (first_published_at DESC, id DESC)
  WHERE published = true
    AND has_adult_tag = false
    AND UPPER(BTRIM(COALESCE(content_rating, ''))) = 'GENERAL'
    AND age_rating IS NOT NULL
    AND age_rating < 18;

CREATE INDEX IF NOT EXISTS idx_works_normal_views_total
  ON public.works (views_total DESC, id ASC)
  WHERE published = true
    AND has_adult_tag = false
    AND UPPER(BTRIM(COALESCE(content_rating, ''))) = 'GENERAL'
    AND age_rating IS NOT NULL
    AND age_rating < 18;

CREATE INDEX IF NOT EXISTS idx_works_normal_updated_at
  ON public.works (updated_at DESC, id ASC)
  WHERE published = true
    AND has_adult_tag = false
    AND UPPER(BTRIM(COALESCE(content_rating, ''))) = 'GENERAL'
    AND age_rating IS NOT NULL
    AND age_rating < 18;

CREATE INDEX IF NOT EXISTS idx_works_adult_latest_chapter
  ON public.works (latest_chapter_published_at DESC, id DESC)
  WHERE published = true
    AND latest_chapter_published_at IS NOT NULL
    AND (
      has_adult_tag = true
      OR COALESCE(age_rating, 0) >= 18
      OR UPPER(BTRIM(COALESCE(content_rating, ''))) IN (
        'ADULT_18', 'ADULT', '+18', '18+', 'NSFW', 'HENTAI', 'EXPLICIT', 'R18', 'MATURE_18'
      )
    );

CREATE INDEX IF NOT EXISTS idx_works_adult_first_published
  ON public.works (first_published_at DESC, id DESC)
  WHERE published = true
    AND (
      has_adult_tag = true
      OR COALESCE(age_rating, 0) >= 18
      OR UPPER(BTRIM(COALESCE(content_rating, ''))) IN (
        'ADULT_18', 'ADULT', '+18', '18+', 'NSFW', 'HENTAI', 'EXPLICIT', 'R18', 'MATURE_18'
      )
    );

CREATE INDEX IF NOT EXISTS idx_chapters_work_published_desc
  ON public.chapters (work_id, published_at DESC, id DESC)
  WHERE published_at IS NOT NULL;
