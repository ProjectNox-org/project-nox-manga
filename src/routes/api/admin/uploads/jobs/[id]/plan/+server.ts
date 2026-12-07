import { json, error } from '@sveltejs/kit';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { editor } from '$lib/server/db';
import { executePostgresSql, withPostgresTransaction } from '$lib/server/postgres';
import { planStagedZipArchive } from '$lib/server/manual-upload-archive';
import { cleanupJobStagingDir, type StagedChapterPlanFile } from '$lib/server/manual-upload-worker';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const POST = async ({ params, locals, platform }: any) => {
  editor(locals);
  const jobId = (params?.id || '').trim();
  if (!UUID_RE.test(jobId)) error(400, 'jobId inválido.');

  const jobRes = await executePostgresSql<{
    id: string;
    created_by: string;
    work_id: string;
    status: string;
    conflict_mode: 'skip' | 'replace' | 'select';
    staging_path: string | null;
    source_filename: string | null;
  }>(
    `SELECT id, created_by, work_id, status, conflict_mode, staging_path, source_filename
     FROM public.manual_upload_jobs WHERE id = $1::uuid LIMIT 1`,
    [jobId],
    platform?.env
  );
  const job = jobRes.rows?.[0];
  if (!job || !job.staging_path) error(404, 'Lote não encontrado.');
  if (job.created_by !== locals.user?.id) error(403, 'Apenas o autor deste lote pode analisá-lo.');
  if (!['UPLOADING', 'PLANNING', 'AWAITING_CONFIRM'].includes(job.status)) {
    error(409, 'Este lote já foi iniciado ou encerrado.');
  }

  const sourceZip = path.join(job.staging_path, 'source.zip');
  const stat = await fsp.stat(sourceZip).catch(() => null);
  if (!stat || stat.size < 22) {
    error(400, 'Arquivo ZIP ainda não foi completamente enviado.');
  }

  await executePostgresSql(
    `UPDATE public.manual_upload_jobs SET status = 'PLANNING', updated_at = now() WHERE id = $1`,
    [jobId],
    platform?.env
  );

  try {
    const exRes = await executePostgresSql<{
      id: string;
      number: string | null;
      display_number: string | null;
      chapter_kind: string | null;
      published_at: string | null;
      page_count: number;
    }>(
      `SELECT c.id, c.number::text, c.display_number, c.chapter_kind, c.published_at,
              COALESCE(p.cnt, 0)::int AS page_count
       FROM public.chapters c
       LEFT JOIN (
         SELECT p2.chapter_id, COUNT(*) AS cnt
         FROM public.pages p2
         JOIN public.chapters c2 ON c2.id = p2.chapter_id
         WHERE c2.work_id = $1::uuid
         GROUP BY p2.chapter_id
       ) p ON p.chapter_id = c.id
       WHERE c.work_id = $1::uuid`,
      [job.work_id],
      platform?.env
    );

    const planned = await planStagedZipArchive(
      sourceZip,
      job.source_filename || 'lote.zip',
      exRes.rows || []
    );

    const planFileEntries: StagedChapterPlanFile[] = [];
    const rowsToInsert = planned.chapters.map((ch) => {
      const rowId = crypto.randomUUID();
      const defaultAction =
        ch.planStatus === 'conflict'
          ? 'conflict'
          : ch.planStatus === 'new' || ch.planStatus === 'empty_draft'
            ? 'publish'
            : job.conflict_mode === 'replace'
              ? 'replace'
              : 'skip';

      if (ch.pages.length > 0 && ch.pages[0]?.outerEntry) {
        planFileEntries.push({
          chapterRowId: rowId,
          outerEntry: ch.pages[0].outerEntry,
          pages: ch.pages
        });
      }

      return {
        rowId,
        sortIndex: ch.sortIndex,
        sourceLabel: ch.sourceLabel,
        sourceKind: ch.sourceKind,
        displayNumber: ch.displayNumber,
        canonicalChapterKey: ch.canonicalChapterKey,
        chapterOrderKey: ch.chapterOrderKey,
        chapterKind: ch.chapterKind,
        title: ch.title,
        pageCount: ch.pageCount,
        planStatus: ch.planStatus,
        action: defaultAction,
        existingChapterId: ch.existingChapterId || null,
        errorMessage: ch.reason || null
      };
    });

    await fsp.writeFile(path.join(job.staging_path, 'plan.json'), JSON.stringify(planFileEntries), 'utf8');

    await withPostgresTransaction(platform?.env, async (client) => {
      await client.query(`DELETE FROM public.manual_upload_job_chapters WHERE job_id = $1::uuid`, [jobId]);

      if (rowsToInsert.length > 0) {
        await client.query(
          `INSERT INTO public.manual_upload_job_chapters
             (id, job_id, sort_index, source_label, source_kind, display_number, canonical_chapter_key,
              chapter_order_key, chapter_kind, title, page_count, plan_status, action, existing_chapter_id, error_message)
           SELECT u.id, $1::uuid, u.sort_index, u.source_label, u.source_kind, u.display_number, u.canonical_chapter_key,
                  u.chapter_order_key, u.chapter_kind, u.title, u.page_count, u.plan_status, u.action, u.existing_chapter_id, u.error_message
           FROM unnest(
             $2::uuid[],
             $3::int[],
             $4::text[],
             $5::text[],
             $6::text[],
             $7::text[],
             $8::text[],
             $9::text[],
             $10::text[],
             $11::int[],
             $12::text[],
             $13::text[],
             $14::uuid[],
             $15::text[]
           ) AS u(id, sort_index, source_label, source_kind, display_number, canonical_chapter_key, chapter_order_key, chapter_kind, title, page_count, plan_status, action, existing_chapter_id, error_message)`,
          [
            jobId,
            rowsToInsert.map((i) => i.rowId),
            rowsToInsert.map((i) => i.sortIndex),
            rowsToInsert.map((i) => i.sourceLabel),
            rowsToInsert.map((i) => i.sourceKind),
            rowsToInsert.map((i) => i.displayNumber),
            rowsToInsert.map((i) => i.canonicalChapterKey),
            rowsToInsert.map((i) => i.chapterOrderKey),
            rowsToInsert.map((i) => i.chapterKind),
            rowsToInsert.map((i) => i.title),
            rowsToInsert.map((i) => i.pageCount),
            rowsToInsert.map((i) => i.planStatus),
            rowsToInsert.map((i) => i.action),
            rowsToInsert.map((i) => i.existingChapterId),
            rowsToInsert.map((i) => i.errorMessage)
          ]
        );
      }

      await client.query(
        `UPDATE public.manual_upload_jobs
         SET status = 'AWAITING_CONFIRM',
             total_chapters = $2,
             total_pages = $3,
             updated_at = now()
         WHERE id = $1::uuid`,
        [jobId, rowsToInsert.length, planned.totalPages]
      );
    });

    const chaptersRes = await executePostgresSql(
      `SELECT id, sort_index, source_label, source_kind, display_number, chapter_kind,
              title, page_count, processed_pages, plan_status, action, existing_chapter_id, error_message
       FROM public.manual_upload_job_chapters
       WHERE job_id = $1::uuid
       ORDER BY sort_index ASC`,
      [jobId],
      platform?.env
    );

    return json({
      ok: true,
      chapters: chaptersRes.rows || [],
      totalChapters: rowsToInsert.length,
      totalPages: planned.totalPages
    });
  } catch (err) {
    const msg = (err as Error)?.message || 'Falha ao analisar arquivo ZIP.';
    await executePostgresSql(
      `UPDATE public.manual_upload_jobs SET status = 'FAILED', error_message = $2, finished_at = now(), updated_at = now() WHERE id = $1::uuid`,
      [jobId, msg.slice(0, 300)],
      platform?.env
    ).catch(() => {});
    await cleanupJobStagingDir(job.staging_path);
    error(400, msg);
  }
};
