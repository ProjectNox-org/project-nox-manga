import { json, error } from '@sveltejs/kit';
import { editor } from '$lib/server/db';
import { executePostgresSql } from '$lib/server/postgres';
import { cleanupJobStagingDir } from '$lib/server/manual-upload-worker';
import { releaseStorageBudget } from '$lib/server/storage-admission';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ADMIN_OVERRIDE_ROLES = new Set(['ADMIN', 'MODERATOR']);

export const POST = async ({ params, locals, platform }: any) => {
  editor(locals);
  const jobId = (params?.id || '').trim();
  if (!UUID_RE.test(jobId)) error(400, 'jobId inválido.');

  const checkRes = await executePostgresSql<{ id: string; created_by: string; status: string }>(
    `SELECT id, created_by, status FROM public.manual_upload_jobs WHERE id = $1::uuid LIMIT 1`,
    [jobId],
    platform?.env
  );
  const target = checkRes.rows?.[0];
  if (!target) error(404, 'Lote não encontrado.');
  const role = String(locals.role || '').toUpperCase();
  if (target.created_by !== locals.user?.id && !ADMIN_OVERRIDE_ROLES.has(role)) {
    error(403, 'Apenas o autor deste lote ou administradores podem cancelá-lo.');
  }
  if (!['UPLOADING', 'PLANNING', 'AWAITING_CONFIRM', 'QUEUED', 'PROCESSING'].includes(target.status)) {
    error(409, 'Este lote já foi finalizado.');
  }

  const res = await executePostgresSql<{ id: string; status: string; staging_path: string | null }>(
    `UPDATE public.manual_upload_jobs
     SET status = 'CANCELED', finished_at = COALESCE(finished_at, now()), updated_at = now()
     WHERE id = $1::uuid
       AND status IN ('UPLOADING', 'PLANNING', 'AWAITING_CONFIRM', 'QUEUED', 'PROCESSING')
     RETURNING id, status, staging_path`,
    [jobId],
    platform?.env
  );
  const row = res.rows?.[0];
  if (!row) error(404, 'Lote não encontrado ou já finalizado.');

  await executePostgresSql(
    `UPDATE public.manual_upload_job_chapters
     SET status = 'CANCELED', finished_at = COALESCE(finished_at, now()), updated_at = now()
     WHERE job_id = $1::uuid AND status = 'PENDING'`,
    [jobId],
    platform?.env
  );

  releaseStorageBudget(`manual-job:${jobId}`);
  await cleanupJobStagingDir(row.staging_path);
  return json({ ok: true, status: 'CANCELED' });
};
