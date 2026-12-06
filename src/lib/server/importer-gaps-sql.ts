// M19: a gap is a chapter that at least one source CONFIRMS (importer_lite_chapter_sources confirmed and has_chapter)
// for a work, positioned before the newest readable numeric chapter (`pos LIKE 'n|%'`) of that work, that the reader
// does not have (no published chapter with at least one page matched by pos, canonical_chapter_key, importer_lite_chapters
// or exact chapter number). Chapters with no source evidence are never gaps. Specials and extras are counted apart.
// Position = the first three fields of the order key ("n|000000000012|000000000000"): the label suffix differs between
// sources ("cap. 12" × "capitulo%2012") and legacy keys, the numeric part does not.
const POS = (k: string) => `(split_part(${k}, '|', 1) || '|' || split_part(${k}, '|', 2) || '|' || split_part(${k}, '|', 3))`;
const POS_TO_NUM = (p: string) =>
  `(CASE WHEN ${p} ~ '^n\\|[0-9]+\\|[0-9]+$' THEN split_part(${p}, '|', 2)::bigint + (split_part(${p}, '|', 3)::numeric / 1000000000) END)`;

// $1 = one work id, or NULL for every work
const READABLE = `
  readable AS (
    SELECT c.id, c.work_id, c.canonical_chapter_key, c.chapter_kind, c.number, ${POS('c.chapter_order_key')} AS pos
    FROM public.chapters c
    WHERE c.published_at IS NOT NULL AND ($1::uuid IS NULL OR c.work_id = $1::uuid)
      AND EXISTS (SELECT 1 FROM public.pages p WHERE p.chapter_id = c.id)
  )`;

// anti-join source rows first and aggregate only what is missing: grouping all 1.5 M source rows took 4 s (prod, 2026-12-04)
const GAP_ROWS = `
  ${READABLE},
  last_pos AS (
    SELECT work_id, max(pos) AS max_pos
    FROM readable
    WHERE pos LIKE 'n|%'
    GROUP BY work_id
  ),
  missing_src AS (
    SELECT s.work_id, ${POS('s.order_key')} AS pos, s.canonical_chapter_key, s.source
    FROM public.importer_lite_chapter_sources s
    JOIN last_pos lp ON lp.work_id = s.work_id
    WHERE s.confirmed AND s.has_chapter AND ${POS('s.order_key')} < lp.max_pos
      AND NOT EXISTS (
        SELECT 1 FROM readable r
        WHERE r.work_id = s.work_id
          AND (
            r.pos = ${POS('s.order_key')}
            OR r.canonical_chapter_key = s.canonical_chapter_key
            OR (
              ${POS('s.order_key')} ~ '^n\\|[0-9]+\\|[0-9]+$'
              AND r.chapter_kind = 'chapter'
              AND r.number IS NOT NULL
              AND r.number = ${POS_TO_NUM(POS('s.order_key'))}
            )
          )
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.importer_lite_chapters lc
        JOIN readable r ON r.id = lc.chapter_id
        WHERE lc.work_id = s.work_id AND lc.canonical_chapter_key = s.canonical_chapter_key
      )
  ),
  missing AS (
    SELECT work_id, pos,
           min(canonical_chapter_key) AS chapter_key,
           array_agg(DISTINCT canonical_chapter_key) AS chapter_keys,
           bool_or(split_part(canonical_chapter_key, '|', 3) = 'special') AS special,
           array_agg(DISTINCT source ORDER BY source) AS sources
    FROM missing_src GROUP BY 1, 2
  ),
  gap AS (
    SELECT m.*, t.id AS task_id, t.state, t.reason, t.updated_at AS task_updated_at
    FROM missing m
    LEFT JOIN LATERAL (
      SELECT t.id, t.state, t.reason, t.updated_at
      FROM public.importer_lite_tasks t
      WHERE t.work_id = m.work_id AND t.task_type = 'IMPORT_CHAPTER' AND t.chapter_key = ANY(m.chapter_keys)
      ORDER BY (t.state <> 'DONE') DESC, t.updated_at DESC
      LIMIT 1
    ) t ON true
  )`;

// Direct optimized fallback summary (used when persistent cache table is absent, e.g. isolated fixtures)
export const GAPS_SUMMARY_SQL = `
WITH empty_pub AS MATERIALIZED (
  SELECT c.id FROM public.chapters c
  WHERE c.published_at IS NOT NULL
    AND ($1::uuid IS NULL OR c.work_id = $1::uuid)
    AND NOT EXISTS (SELECT 1 FROM public.pages p WHERE p.chapter_id = c.id)
),
readable AS MATERIALIZED (
  SELECT c.id, c.work_id, c.canonical_chapter_key, c.chapter_kind, c.number, ${POS('c.chapter_order_key')} AS pos
  FROM public.chapters c
  WHERE c.published_at IS NOT NULL
    AND ($1::uuid IS NULL OR c.work_id = $1::uuid)
    AND c.id NOT IN (SELECT id FROM empty_pub)
),
last_pos AS MATERIALIZED (
  SELECT work_id, max(pos) AS max_pos
  FROM readable
  WHERE pos LIKE 'n|%'
  GROUP BY work_id
),
raw_missing AS MATERIALIZED (
  SELECT s.work_id, ${POS('s.order_key')} AS pos,
         array_agg(DISTINCT s.canonical_chapter_key) AS chapter_keys,
         min(s.canonical_chapter_key) AS chapter_key,
         bool_or(split_part(s.canonical_chapter_key, '|', 3) = 'special') AS special
  FROM public.importer_lite_chapter_sources s
  JOIN last_pos lp ON lp.work_id = s.work_id
  WHERE s.confirmed AND s.has_chapter
    AND s.order_key < lp.max_pos
    AND ${POS('s.order_key')} < lp.max_pos
    AND NOT EXISTS (SELECT 1 FROM readable r WHERE r.work_id = s.work_id AND r.pos = ${POS('s.order_key')})
  GROUP BY 1, 2
),
missing AS MATERIALIZED (
  SELECT rm.work_id, rm.pos, rm.chapter_keys, rm.chapter_key, rm.special
  FROM raw_missing rm
  WHERE NOT EXISTS (
    SELECT 1 FROM readable r
    WHERE r.work_id = rm.work_id AND r.canonical_chapter_key = ANY(rm.chapter_keys)
  )
  AND NOT EXISTS (
    SELECT 1 FROM public.importer_lite_chapters lc
    JOIN readable r ON r.id = lc.chapter_id
    WHERE lc.work_id = rm.work_id AND lc.canonical_chapter_key = ANY(rm.chapter_keys)
  )
  AND NOT (
    rm.pos ~ '^n\\|[0-9]+\\|[0-9]+$'
    AND EXISTS (
      SELECT 1 FROM readable r
      WHERE r.work_id = rm.work_id
        AND r.chapter_kind = 'chapter'
        AND r.number IS NOT NULL
        AND r.number = ${POS_TO_NUM('rm.pos')}
    )
  )
),
open_tasks AS MATERIALIZED (
  SELECT DISTINCT ON (t.work_id, t.chapter_key) t.work_id, t.chapter_key, t.state
  FROM public.importer_lite_tasks t
  WHERE t.task_type = 'IMPORT_CHAPTER'
    AND t.state IN ('READY', 'RUNNING', 'RETRY_WAIT', 'BLOCKED')
    AND t.work_id IN (SELECT DISTINCT work_id FROM missing)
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
         coalesce((array_agg(split_part(m.chapter_key, '|', 4) ORDER BY m.pos) FILTER (WHERE NOT m.special))[1:6], '{}'::text[]) AS first_missing
  FROM missing m
  GROUP BY m.work_id
),
analyzed AS (
  SELECT DISTINCT s.work_id
  FROM public.importer_lite_chapter_sources s
  JOIN last_pos lp ON lp.work_id = s.work_id
  WHERE s.confirmed AND s.has_chapter
)
SELECT a.work_id, w.title, w.slug,
       coalesce(p.gaps, 0) AS gaps, coalesce(p.reconciling, 0) AS reconciling, coalesce(p.blocked, 0) AS blocked,
       coalesce(p.specials, 0) AS specials, coalesce(p.first_missing, '{}'::text[]) AS first_missing
FROM analyzed a
JOIN public.works w ON w.id = a.work_id
LEFT JOIN per_work p ON p.work_id = a.work_id`;

export const GAPS_SUMMARY_META_SQL = `
SELECT computed_at, duration_ms, analyzed_works, works_with_gaps
FROM public.importer_gaps_summary_meta
WHERE id = 1`;

export const GAPS_SUMMARY_TABLE_SQL = `
SELECT work_id, title, slug, gaps, reconciling, blocked, specials, first_missing
FROM public.importer_gaps_summary`;

export const GAPS_SUMMARY_REFRESH_SQL = `SELECT public.refresh_importer_gaps_summary() AS computed_at`;

// every missing chapter of one work, with its sources and the Importer task that would fill it
export const GAPS_WORK_SQL = `
WITH ${GAP_ROWS}
SELECT g.chapter_key, split_part(g.chapter_key, '|', 4) AS number, g.pos, g.special, g.sources,
       g.task_id, g.state, g.reason, g.task_updated_at::text AS task_updated_at,
       c.id AS chapter_id, c.published_at IS NOT NULL AS published,
       c.display_number, c.chapter_kind, c.edition, c.language, c.title,
       coalesce((SELECT count(*)::int FROM public.pages p WHERE p.chapter_id = c.id), 0) AS pages
FROM gap g
LEFT JOIN LATERAL (
  SELECT c.id, c.published_at, c.display_number, c.chapter_kind, c.edition, c.language, c.title FROM public.chapters c
  WHERE c.work_id = g.work_id
    AND (
      ${POS('c.chapter_order_key')} = g.pos
      OR c.canonical_chapter_key = ANY(g.chapter_keys)
      OR (
        g.pos ~ '^n\\|[0-9]+\\|[0-9]+$'
        AND c.chapter_kind = 'chapter'
        AND c.number IS NOT NULL
        AND c.number = ${POS_TO_NUM('g.pos')}
      )
    )
  ORDER BY c.published_at DESC NULLS LAST LIMIT 1
) c ON true
ORDER BY g.special, g.pos`;

// chapters that filled a hole: published after a later chapter of the same work was already readable (last 90 days)
export const GAPS_RECOVERED_SQL = `
SELECT c.id, c.display_number, c.published_at, c.origin
FROM public.chapters c
WHERE c.work_id = $1::uuid AND c.published_at > now() - interval '90 days'
  AND ${POS('c.chapter_order_key')} LIKE 'n|%'
  AND EXISTS (SELECT 1 FROM public.chapters l WHERE l.work_id = c.work_id AND l.published_at < c.published_at
              AND ${POS('l.chapter_order_key')} LIKE 'n|%'
              AND ${POS('l.chapter_order_key')} > ${POS('c.chapter_order_key')})
ORDER BY c.published_at DESC LIMIT 20`;
