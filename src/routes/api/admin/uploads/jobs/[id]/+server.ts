import { json, error } from '@sveltejs/kit';
import { editor } from '$lib/server/db';
import { executeYugabyteSql } from '$lib/server/yugabyte';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const GET = async ({ params, locals, platform }: any) => {
  editor(locals);
  const id = (params?.id || '').trim();
  if (!UUID_RE.test(id)) error(400, 'jobId inválido.');

  const jobRes = await executeYugabyteSql(
    `SELECT id, work_id, created_by, mode, conflict_mode, status,
            source_filename, source_size_bytes, uploaded_bytes,
            total_chapters, processed_chapters, published_chapters, replaced_chapters,
            skipped_chapters, failed_chapters, total_pages, processed_pages,
            converted_webp_pages, original_bytes, final_bytes, error_message,
            started_at, finished_at, created_at, updated_at
     FROM public.manual_upload_jobs WHERE id = $1::uuid LIMIT 1`,
    [id],
    platform?.env
  );
  const job = jobRes.rows?.[0];
  if (!job) error(404, 'Lote não encontrado.');

  const chRes = await executeYugabyteSql(
    `SELECT id, sort_index, source_label, source_kind, display_number, chapter_kind,
            title, page_count, processed_pages, plan_status, action, existing_chapter_id,
            result_chapter_id, status, error_message
     FROM public.manual_upload_job_chapters
     WHERE job_id = $1::uuid
     ORDER BY sort_index ASC`,
    [id],
    platform?.env
  );

  return json({ job, chapters: chRes.rows || [] });
};
