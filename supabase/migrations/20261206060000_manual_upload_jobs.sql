-- Onda 5C: Durable server-side background manual upload jobs (single & batch ZIP/nested ZIP)
-- + fairer last_selected_at round-robin across STAFF_STORAGE shards when chapter_id IS NULL.

CREATE TABLE IF NOT EXISTS public.manual_upload_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_id uuid NOT NULL REFERENCES public.works(id) ON DELETE CASCADE,
  created_by uuid NOT NULL,
  mode text NOT NULL CHECK (mode IN ('single', 'batch')),
  conflict_mode text NOT NULL DEFAULT 'skip' CHECK (conflict_mode IN ('skip', 'replace', 'select')),
  status text NOT NULL DEFAULT 'UPLOADING' CHECK (
    status IN (
      'UPLOADING',
      'PLANNING',
      'AWAITING_CONFIRM',
      'QUEUED',
      'PROCESSING',
      'COMPLETED',
      'COMPLETED_WITH_ERRORS',
      'FAILED',
      'CANCELED'
    )
  ),
  source_filename text,
  source_size_bytes bigint NOT NULL DEFAULT 0,
  uploaded_bytes bigint NOT NULL DEFAULT 0,
  staging_path text,
  total_chapters integer NOT NULL DEFAULT 0,
  processed_chapters integer NOT NULL DEFAULT 0,
  published_chapters integer NOT NULL DEFAULT 0,
  replaced_chapters integer NOT NULL DEFAULT 0,
  skipped_chapters integer NOT NULL DEFAULT 0,
  failed_chapters integer NOT NULL DEFAULT 0,
  total_pages integer NOT NULL DEFAULT 0,
  processed_pages integer NOT NULL DEFAULT 0,
  converted_webp_pages integer NOT NULL DEFAULT 0,
  original_bytes bigint NOT NULL DEFAULT 0,
  final_bytes bigint NOT NULL DEFAULT 0,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.manual_upload_job_chapters (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES public.manual_upload_jobs(id) ON DELETE CASCADE,
  sort_index integer NOT NULL,
  source_label text NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('folder', 'nested_zip', 'loose')),
  display_number text,
  canonical_chapter_key text,
  chapter_order_key text,
  chapter_kind text NOT NULL DEFAULT 'chapter' CHECK (chapter_kind IN ('chapter', 'special')),
  title text NOT NULL DEFAULT '',
  page_count integer NOT NULL DEFAULT 0,
  processed_pages integer NOT NULL DEFAULT 0,
  plan_status text NOT NULL CHECK (plan_status IN ('new', 'existing', 'empty_draft', 'conflict')),
  action text NOT NULL CHECK (action IN ('publish', 'replace', 'skip', 'conflict')),
  existing_chapter_id uuid,
  result_chapter_id uuid,
  status text NOT NULL DEFAULT 'PENDING' CHECK (
    status IN ('PENDING', 'PROCESSING', 'DONE', 'SKIPPED', 'FAILED', 'CANCELED')
  ),
  error_message text,
  started_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_manual_upload_jobs_work_status
  ON public.manual_upload_jobs (work_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_manual_upload_jobs_queue
  ON public.manual_upload_jobs (status, created_at ASC)
  WHERE status IN ('QUEUED', 'PROCESSING');

CREATE INDEX IF NOT EXISTS idx_manual_upload_job_chapters_job_sort
  ON public.manual_upload_job_chapters (job_id, sort_index);

ALTER TABLE public.manual_upload_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.manual_upload_job_chapters ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.manual_upload_jobs, public.manual_upload_job_chapters FROM PUBLIC;

DO $do$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.manual_upload_jobs, public.manual_upload_job_chapters FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.manual_upload_jobs, public.manual_upload_job_chapters FROM authenticated';
  END IF;
  IF to_regrole('nox_app') IS NOT NULL THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.manual_upload_jobs, public.manual_upload_job_chapters TO nox_app;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'manual_upload_jobs' AND policyname = 'nox_app_all') THEN
      CREATE POLICY nox_app_all ON public.manual_upload_jobs FOR ALL TO nox_app USING (true) WITH CHECK (true);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'manual_upload_job_chapters' AND policyname = 'nox_app_all') THEN
      CREATE POLICY nox_app_all ON public.manual_upload_job_chapters FOR ALL TO nox_app USING (true) WITH CHECK (true);
    END IF;
  END IF;
END $do$;

-- Fairer shard spread when chapter_id is NULL (manual upload pages fan across all healthy bots/shards)
CREATE OR REPLACE FUNCTION public.select_optimal_storage_shard(
  p_pool_key text,
  p_chapter_id uuid DEFAULT NULL,
  p_scan_id uuid DEFAULT NULL
)
RETURNS TABLE (
  shard_id uuid,
  pool_id uuid,
  backend text,
  bot_reference text,
  channel_id text,
  display_name text,
  write_status text,
  is_overflow boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
#variable_conflict use_column
DECLARE
  v_target_pool_id uuid;
  v_overflow_pool_id uuid;
  v_allow_overflow boolean;
  v_group_id uuid;
  v_chosen_shard uuid;
  v_first_shard uuid;
  v_second_shard uuid;
  v_first_bot_ref text;
  v_is_overflow boolean := false;
BEGIN
  SELECT sp.id, sp.overflow_allowed INTO v_target_pool_id, v_allow_overflow
  FROM public.storage_pools sp
  WHERE sp.key = p_pool_key AND sp.enabled = true;

  IF v_target_pool_id IS NULL THEN
    RAISE EXCEPTION 'Pool de armazenamento inválido ou desativado: %', p_pool_key;
  END IF;

  UPDATE public.storage_shards AS ss
  SET write_status = 'HEALTHY',
      cooldown_until = NULL,
      recent_failures = 0,
      updated_at = now()
  WHERE ss.write_status = 'COOLDOWN'
    AND (ss.cooldown_until IS NULL OR ss.cooldown_until <= now());

  IF p_chapter_id IS NOT NULL THEN
    SELECT sg.id INTO v_group_id
    FROM public.storage_shard_groups sg
    WHERE sg.pool_id = v_target_pool_id AND sg.scope_type = 'CHAPTER' AND sg.scope_id = p_chapter_id;

    IF v_group_id IS NOT NULL THEN
      SELECT s.id INTO v_chosen_shard
      FROM public.storage_shard_group_members gm
      JOIN public.storage_shards s ON s.id = gm.shard_id
      WHERE gm.group_id = v_group_id
        AND s.enabled = true
        AND (s.write_status IN ('HEALTHY', 'DEGRADED') OR (s.write_status = 'COOLDOWN' AND (s.cooldown_until IS NULL OR s.cooldown_until <= now())))
      ORDER BY
        s.active_uploads ASC,
        (s.recent_writes * 10 + s.recent_bytes / 1048576) ASC,
        s.last_selected_at ASC NULLS FIRST,
        random()
      LIMIT 1;
    END IF;
  END IF;

  IF v_chosen_shard IS NULL AND p_scan_id IS NOT NULL THEN
    SELECT s.id INTO v_chosen_shard
    FROM public.storage_shards s
    WHERE s.pool_id = v_target_pool_id
      AND s.owner_scan_id = p_scan_id
      AND s.enabled = true
      AND (s.write_status IN ('HEALTHY', 'DEGRADED') OR (s.write_status = 'COOLDOWN' AND (s.cooldown_until IS NULL OR s.cooldown_until <= now())))
    ORDER BY s.active_uploads ASC, s.recent_writes ASC, s.last_selected_at ASC NULLS FIRST, random()
    LIMIT 1;
  END IF;

  IF v_chosen_shard IS NULL AND p_chapter_id IS NOT NULL THEN
    IF p_pool_key = 'MANGA_STORAGE' THEN
      SELECT s.id INTO v_first_shard
      FROM public.storage_shards s
      WHERE s.pool_id = v_target_pool_id
        AND s.bot_reference = 'MANGA_STORAGE_01'
        AND s.enabled = true
        AND (s.write_status IN ('HEALTHY', 'DEGRADED') OR (s.write_status = 'COOLDOWN' AND (s.cooldown_until IS NULL OR s.cooldown_until <= now())))
      ORDER BY
        (
          (s.active_uploads * 1000) +
          (s.recent_writes * 10) +
          (s.recent_bytes / 1048576) +
          (s.recent_chapters * 50) -
          (EXTRACT(EPOCH FROM (now() - COALESCE(s.last_selected_at, s.created_at))) / 60) +
          (random() * 5)
        ) ASC
      LIMIT 1;

      SELECT s.id INTO v_second_shard
      FROM public.storage_shards s
      WHERE s.pool_id = v_target_pool_id
        AND s.bot_reference = 'MANGA_STORAGE_2'
        AND s.enabled = true
        AND (s.write_status IN ('HEALTHY', 'DEGRADED') OR (s.write_status = 'COOLDOWN' AND (s.cooldown_until IS NULL OR s.cooldown_until <= now())))
      ORDER BY
        (
          (s.active_uploads * 1000) +
          (s.recent_writes * 10) +
          (s.recent_bytes / 1048576) +
          (s.recent_chapters * 50) -
          (EXTRACT(EPOCH FROM (now() - COALESCE(s.last_selected_at, s.created_at))) / 60) +
          (random() * 5)
        ) ASC
      LIMIT 1;

      IF v_first_shard IS NULL THEN
        SELECT s.id INTO v_first_shard
        FROM public.storage_shards s
        WHERE s.pool_id = v_target_pool_id
          AND s.enabled = true
          AND (s.write_status IN ('HEALTHY', 'DEGRADED') OR (s.write_status = 'COOLDOWN' AND (s.cooldown_until IS NULL OR s.cooldown_until <= now())))
        ORDER BY s.active_uploads ASC, s.recent_writes ASC, s.last_selected_at ASC NULLS FIRST, random()
        LIMIT 1;
      END IF;

      IF v_first_shard IS NOT NULL THEN
        SELECT s.bot_reference INTO v_first_bot_ref
        FROM public.storage_shards s
        WHERE s.id = v_first_shard;
      END IF;

      IF v_second_shard IS NULL OR v_second_shard = v_first_shard THEN
        SELECT s.id INTO v_second_shard
        FROM public.storage_shards s
        WHERE s.pool_id = v_target_pool_id
          AND s.id != v_first_shard
          AND s.enabled = true
          AND (s.write_status IN ('HEALTHY', 'DEGRADED') OR (s.write_status = 'COOLDOWN' AND (s.cooldown_until IS NULL OR s.cooldown_until <= now())))
        ORDER BY
          (s.bot_reference != COALESCE(v_first_bot_ref, '')) DESC,
          s.active_uploads ASC,
          s.recent_writes ASC,
          s.last_selected_at ASC NULLS FIRST,
          random()
        LIMIT 1;
      END IF;
    ELSE
      SELECT s.id INTO v_first_shard
      FROM public.storage_shards s
      WHERE s.pool_id = v_target_pool_id
        AND s.enabled = true
        AND (s.write_status IN ('HEALTHY', 'DEGRADED') OR (s.write_status = 'COOLDOWN' AND (s.cooldown_until IS NULL OR s.cooldown_until <= now())))
      ORDER BY
        s.active_uploads ASC,
        s.last_selected_at ASC NULLS FIRST,
        (s.recent_writes * 10 + s.recent_bytes / 1048576) ASC,
        random()
      LIMIT 1;

      IF v_first_shard IS NOT NULL THEN
        SELECT s.bot_reference INTO v_first_bot_ref
        FROM public.storage_shards s
        WHERE s.id = v_first_shard;

        SELECT s.id INTO v_second_shard
        FROM public.storage_shards s
        WHERE s.pool_id = v_target_pool_id
          AND s.id != v_first_shard
          AND s.enabled = true
          AND (s.write_status IN ('HEALTHY', 'DEGRADED') OR (s.write_status = 'COOLDOWN' AND (s.cooldown_until IS NULL OR s.cooldown_until <= now())))
        ORDER BY
          (UPPER(COALESCE(s.bot_reference, '')) != UPPER(COALESCE(v_first_bot_ref, ''))) DESC,
          s.active_uploads ASC,
          s.last_selected_at ASC NULLS FIRST,
          (s.recent_writes * 10 + s.recent_bytes / 1048576) ASC,
          random()
        LIMIT 1;
      END IF;
    END IF;

    IF v_first_shard IS NOT NULL THEN
      INSERT INTO public.storage_shard_groups (pool_id, scope_type, scope_id, strategy)
      VALUES (v_target_pool_id, 'CHAPTER', p_chapter_id, 'BALANCED')
      ON CONFLICT ON CONSTRAINT uq_storage_shard_group_scope DO NOTHING
      RETURNING id INTO v_group_id;

      IF v_group_id IS NULL THEN
        SELECT sg.id INTO v_group_id
        FROM public.storage_shard_groups sg
        WHERE sg.pool_id = v_target_pool_id AND sg.scope_type = 'CHAPTER' AND sg.scope_id = p_chapter_id;
      END IF;

      IF v_group_id IS NOT NULL THEN
        INSERT INTO public.storage_shard_group_members (group_id, shard_id, weight, priority)
        VALUES (v_group_id, v_first_shard, 100, 1)
        ON CONFLICT DO NOTHING;

        UPDATE public.storage_shards AS ss
        SET assigned_chapters_count = ss.assigned_chapters_count + 1,
            recent_chapters = ss.recent_chapters + 1,
            last_selected_at = now()
        WHERE ss.id = v_first_shard;

        IF v_second_shard IS NOT NULL AND v_second_shard != v_first_shard THEN
          INSERT INTO public.storage_shard_group_members (group_id, shard_id, weight, priority)
          VALUES (v_group_id, v_second_shard, 100, 2)
          ON CONFLICT DO NOTHING;

          UPDATE public.storage_shards AS ss
          SET assigned_chapters_count = ss.assigned_chapters_count + 1,
              recent_chapters = ss.recent_chapters + 1,
              last_selected_at = now()
          WHERE ss.id = v_second_shard;
        END IF;
      END IF;

      v_chosen_shard := v_first_shard;
    END IF;
  END IF;

  IF v_chosen_shard IS NULL THEN
    SELECT s.id INTO v_chosen_shard
    FROM public.storage_shards s
    WHERE s.pool_id = v_target_pool_id
      AND s.enabled = true
      AND (s.write_status IN ('HEALTHY', 'DEGRADED') OR (s.write_status = 'COOLDOWN' AND (s.cooldown_until IS NULL OR s.cooldown_until <= now())))
    ORDER BY
      s.active_uploads ASC,
      s.last_selected_at ASC NULLS FIRST,
      (s.recent_writes * 10 + s.recent_bytes / 1048576) ASC,
      s.recent_failures ASC,
      random()
    LIMIT 1;
  END IF;

  IF v_chosen_shard IS NULL AND v_allow_overflow THEN
    SELECT sp.id INTO v_overflow_pool_id
    FROM public.storage_pools sp
    WHERE sp.key = 'OVERFLOW_STORAGE' AND sp.enabled = true;

    IF v_overflow_pool_id IS NOT NULL THEN
      SELECT s.id INTO v_chosen_shard
      FROM public.storage_shards s
      WHERE s.pool_id = v_overflow_pool_id
        AND s.enabled = true
        AND (s.write_status IN ('HEALTHY', 'DEGRADED') OR (s.write_status = 'COOLDOWN' AND (s.cooldown_until IS NULL OR s.cooldown_until <= now())))
      ORDER BY s.active_uploads ASC, s.last_selected_at ASC NULLS FIRST, random()
      LIMIT 1;

      IF v_chosen_shard IS NOT NULL THEN
        v_is_overflow := true;
      END IF;
    END IF;
  END IF;

  IF v_chosen_shard IS NULL THEN
    RAISE EXCEPTION 'Nenhum shard de armazenamento saudável disponível para o pool [%]', p_pool_key;
  END IF;

  UPDATE public.storage_shards AS ss
  SET last_selected_at = now()
  WHERE ss.id = v_chosen_shard;

  RETURN QUERY
  SELECT
    s.id AS shard_id,
    s.pool_id,
    s.backend,
    s.bot_reference,
    s.channel_id,
    s.display_name,
    s.write_status,
    v_is_overflow AS is_overflow
  FROM public.storage_shards s
  WHERE s.id = v_chosen_shard;
END;
$$;
