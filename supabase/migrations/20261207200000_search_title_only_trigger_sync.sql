-- Wave 2A: Title-only + alias search_text trigger synchronization and online backfill.
-- Ensures works.search_text always stores ONLY title + registered aliases (plus
-- accent-folded and punctuation-normalized forms) so newly inserted/updated works
-- behave identically to backfilled rows without touching author/artist/synopsis/tags.
-- Preserves existing GIN trigram indexes (no new high-write multi-expression GIN indexes).
-- Reversible: see rollback instructions at the bottom of this file.

CREATE OR REPLACE FUNCTION public.index_work_search()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_raw text;
  v_folded text;
  v_norm text;
  v_out text;
BEGIN
  v_raw := btrim(regexp_replace(
    concat_ws(
      ' ',
      NULLIF(btrim(COALESCE(NEW.title, '')), ''),
      NULLIF(btrim(array_to_string(COALESCE(NEW.aliases, ARRAY[]::text[]), ' ')), '')
    ),
    '\s+',
    ' ',
    'g'
  ));

  v_folded := translate(
    lower(v_raw),
    'áàâãäåéèêëíìîïóòôõöøúùûüýÿçñ',
    'aaaaaaeeeeiiiioooooouuuuyycn'
  );

  v_norm := btrim(regexp_replace(
    regexp_replace(
      v_folded,
      '[[:punct:]“”‘’«»—–…¡¿·•・。、「」『』【】！？]+',
      ' ',
      'g'
    ),
    '\s+',
    ' ',
    'g'
  ));

  v_out := v_raw;
  IF v_folded <> '' AND v_folded IS DISTINCT FROM lower(v_raw) THEN
    v_out := v_out || ' ' || v_folded;
  END IF;
  IF v_norm <> '' AND v_norm IS DISTINCT FROM v_folded AND v_norm IS DISTINCT FROM lower(v_raw) THEN
    v_out := v_out || ' ' || v_norm;
  END IF;

  NEW.search_text := btrim(COALESCE(v_out, ''));
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.index_work_search() FROM PUBLIC;

DROP TRIGGER IF EXISTS works_search_text ON public.works;
CREATE TRIGGER works_search_text
  BEFORE INSERT OR UPDATE OF title, aliases ON public.works
  FOR EACH ROW EXECUTE FUNCTION public.index_work_search();

-- Online batched backfill for stale search_text rows without modifying updated_at.
DO $$
DECLARE
  v_updated int;
BEGIN
  LOOP
    WITH stale AS (
      SELECT w.id, nv.next_search_text
      FROM public.works w
      CROSS JOIN LATERAL (
        SELECT btrim(regexp_replace(
          concat_ws(
            ' ',
            NULLIF(btrim(COALESCE(w.title, '')), ''),
            NULLIF(btrim(array_to_string(COALESCE(w.aliases, ARRAY[]::text[]), ' ')), '')
          ),
          '\s+',
          ' ',
          'g'
        )) AS v_raw
      ) r
      CROSS JOIN LATERAL (
        SELECT translate(
          lower(r.v_raw),
          'áàâãäåéèêëíìîïóòôõöøúùûüýÿçñ',
          'aaaaaaeeeeiiiioooooouuuuyycn'
        ) AS v_folded
      ) f
      CROSS JOIN LATERAL (
        SELECT btrim(regexp_replace(
          regexp_replace(
            f.v_folded,
            '[[:punct:]“”‘’«»—–…¡¿·•・。、「」『』【】！？]+',
            ' ',
            'g'
          ),
          '\s+',
          ' ',
          'g'
        )) AS v_norm
      ) p
      CROSS JOIN LATERAL (
        SELECT btrim(
          r.v_raw
          || CASE WHEN f.v_folded <> '' AND f.v_folded IS DISTINCT FROM lower(r.v_raw) THEN ' ' || f.v_folded ELSE '' END
          || CASE WHEN p.v_norm <> '' AND p.v_norm IS DISTINCT FROM f.v_folded AND p.v_norm IS DISTINCT FROM lower(r.v_raw) THEN ' ' || p.v_norm ELSE '' END
        ) AS next_search_text
      ) nv
      WHERE w.search_text IS DISTINCT FROM nv.next_search_text
      LIMIT 500
      FOR UPDATE OF w SKIP LOCKED
    )
    UPDATE public.works w
       SET search_text = s.next_search_text
      FROM stale s
     WHERE w.id = s.id;
    GET DIAGNOSTICS v_updated = ROW_COUNT;
    EXIT WHEN v_updated = 0;
  END LOOP;
END $$;

-- Rollback (down) SQL:
-- CREATE OR REPLACE FUNCTION public.index_work_search()
-- RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
-- BEGIN
--   NEW.search_text := COALESCE(NEW.title, '') || ' ' ||
--     array_to_string(COALESCE(NEW.aliases, ARRAY[]::text[]), ' ');
--   RETURN NEW;
-- END;
-- $$;
-- REVOKE ALL ON FUNCTION public.index_work_search() FROM PUBLIC;
