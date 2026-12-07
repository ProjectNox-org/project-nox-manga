import { json, error } from '@sveltejs/kit';
import crypto from 'node:crypto';
import path from 'node:path';
import { editor } from '$lib/server/db';
import { executePostgresSql } from '$lib/server/postgres';
import { ensureJobStagingDir, ensureManualUploadWorkerBooted, resolveManualUploadRootDir } from '$lib/server/manual-upload-worker';
import { releaseStorageBudget, reserveStorageBudget, StorageCapacityError } from '$lib/server/storage-admission';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_CHUNK_SIZE = 16 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 1024 * 1024 * 1024; // 1 GB

const JOB_PUBLIC_COLUMNS = `j.id, j.work_id, j.created_by, j.mode, j.conflict_mode, j.status,
  j.source_filename, j.source_size_bytes, j.uploaded_bytes,
  j.total_chapters, j.processed_chapters, j.published_chapters, j.replaced_chapters,
  j.skipped_chapters, j.failed_chapters, j.total_pages, j.processed_pages,
  j.converted_webp_pages, j.original_bytes, j.final_bytes, j.error_message,
  j.started_at, j.finished_at, j.created_at, j.updated_at`;
const MAX_ACTIVE_JOBS_PER_USER = 5;
const MAX_ACTIVE_JOBS_GLOBAL = 20;

export const GET = async ({ url, locals, platform }: any) => {
  editor(locals);
  ensureManualUploadWorkerBooted();
  const workId = (url.searchParams.get('workId') || '').trim();
  if (!UUID_RE.test(workId)) error(400, 'workId inválido.');

  const res = await executePostgresSql(
    `SELECT ${JOB_PUBLIC_COLUMNS},
            COALESCE(
              (SELECT json_agg(
                json_build_object(
                  'id', c.id,
                  'sort_index', c.sort_index,
                  'source_label', c.source_label,
                  'source_kind', c.source_kind,
                  'display_number', c.display_number,
                  'chapter_kind', c.chapter_kind,
                  'page_count', c.page_count,
                  'processed_pages', c.processed_pages,
                  'plan_status', c.plan_status,
                  'action', c.action,
                  'status', c.status,
                  'error_message', c.error_message,
                  'result_chapter_id', c.result_chapter_id
                ) ORDER BY c.sort_index ASC
              )
              FROM public.manual_upload_job_chapters c
              WHERE c.job_id = j.id
                AND (j.status IN ('AWAITING_CONFIRM', 'QUEUED', 'PROCESSING', 'COMPLETED_WITH_ERRORS') OR c.status IN ('FAILED', 'DONE'))
              ),
              '[]'::json
            ) AS chapters
     FROM public.manual_upload_jobs j
     WHERE j.work_id = $1::uuid
     ORDER BY j.created_at DESC
     LIMIT 8`,
    [workId],
    platform?.env
  );

  return json({ jobs: res.rows || [] });
};

export const POST = async ({ request, locals, platform }: any) => {
  editor(locals);
  const userId = locals.user?.id;
  if (!userId) error(401, 'Sessão inválida.');
  ensureManualUploadWorkerBooted();
  const body = await request.json().catch(() => null);
  const workId = String(body?.workId || '').trim();
  const filename = String(body?.filename || 'lote.zip').trim().slice(0, 240);
  const sizeBytes = Number(body?.sizeBytes || 0);
  const mode = body?.mode === 'single' ? 'single' : 'batch';
  const conflictMode = ['skip', 'replace', 'select'].includes(body?.conflictMode) ? body.conflictMode : 'skip';

  if (!UUID_RE.test(workId)) error(400, 'Identificador da obra inválido.');
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > MAX_UPLOAD_BYTES) {
    error(400, 'Tamanho do arquivo fora do limite permitido (máx. 1 GB).');
  }

  const workCheck = await executePostgresSql<{ id: string; cover_id: string | null; has_syn: boolean }>(
    `SELECT id, cover_id, (length(trim(coalesce(synopsis, ''))) > 0) AS has_syn
     FROM public.works WHERE id = $1::uuid LIMIT 1`,
    [workId],
    platform?.env
  );
  const work = workCheck.rows?.[0];
  if (!work) error(404, 'Obra não encontrada.');
  if (!work.cover_id || !work.has_syn) {
    error(400, 'Preencha a capa e a sinopse da obra antes de importar capítulos.');
  }

  const activeRes = await executePostgresSql<{ user_cnt: number; global_cnt: number }>(
    `SELECT
       COUNT(*) FILTER (WHERE created_by = $1::uuid)::int AS user_cnt,
       COUNT(*)::int AS global_cnt
     FROM public.manual_upload_jobs
     WHERE status IN ('UPLOADING', 'PLANNING', 'AWAITING_CONFIRM')`,
    [userId],
    platform?.env
  );
  const counts = activeRes.rows?.[0];
  if (Number(counts?.user_cnt || 0) >= MAX_ACTIVE_JOBS_PER_USER) {
    error(429, 'Limite de envios simultâneos por usuário atingido. Finalize ou cancele um lote ativo.');
  }
  if (Number(counts?.global_cnt || 0) >= MAX_ACTIVE_JOBS_GLOBAL) {
    error(429, 'Servidor com muitos lotes em preparação no momento. Tente novamente em instantes.');
  }

  const jobId = crypto.randomUUID();
  const rootDir = resolveManualUploadRootDir();
  try {
    await reserveStorageBudget({
      reservationId: `manual-job:${jobId}`,
      rootDir,
      compressedBytes: Math.trunc(sizeBytes)
    });
  } catch (err) {
    if (err instanceof StorageCapacityError) {
      error(507, err.message);
    }
    throw err;
  }

  try {
    const dir = await ensureJobStagingDir(jobId);

    await executePostgresSql(
      `INSERT INTO public.manual_upload_jobs
         (id, work_id, created_by, mode, conflict_mode, status, source_filename, source_size_bytes, uploaded_bytes, staging_path)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, 'UPLOADING', $6, $7, 0, $8)`,
      [jobId, workId, userId, mode, conflictMode, path.basename(filename), Math.trunc(sizeBytes), dir],
      platform?.env
    );
  } catch (err) {
    releaseStorageBudget(`manual-job:${jobId}`);
    throw err;
  }

  return json({ jobId, chunkSize: DEFAULT_CHUNK_SIZE }, { status: 201 });
};
