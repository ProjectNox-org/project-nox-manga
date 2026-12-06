-- Scans Workspace Performance Indexes (Point 13)
-- Additive & idempotent indexes for hot Scan workspace queries (pipeline, chat, queue, activity).

CREATE INDEX IF NOT EXISTS idx_scan_members_user_scan
  ON public.scan_members (user_id, scan_id);

CREATE INDEX IF NOT EXISTS idx_scan_members_scan_active
  ON public.scan_members (scan_id)
  WHERE COALESCE(hidden_by_admin, false) = false;

CREATE INDEX IF NOT EXISTS idx_scan_chapter_stages_scan_created
  ON public.scan_chapter_stages (scan_id, created_at);

CREATE INDEX IF NOT EXISTS idx_scan_chapter_stages_prod_chapter
  ON public.scan_chapter_stages (production_chapter_id);

CREATE INDEX IF NOT EXISTS idx_scan_production_chapters_scan_sort
  ON public.scan_production_chapters (scan_id, chapter_sort_key);

CREATE INDEX IF NOT EXISTS idx_scan_chapter_timeline_scan_created
  ON public.scan_chapter_timeline (scan_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_scan_production_files_scan_current
  ON public.scan_production_files (scan_id, is_current, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_scan_messages_scan_channel_created
  ON public.scan_messages (scan_id, channel_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_scan_chapter_qc_issues_scan_chapter_status
  ON public.scan_chapter_qc_issues (scan_id, production_chapter_id, status);

CREATE INDEX IF NOT EXISTS idx_scan_activity_scan_created
  ON public.scan_activity (scan_id, created_at DESC);
