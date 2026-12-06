-- Project Nox: Partial indexes eliminating cold-cache sequential/JSONB scans on /api/admin/importer/fontes and /vazao
DO $outer$
BEGIN
  IF to_regclass('public.importer_lite_tasks') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS importer_lite_tasks_done_chapter_source_7d_idx
      ON public.importer_lite_tasks (updated_at DESC, (checkpoint->>'selectedSource'))
      WHERE state = 'DONE' AND task_type = 'IMPORT_CHAPTER';

    CREATE INDEX IF NOT EXISTS importer_lite_tasks_done_chapter_work_key_idx
      ON public.importer_lite_tasks (work_id, chapter_key, updated_at DESC)
      INCLUDE (priority)
      WHERE state = 'DONE' AND task_type = 'IMPORT_CHAPTER';
  END IF;
END
$outer$;
