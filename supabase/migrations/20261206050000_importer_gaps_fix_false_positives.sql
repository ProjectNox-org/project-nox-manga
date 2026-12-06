-- Onda 5B: elimina falsos positivos globais em public.refresh_importer_gaps_summary()
-- 1) last_pos filtra WHERE pos LIKE 'n|%' para que capítulos z|... (Especiais/Extras/legados) nunca puxem max_pos;
-- 2) utiliza tabelas temporárias indexadas (~6-7s em produção) para excluir capítulos já publicados com páginas
--    por pos, canonical_chapter_key, vínculo importer_lite_chapters ou número exato (c.number);
-- 3) agrega array_agg(DISTINCT s.canonical_chapter_key) para casar tarefas de todas as fontes do capítulo.

CREATE OR REPLACE FUNCTION public.refresh_importer_gaps_summary()
RETURNS timestamptz
LANGUAGE plpgsql
SECURITY DEFINER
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

  DROP TABLE IF EXISTS _tmp_gaps_readable, _tmp_gaps_last_pos, _tmp_gaps_missing, _tmp_gaps_summary;

  CREATE TEMP TABLE _tmp_gaps_readable ON COMMIT DROP AS
  SELECT c.id,
         c.work_id,
         c.canonical_chapter_key,
         c.chapter_kind,
         c.number,
         (split_part(c.chapter_order_key, '|', 1) || '|' || split_part(c.chapter_order_key, '|', 2) || '|' || split_part(c.chapter_order_key, '|', 3)) AS pos
  FROM public.chapters c
  WHERE c.published_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM public.pages p WHERE p.chapter_id = c.id);

  CREATE INDEX ON _tmp_gaps_readable (work_id, pos);
  CREATE INDEX ON _tmp_gaps_readable (work_id, canonical_chapter_key);
  CREATE INDEX ON _tmp_gaps_readable (work_id, number) WHERE chapter_kind = 'chapter' AND number IS NOT NULL;

  CREATE TEMP TABLE _tmp_gaps_last_pos ON COMMIT DROP AS
  SELECT work_id, max(pos) AS max_pos
  FROM _tmp_gaps_readable
  WHERE pos LIKE 'n|%'
  GROUP BY work_id;

  CREATE INDEX ON _tmp_gaps_last_pos (work_id);

  CREATE TEMP TABLE _tmp_gaps_missing ON COMMIT DROP AS
  SELECT s.work_id,
         (split_part(s.order_key, '|', 1) || '|' || split_part(s.order_key, '|', 2) || '|' || split_part(s.order_key, '|', 3)) AS pos,
         array_agg(DISTINCT s.canonical_chapter_key) AS chapter_keys,
         min(s.canonical_chapter_key) AS primary_key,
         bool_or(split_part(s.canonical_chapter_key, '|', 3) = 'special') AS special
  FROM public.importer_lite_chapter_sources s
  JOIN _tmp_gaps_last_pos lp ON lp.work_id = s.work_id
  WHERE s.confirmed AND s.has_chapter
    AND s.order_key < lp.max_pos
    AND (split_part(s.order_key, '|', 1) || '|' || split_part(s.order_key, '|', 2) || '|' || split_part(s.order_key, '|', 3)) < lp.max_pos
    AND NOT EXISTS (
      SELECT 1 FROM _tmp_gaps_readable r
      WHERE r.work_id = s.work_id
        AND r.pos = (split_part(s.order_key, '|', 1) || '|' || split_part(s.order_key, '|', 2) || '|' || split_part(s.order_key, '|', 3))
    )
  GROUP BY 1, 2;

  -- Exclui capítulos já publicados com páginas cuja chave canônica coincide
  DELETE FROM _tmp_gaps_missing rm
  WHERE EXISTS (
    SELECT 1 FROM _tmp_gaps_readable r
    WHERE r.work_id = rm.work_id AND r.canonical_chapter_key = ANY(rm.chapter_keys)
  );

  -- Exclui capítulos ligados pelo mapeamento V3 importer_lite_chapters a capítulo legível
  DELETE FROM _tmp_gaps_missing rm
  WHERE EXISTS (
    SELECT 1 FROM public.importer_lite_chapters lc
    JOIN _tmp_gaps_readable r ON r.id = lc.chapter_id
    WHERE lc.work_id = rm.work_id AND lc.canonical_chapter_key = ANY(rm.chapter_keys)
  );

  -- Exclui capítulos numéricos já publicados com número exato (ex.: display_number legado 'Cap. 12')
  DELETE FROM _tmp_gaps_missing rm
  WHERE rm.pos ~ '^n\|[0-9]+\|[0-9]+$'
    AND EXISTS (
      SELECT 1 FROM _tmp_gaps_readable r
      WHERE r.work_id = rm.work_id
        AND r.chapter_kind = 'chapter'
        AND r.number IS NOT NULL
        AND r.number = (split_part(rm.pos, '|', 2)::bigint + (split_part(rm.pos, '|', 3)::numeric / 1000000000))
    );

  CREATE TEMP TABLE _tmp_gaps_summary ON COMMIT DROP AS
  WITH open_tasks AS MATERIALIZED (
    SELECT DISTINCT ON (t.work_id, t.chapter_key)
           t.work_id, t.chapter_key, t.state
    FROM public.importer_lite_tasks t
    WHERE t.task_type = 'IMPORT_CHAPTER'
      AND t.state IN ('READY', 'RUNNING', 'RETRY_WAIT', 'BLOCKED')
      AND t.work_id IN (SELECT DISTINCT work_id FROM _tmp_gaps_missing)
    ORDER BY t.work_id, t.chapter_key, t.updated_at DESC
  ),
  per_work AS (
    SELECT m.work_id,
           (count(*) FILTER (WHERE NOT m.special))::int AS gaps,
           (count(*) FILTER (WHERE NOT m.special AND EXISTS (
             SELECT 1 FROM open_tasks ot WHERE ot.work_id = m.work_id AND ot.chapter_key = ANY(m.chapter_keys) AND ot.state IN ('READY', 'RUNNING', 'RETRY_WAIT')
           )))::int AS reconciling,
           (count(*) FILTER (WHERE NOT m.special AND NOT EXISTS (
             SELECT 1 FROM open_tasks ot WHERE ot.work_id = m.work_id AND ot.chapter_key = ANY(m.chapter_keys) AND ot.state IN ('READY', 'RUNNING', 'RETRY_WAIT')
           ) AND EXISTS (
             SELECT 1 FROM open_tasks ot WHERE ot.work_id = m.work_id AND ot.chapter_key = ANY(m.chapter_keys) AND ot.state = 'BLOCKED'
           )))::int AS blocked,
           (count(*) FILTER (WHERE m.special))::int AS specials,
           coalesce((array_agg(split_part(m.primary_key, '|', 4) ORDER BY m.pos) FILTER (WHERE NOT m.special))[1:6], '{}'::text[]) AS first_missing
    FROM _tmp_gaps_missing m
    GROUP BY m.work_id
  ),
  analyzed AS (
    SELECT DISTINCT s.work_id
    FROM public.importer_lite_chapter_sources s
    JOIN _tmp_gaps_last_pos lp ON lp.work_id = s.work_id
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
