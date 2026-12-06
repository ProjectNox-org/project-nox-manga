import { json, error } from '@sveltejs/kit';
import { editor } from '$lib/server/db';
import { executeYugabyteSql } from '$lib/server/yugabyte';
import { cleanupJobStagingDir } from '$lib/server/manual-upload-worker';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const POST = async ({ params, locals, platform }: any) => {
  editor(locals);
  const jobId = (params?.id || '').trim();
  if (!UUID_RE.test(jobId)) error(400, 'jobId inválido.');

  const res = await executeYugabyteSql<{ id: string; status: string; staging_path: string | null }>(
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

  await executeYugabyteSql(
    `UPDATE public.manual_upload_job_chapters
     SET status = 'CANCELED', finished_at = COALESCE(finished_at, now()), updated_at = now()
     WHERE job_id = $1::uuid AND status = 'PENDING'`,
    [jobId],
    platform?.env
  );

  await cleanupJobStagingDir(row.staging_path);
  return json({ ok: true, status: 'CANCELED' });
};
