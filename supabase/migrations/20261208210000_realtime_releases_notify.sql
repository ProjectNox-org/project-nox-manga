-- Real-time event-driven release invalidation for Normal & Adult feeds.
-- Emits compact JSON notifications on channel `nox_releases_changed` whenever a chapter is
-- published, unpublished, or deleted on a published work, or when a work with chapters
-- toggles `published`. Preserves all read optimizations without waiting for TTL expiry.

CREATE OR REPLACE FUNCTION public.notify_nox_releases_changed()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_work_id uuid;
  v_chapter_id uuid;
  v_pub_at timestamptz;
  v_should_notify boolean := false;
  v_work record;
  v_mode text := 'NORMAL';
BEGIN
  IF (TG_OP = 'INSERT') THEN
    IF NEW.published_at IS NOT NULL THEN
      v_work_id := NEW.work_id;
      v_chapter_id := NEW.id;
      v_pub_at := NEW.published_at;
      v_should_notify := true;
    END IF;
  ELSIF (TG_OP = 'UPDATE') THEN
    IF NEW.published_at IS DISTINCT FROM OLD.published_at THEN
      v_work_id := COALESCE(NEW.work_id, OLD.work_id);
      v_chapter_id := COALESCE(NEW.id, OLD.id);
      v_pub_at := NEW.published_at;
      v_should_notify := true;
    END IF;
  ELSIF (TG_OP = 'DELETE') THEN
    IF OLD.published_at IS NOT NULL THEN
      v_work_id := OLD.work_id;
      v_chapter_id := OLD.id;
      v_pub_at := OLD.published_at;
      v_should_notify := true;
    END IF;
  END IF;

  IF NOT v_should_notify OR v_work_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT w.slug, w.kind, w.published, w.has_adult_tag, w.age_rating, w.content_rating
    INTO v_work
  FROM public.works w
  WHERE w.id = v_work_id
  LIMIT 1;

  IF NOT FOUND OR COALESCE(v_work.published, false) IS NOT TRUE THEN
    RETURN NULL;
  END IF;

  IF COALESCE(v_work.has_adult_tag, false)
     OR COALESCE(v_work.age_rating, 0) >= 18
     OR UPPER(BTRIM(COALESCE(v_work.content_rating, ''))) = ANY (
       ARRAY['ADULT_18', 'ADULT', '+18', '18+', 'NSFW', 'HENTAI', 'EXPLICIT', 'R18', 'MATURE_18']
     )
  THEN
    v_mode := 'ADULT';
  END IF;

  PERFORM pg_notify(
    'nox_releases_changed',
    json_build_object(
      'op', TG_OP,
      'mode', v_mode,
      'workId', v_work_id,
      'workSlug', COALESCE(v_work.slug, ''),
      'kind', UPPER(COALESCE(v_work.kind, 'UNKNOWN')),
      'chapterId', v_chapter_id,
      'publishedAt', v_pub_at
    )::text
  );

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_nox_releases_changed_chapters ON public.chapters;
CREATE TRIGGER trg_nox_releases_changed_chapters
  AFTER INSERT OR DELETE OR UPDATE OF published_at ON public.chapters
  FOR EACH ROW
  EXECUTE FUNCTION public.notify_nox_releases_changed();

CREATE OR REPLACE FUNCTION public.notify_nox_work_publish_changed()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_mode text := 'NORMAL';
BEGIN
  IF COALESCE(NEW.has_adult_tag, false)
     OR COALESCE(NEW.age_rating, 0) >= 18
     OR UPPER(BTRIM(COALESCE(NEW.content_rating, ''))) = ANY (
       ARRAY['ADULT_18', 'ADULT', '+18', '18+', 'NSFW', 'HENTAI', 'EXPLICIT', 'R18', 'MATURE_18']
     )
  THEN
    v_mode := 'ADULT';
  END IF;

  PERFORM pg_notify(
    'nox_releases_changed',
    json_build_object(
      'op', 'WORK_PUBLISH',
      'mode', v_mode,
      'workId', NEW.id,
      'workSlug', COALESCE(NEW.slug, ''),
      'kind', UPPER(COALESCE(NEW.kind, 'UNKNOWN')),
      'chapterId', NULL,
      'publishedAt', NEW.latest_chapter_published_at
    )::text
  );

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_nox_releases_changed_works ON public.works;
CREATE TRIGGER trg_nox_releases_changed_works
  AFTER UPDATE OF published ON public.works
  FOR EACH ROW
  WHEN (OLD.published IS DISTINCT FROM NEW.published AND NEW.latest_chapter_published_at IS NOT NULL)
  EXECUTE FUNCTION public.notify_nox_work_publish_changed();

REVOKE ALL ON FUNCTION public.notify_nox_releases_changed() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.notify_nox_work_publish_changed() FROM PUBLIC;
