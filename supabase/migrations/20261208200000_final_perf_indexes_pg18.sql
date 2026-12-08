-- Missao Final Absoluta (§04, §07): Surgical additive PG18 indexes for hot works, media, scans, and Importer V3 paths.
-- Forward-only, idempotent; Importer tables are guarded with to_regclass() so clean test DBs never fail.

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_works_aliases_gin
  ON public.works USING gin (aliases);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_works_title_btree
  ON public.works (title);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_media_unready_cleanup
  ON public.media (created_by, created_at)
  WHERE (storage_ready = false);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_work_scans_scan_id
  ON public.work_scans (scan_id, work_id);

DO $$
BEGIN
  IF to_regclass('public.importer_lite_tasks') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_importer_lite_tasks_claim_prio_ready
      ON public.importer_lite_tasks (priority, next_run_at, work_key)
      INCLUDE (attempts, task_type, work_id, chapter_key)
      WHERE (state = 'READY' AND monitoring = false);

    CREATE INDEX IF NOT EXISTS idx_importer_lite_tasks_running_prio_chapter
      ON public.importer_lite_tasks (state, priority, work_id, chapter_key)
      INCLUDE (lease_until)
      WHERE (state = 'RUNNING' AND task_type IN ('IMPORT_CHAPTER', 'PUBLISH'));

    CREATE INDEX IF NOT EXISTS idx_importer_lite_tasks_source_ready_nonmon
      ON public.importer_lite_tasks ((payload ->> 'source'), priority, task_type, next_run_at, created_at)
      WHERE (state = 'READY' AND monitoring = false);

    ALTER TABLE public.importer_lite_tasks
      SET (autovacuum_vacuum_scale_factor = 0.01, autovacuum_analyze_scale_factor = 0.005);
  END IF;

  IF to_regclass('public.importer_staff_requests') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_importer_staff_requests_status
      ON public.importer_staff_requests (status);
  END IF;
END $$;
