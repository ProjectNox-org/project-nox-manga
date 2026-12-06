-- M19 / Ponto 01: Persistent summary cache for "Capítulos faltando" (avoids >8s per-request scan over 430k chapters / 1.77M source rows).
-- Idempotent migration for PG18.

BEGIN;

CREATE TABLE IF NOT EXISTS public.importer_gaps_summary (
  work_id uuid PRIMARY KEY REFERENCES public.works(id) ON DELETE CASCADE,
  title text NOT NULL,
  slug text NOT NULL,
  gaps integer NOT NULL DEFAULT 0,
  reconciling integer NOT NULL DEFAULT 0,
  blocked integer NOT NULL DEFAULT 0,
  specials integer NOT NULL DEFAULT 0,
  first_missing text[] NOT NULL DEFAULT '{}'::text[]
);

CREATE TABLE IF NOT EXISTS public.importer_gaps_summary_meta (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  computed_at timestamptz NOT NULL DEFAULT now(),
  duration_ms integer NOT NULL DEFAULT 0,
  analyzed_works integer NOT NULL DEFAULT 0,
  works_with_gaps integer NOT NULL DEFAULT 0
);

ALTER TABLE public.importer_gaps_summary ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.importer_gaps_summary_meta ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.importer_gaps_summary, public.importer_gaps_summary_meta FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.refresh_importer_gaps_summary()
RETURNS timestamptz
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_started_at timestamptz := clock_timestamp();
  v_computed_at timestamptz;
  v_analyzed int := 0;
  v_with_gaps int := 0;
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtext('importer_gaps_summary')) THEN
    SELECT computed_at INTO v_computed_at FROM public.importer_gaps_summary_meta WHERE id = 1;
    RETURN COALESCE(v_computed_at, now());
  END IF;

  SET LOCAL statement_timeout = '45s';

  CREATE TEMP TABLE _tmp_gaps_summary ON COMMIT DROP AS
  WITH empty_pub AS MATERIALIZED (
    SELECT c.id
    FROM public.chapters c
    WHERE c.published_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.pages p WHERE p.chapter_id = c.id)
  ),
  readable AS MATERIALIZED (
    SELECT c.work_id,
           (split_part(c.chapter_order_key, '|', 1) || '|' || split_part(c.chapter_order_key, '|', 2) || '|' || split_part(c.chapter_order_key, '|', 3)) AS pos
    FROM public.chapters c
    WHERE c.published_at IS NOT NULL
      AND c.id NOT IN (SELECT id FROM empty_pub)
  ),
  last_pos AS MATERIALIZED (
    SELECT work_id, max(pos) AS max_pos
    FROM readable
    GROUP BY work_id
  ),
  missing AS MATERIALIZED (
    SELECT s.work_id,
           (split_part(s.order_key, '|', 1) || '|' || split_part(s.order_key, '|', 2) || '|' || split_part(s.order_key, '|', 3)) AS pos,
           min(s.canonical_chapter_key) AS chapter_key,
           bool_or(split_part(s.canonical_chapter_key, '|', 3) = 'special') AS special
    FROM public.importer_lite_chapter_sources s
    JOIN last_pos lp ON lp.work_id = s.work_id
    WHERE s.confirmed AND s.has_chapter
      AND s.order_key < lp.max_pos
      AND (split_part(s.order_key, '|', 1) || '|' || split_part(s.order_key, '|', 2) || '|' || split_part(s.order_key, '|', 3)) < lp.max_pos
      AND NOT EXISTS (
        SELECT 1 FROM readable r
        WHERE r.work_id = s.work_id
          AND r.pos = (split_part(s.order_key, '|', 1) || '|' || split_part(s.order_key, '|', 2) || '|' || split_part(s.order_key, '|', 3))
      )
    GROUP BY 1, 2
  ),
  open_tasks AS MATERIALIZED (
    SELECT DISTINCT ON (t.work_id, t.chapter_key)
           t.work_id, t.chapter_key, t.state
    FROM public.importer_lite_tasks t
    WHERE t.task_type = 'IMPORT_CHAPTER'
      AND t.state IN ('READY', 'RUNNING', 'RETRY_WAIT', 'BLOCKED')
      AND t.work_id IN (SELECT DISTINCT work_id FROM missing)
    ORDER BY t.work_id, t.chapter_key, t.updated_at DESC
  ),
  per_work AS (
    SELECT m.work_id,
           (count(*) FILTER (WHERE NOT m.special))::int AS gaps,
           (count(*) FILTER (WHERE NOT m.special AND ot.state IN ('READY', 'RUNNING', 'RETRY_WAIT')))::int AS reconciling,
           (count(*) FILTER (WHERE NOT m.special AND ot.state = 'BLOCKED'))::int AS blocked,
           (count(*) FILTER (WHERE m.special))::int AS specials,
           coalesce((array_agg(split_part(m.chapter_key, '|', 4) ORDER BY m.pos) FILTER (WHERE NOT m.special))[1:6], '{}'::text[]) AS first_missing
    FROM missing m
    LEFT JOIN open_tasks ot ON ot.work_id = m.work_id AND ot.chapter_key = m.chapter_key
    GROUP BY m.work_id
  ),
  analyzed AS (
    SELECT DISTINCT s.work_id
    FROM public.importer_lite_chapter_sources s
    JOIN last_pos lp ON lp.work_id = s.work_id
    WHERE s.confirmed AND s.has_chapter
  )
  SELECT a.work_id,
         w.title,
         w.slug,
         coalesce(p.gaps, 0) AS gaps,
         coalesce(p.reconciling, 0) AS reconciling,
         coalesce(p.blocked, 0) AS blocked,
         coalesce(p.specials, 0) AS specials,
         coalesce(p.first_missing, '{}'::text[]) AS first_missing
  FROM analyzed a
  JOIN public.works w ON w.id = a.work_id
  LEFT JOIN per_work p ON p.work_id = a.work_id;

  DELETE FROM public.importer_gaps_summary;
  INSERT INTO public.importer_gaps_summary (work_id, title, slug, gaps, reconciling, blocked, specials, first_missing)
  SELECT work_id, title, slug, gaps, reconciling, blocked, specials, first_missing
  FROM _tmp_gaps_summary;

  SELECT count(*)::int, count(*) FILTER (WHERE gaps > 0)::int
  INTO v_analyzed, v_with_gaps
  FROM _tmp_gaps_summary;

  v_computed_at := clock_timestamp();
  INSERT INTO public.importer_gaps_summary_meta (id, computed_at, duration_ms, analyzed_works, works_with_gaps)
  VALUES (
    1,
    v_computed_at,
    GREATEST(0, (EXTRACT(EPOCH FROM (v_computed_at - v_started_at)) * 1000)::int),
    v_analyzed,
    v_with_gaps
  )
  ON CONFLICT (id) DO UPDATE
    SET computed_at = EXCLUDED.computed_at,
        duration_ms = EXCLUDED.duration_ms,
        analyzed_works = EXCLUDED.analyzed_works,
        works_with_gaps = EXCLUDED.works_with_gaps;

  RETURN v_computed_at;
END;
$$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.importer_gaps_summary, public.importer_gaps_summary_meta FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.importer_gaps_summary, public.importer_gaps_summary_meta FROM authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_app') THEN
    EXECUTE 'GRANT SELECT ON public.importer_gaps_summary, public.importer_gaps_summary_meta TO nox_app';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.refresh_importer_gaps_summary() TO nox_app';
    EXECUTE 'DROP POLICY IF EXISTS nox_app_select ON public.importer_gaps_summary';
    EXECUTE 'CREATE POLICY nox_app_select ON public.importer_gaps_summary FOR SELECT TO nox_app USING (true)';
    EXECUTE 'DROP POLICY IF EXISTS nox_app_select ON public.importer_gaps_summary_meta';
    EXECUTE 'CREATE POLICY nox_app_select ON public.importer_gaps_summary_meta FOR SELECT TO nox_app USING (true)';
  END IF;
END
$$;

COMMIT;
