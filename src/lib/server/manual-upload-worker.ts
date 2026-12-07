import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { executePostgresSql, withPostgresTransaction } from '$lib/server/postgres';
import {
  commitBatchChapterMedia,
  deleteTelegramObject,
  flushPendingShardStats,
  uploadBatchPageToTelegram,
  type StagedUploadedMediaItem
} from '$lib/server/storage-router';
import { RateLimitError } from '$lib/server/media';
import { ensureChapterPageWebp } from '$lib/server/manual-upload-webp';
import { openStagedZipLoader, type CentralZipEntry, type StagedPageRef } from '$lib/server/manual-upload-archive';
import { invalidateHomePublicCache } from '$lib/server/home-cache';
import { invalidateLancamentosCache } from '$lib/server/lancamentos-cache';
import { invalidateObraAuxCache } from '$lib/server/obra-cache';
import { releaseStorageBudget, validateSafeStagingSubpath } from '$lib/server/storage-admission';

const DEFAULT_STAGING_ROOT = '/srv/project-nox/private-storage/manual-uploads';
const MAX_CONCURRENT_JOBS = 2;
const CHAPTER_CONCURRENCY = 4;
const PAGE_CONCURRENCY = 8;
const MAX_GLOBAL_UPLOAD_INFLIGHT = 18;
const STALE_STAGING_MS = 24 * 60 * 60 * 1000;
const CANCEL_CHECK_CACHE_MS = 2_500;
const MAX_RATE_LIMIT_RETRIES = 5;

let globalUploadInFlight = 0;
const globalUploadWaiters: Array<() => void> = [];

async function withGlobalUploadSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (globalUploadInFlight >= MAX_GLOBAL_UPLOAD_INFLIGHT) {
    await new Promise<void>((resolve) => globalUploadWaiters.push(resolve));
  }
  globalUploadInFlight++;
  try {
    return await fn();
  } finally {
    globalUploadInFlight--;
    const next = globalUploadWaiters.shift();
    if (next) next();
  }
}

export interface ManualJobRow {
  id: string;
  work_id: string;
  created_by: string;
  mode: 'single' | 'batch';
  conflict_mode: 'skip' | 'replace' | 'select';
  status: string;
  source_filename: string | null;
  source_size_bytes: number;
  uploaded_bytes: number;
  staging_path: string | null;
  total_chapters: number;
  processed_chapters: number;
  published_chapters: number;
  replaced_chapters: number;
  skipped_chapters: number;
  failed_chapters: number;
  total_pages: number;
  processed_pages: number;
  converted_webp_pages: number;
  original_bytes: number;
  final_bytes: number;
  error_message: string | null;
}

export interface StagedChapterPlanFile {
  chapterRowId: string;
  outerEntry: CentralZipEntry;
  pages: StagedPageRef[];
}

export function resolveManualUploadRootDir(): string {
  const configured = process.env.NOX_MANUAL_UPLOAD_DIR?.trim();
  if (configured) return path.resolve(configured);
  return DEFAULT_STAGING_ROOT;
}

export async function ensureJobStagingDir(jobId: string): Promise<string> {
  const root = resolveManualUploadRootDir();
  const dir = path.join(root, jobId);
  try {
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  } catch (err: any) {
    if (err?.code === 'EACCES' || err?.code === 'EROFS' || err?.code === 'ENOENT') {
      const fallback = path.join(os.tmpdir(), 'nox-manual-uploads', jobId);
      await fsp.mkdir(fallback, { recursive: true, mode: 0o700 });
      return fallback;
    }
    throw err;
  }
}

function sanitizeWorkerError(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : String(err || '');
  if (!raw) return fallback;
  // Never persist internal DB/filesystem/stack details into editor-visible columns.
  if (/(postgres|yugabyte|relation |column |syntax error|ENOENT|EACCES|EROFS|connect E|ETIMEDOUT|\/srv\/)/i.test(raw)) {
    return fallback;
  }
  return raw.slice(0, 300);
}

export async function cleanupJobStagingDir(stagingPath: string | null | undefined): Promise<void> {
  if (!stagingPath) return;
  const resolved = path.resolve(stagingPath);
  const allowedRoots = [path.resolve(resolveManualUploadRootDir()), path.resolve(path.join(os.tmpdir(), 'nox-manual-uploads'))];
  const isInside = allowedRoots.some((root) => resolved.startsWith(root + path.sep));
  if (!isInside) return;
  await fsp.rm(resolved, { recursive: true, force: true }).catch(() => {});
}

export async function purgeExpiredManualStagingDirs(): Promise<void> {
  const roots = [resolveManualUploadRootDir(), path.join(os.tmpdir(), 'nox-manual-uploads')];
  const cutoff = Date.now() - STALE_STAGING_MS;
  const activeStatuses = new Set(['UPLOADING', 'PLANNING', 'AWAITING_CONFIRM', 'QUEUED', 'PROCESSING']);
  for (const root of roots) {
    const entries = await fsp.readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      let full: string;
      try {
        full = validateSafeStagingSubpath(root, entry.name);
      } catch {
        continue;
      }
      const stat = await fsp.lstat(full).catch(() => null);
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory() || stat.mtimeMs > cutoff) continue;
      // Fail-closed: if PostgreSQL cannot be queried, never infer abandonment.
      const row = await executePostgresSql<{ status: string; last_at: string | null }>(
        `SELECT status, COALESCE(finished_at, updated_at, created_at)::text AS last_at
         FROM public.manual_upload_jobs WHERE id = $1::uuid LIMIT 1`,
        [entry.name]
      ).catch(() => null);
      if (!row) continue;
      const jobRow = row.rows?.[0];
      if (!jobRow) {
        await cleanupJobStagingDir(full);
        continue;
      }
      if (activeStatuses.has(jobRow.status)) continue;
      const lastAtMs = jobRow.last_at ? Date.parse(jobRow.last_at) : stat.mtimeMs;
      if (!Number.isFinite(lastAtMs) || lastAtMs <= cutoff) {
        await cleanupJobStagingDir(full);
      }
    }
  }
}

const activeJobIds = new Set<string>();
let pumpScheduled = false;
let bootedRecovery = false;

export function kickManualUploadWorker(): void {
  if (pumpScheduled) return;
  pumpScheduled = true;
  queueMicrotask(() => {
    pumpScheduled = false;
    void pumpQueue().catch((err) => {
      console.error('MANUAL_UPLOAD_PUMP_ERROR', (err as Error)?.message || err);
    });
  });
}

export function ensureManualUploadWorkerBooted(): void {
  if (bootedRecovery) return;
  bootedRecovery = true;
  void (async () => {
    await executePostgresSql(
      `UPDATE public.manual_upload_jobs
       SET status = 'QUEUED', updated_at = now()
       WHERE status = 'PROCESSING'`
    ).catch(() => {});
    await purgeExpiredManualStagingDirs().catch(() => {});
    kickManualUploadWorker();
  })();
  setInterval(() => {
    void purgeExpiredManualStagingDirs().catch(() => {});
  }, 3_600_000).unref();
}

async function pumpQueue(): Promise<void> {
  while (activeJobIds.size < MAX_CONCURRENT_JOBS) {
    const claim = await withPostgresTransaction(undefined, async (client) => {
      const res = await client.query(
        `SELECT * FROM public.manual_upload_jobs
         WHERE status = 'QUEUED'
         ORDER BY created_at ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED`
      );
      const row = res.rows?.[0] as ManualJobRow | undefined;
      if (!row) return null;
      await client.query(
        `UPDATE public.manual_upload_jobs
         SET status = 'PROCESSING', started_at = COALESCE(started_at, now()), updated_at = now()
         WHERE id = $1`,
        [row.id]
      );
      return row;
    }).catch((err) => {
      console.error('MANUAL_UPLOAD_CLAIM_ERROR', (err as Error)?.message || err);
      return null;
    });

    if (!claim) break;
    activeJobIds.add(claim.id);
    void runJob(claim)
      .catch((err) => {
        console.error('MANUAL_UPLOAD_JOB_FATAL', claim.id, (err as Error)?.message || err);
      })
      .finally(() => {
        activeJobIds.delete(claim.id);
        kickManualUploadWorker();
      });
  }
}

async function runPool<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0;
  const count = Math.min(limit, items.length);
  const runners = Array.from({ length: count }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      await worker(items[idx]);
    }
  });
  await Promise.all(runners);
}

const cancelCheckCache = new Map<string, { at: number; canceled: boolean }>();

async function isJobCanceled(jobId: string): Promise<boolean> {
  const now = Date.now();
  const cached = cancelCheckCache.get(jobId);
  if (cached && now - cached.at < CANCEL_CHECK_CACHE_MS) {
    return cached.canceled;
  }
  const res = await executePostgresSql<{ status: string }>(
    `SELECT status FROM public.manual_upload_jobs WHERE id = $1::uuid LIMIT 1`,
    [jobId]
  ).catch(() => null);
  const canceled = res?.rows?.[0]?.status === 'CANCELED';
  cancelCheckCache.set(jobId, { at: Date.now(), canceled });
  return canceled;
}

async function uploadSliceWithRetry(options: {
  bytes: Uint8Array;
  mime: string;
  width: number;
  height: number;
  userId: string;
  workId: string;
}): Promise<StagedUploadedMediaItem> {
  return await withGlobalUploadSlot(async () => {
    for (let attempt = 1; attempt <= MAX_RATE_LIMIT_RETRIES; attempt++) {
      try {
        return await uploadBatchPageToTelegram({
          bytes: options.bytes,
          mime: options.mime,
          width: options.width,
          height: options.height,
          purpose: 'staff_manual',
          userId: options.userId,
          workId: options.workId,
        });
      } catch (err) {
        const retryAfterSec =
          err instanceof RateLimitError
            ? Number((err as any).retryAfter || 10)
            : /429|RateLimit/i.test((err as Error)?.message || '')
              ? 10
              : 0;
        if (retryAfterSec > 0 && attempt < MAX_RATE_LIMIT_RETRIES) {
          const waitMs = Math.min(35_000, Math.max(2_000, retryAfterSec * 1000)) + Math.floor(Math.random() * 600);
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
        throw err;
      }
    }
    throw new Error('Falha ao enviar página após múltiplas tentativas.');
  });
}

async function cleanupOrphanMediaIds(mediaIds: string[]): Promise<void> {
  if (!mediaIds.length) return;
  await executePostgresSql(`DELETE FROM public.media_locations WHERE media_id = ANY($1::uuid[])`, [mediaIds]).catch(() => {});
  await executePostgresSql(`DELETE FROM public.media_records WHERE id = ANY($1::uuid[])`, [mediaIds]).catch(() => {});
  await executePostgresSql(`DELETE FROM public.media WHERE id = ANY($1::uuid[])`, [mediaIds]).catch(() => {});
}

async function runJob(job: ManualJobRow): Promise<void> {
  let loader: Awaited<ReturnType<typeof openStagedZipLoader>> | null = null;
  try {
    const workCheck = await executePostgresSql<{ ok: boolean }>(
      `SELECT (cover_id IS NOT NULL AND length(trim(synopsis)) > 0) AS ok
       FROM public.works WHERE id = $1::uuid LIMIT 1`,
      [job.work_id]
    );
    if (!workCheck.rows?.[0]?.ok) {
      await executePostgresSql(
        `UPDATE public.manual_upload_jobs
         SET status = 'FAILED', error_message = $2, finished_at = now(), updated_at = now()
         WHERE id = $1`,
        [job.id, 'Preencha a capa e a sinopse da obra antes de publicar capítulos.']
      );
      return;
    }

    if (!job.staging_path) {
      throw new Error('Diretório temporário do lote não encontrado.');
    }

    const planJsonPath = path.join(job.staging_path, 'plan.json');
    const sourceZipPath = path.join(job.staging_path, 'source.zip');
    const planMapRaw = JSON.parse(await fsp.readFile(planJsonPath, 'utf8')) as StagedChapterPlanFile[];
    const planByChapterId = new Map(planMapRaw.map((item) => [item.chapterRowId, item]));

    const chRes = await executePostgresSql<{
      id: string;
      source_label: string;
      display_number: string | null;
      canonical_chapter_key: string | null;
      chapter_order_key: string | null;
      chapter_kind: 'chapter' | 'special';
      title: string;
      action: 'publish' | 'replace' | 'skip' | 'conflict';
      existing_chapter_id: string | null;
      status: string;
    }>(
      `SELECT id, source_label, display_number, canonical_chapter_key, chapter_order_key,
              chapter_kind, title, action, existing_chapter_id, status
       FROM public.manual_upload_job_chapters
       WHERE job_id = $1::uuid AND status = 'PENDING'
       ORDER BY sort_index ASC`,
      [job.id]
    );

    loader = await openStagedZipLoader(sourceZipPath);
    const chapters = chRes.rows || [];

    await runPool(chapters, CHAPTER_CONCURRENCY, async (ch) => {
      if (await isJobCanceled(job.id)) {
        await executePostgresSql(
          `UPDATE public.manual_upload_job_chapters SET status = 'CANCELED', finished_at = now(), updated_at = now() WHERE id = $1`,
          [ch.id]
        );
        return;
      }

      if (ch.action === 'skip' || ch.action === 'conflict') {
        await executePostgresSql(
          `UPDATE public.manual_upload_job_chapters SET status = 'SKIPPED', finished_at = now(), updated_at = now() WHERE id = $1`,
          [ch.id]
        );
        await executePostgresSql(
          `UPDATE public.manual_upload_jobs
           SET processed_chapters = processed_chapters + 1, skipped_chapters = skipped_chapters + 1, updated_at = now()
           WHERE id = $1`,
          [job.id]
        );
        return;
      }

      await executePostgresSql(
        `UPDATE public.manual_upload_job_chapters SET status = 'PROCESSING', started_at = now(), updated_at = now() WHERE id = $1`,
        [ch.id]
      );

      const staged = planByChapterId.get(ch.id);
      if (!staged || !staged.pages.length || !ch.canonical_chapter_key || !ch.chapter_order_key || !ch.display_number) {
        await executePostgresSql(
          `UPDATE public.manual_upload_job_chapters
           SET status = 'FAILED', error_message = 'Metadados ou páginas do capítulo ausentes.', finished_at = now(), updated_at = now()
           WHERE id = $1`,
          [ch.id]
        );
        await executePostgresSql(
          `UPDATE public.manual_upload_jobs
           SET processed_chapters = processed_chapters + 1, failed_chapters = failed_chapters + 1, updated_at = now()
           WHERE id = $1`,
          [job.id]
        );
        return;
      }

      const uploadedItems: StagedUploadedMediaItem[] = [];
      let stream: Awaited<ReturnType<NonNullable<typeof loader>['openChapterStream']>> | null = null;
      try {
        stream = await loader!.openChapterStream(staged.outerEntry, staged.pages);
        const perPageSlices: StagedUploadedMediaItem[][] = Array.from({ length: stream.length }, () => []);

        let chConvertedWebp = 0;
        let chOriginalBytes = 0;
        let chFinalBytes = 0;
        let completedPages = 0;
        let lastReportedPages = 0;

        await runPool(
          Array.from({ length: stream.length }, (_, idx) => idx),
          PAGE_CONCURRENCY,
          async (idx) => {
            if (await isJobCanceled(job.id)) {
              throw new Error('JOB_CANCELED');
            }
            const raw = await stream!.readPage(idx);
            const webpResult = await ensureChapterPageWebp(raw.bytes);
            chOriginalBytes += webpResult.originalBytes;
            chFinalBytes += webpResult.finalBytes;
            if (webpResult.converted) chConvertedWebp += webpResult.pages.length;

            const sliceItems: StagedUploadedMediaItem[] = [];
            for (const slice of webpResult.pages) {
              const stored = await uploadSliceWithRetry({
                bytes: slice.bytes,
                mime: slice.mime,
                width: slice.width,
                height: slice.height,
                userId: job.created_by,
                workId: job.work_id
              });
              sliceItems.push(stored);
              uploadedItems.push(stored);
            }
            perPageSlices[idx] = sliceItems;

            completedPages += 1;
            if (completedPages - lastReportedPages >= 8 || completedPages === stream!.length) {
              lastReportedPages = completedPages;
              await executePostgresSql(
                `UPDATE public.manual_upload_job_chapters SET processed_pages = GREATEST(processed_pages, $2), updated_at = now() WHERE id = $1`,
                [ch.id, completedPages]
              ).catch(() => {});
            }
          }
        );

        const orderedItems = perPageSlices.flat();
        const orderedMediaIds = orderedItems.map((i) => i.id);
        if (!orderedMediaIds.length) {
          throw new Error('Nenhuma página convertida para o capítulo.');
        }

        const outcome = await withPostgresTransaction(undefined, async (client) => {
          const curRes = await client.query(
            `SELECT c.id, c.published_at,
                    COALESCE((SELECT COUNT(*)::int FROM public.pages p WHERE p.chapter_id = c.id), 0) AS page_count
             FROM public.chapters c
             WHERE c.work_id = $1 AND c.canonical_chapter_key = $2
             FOR UPDATE`,
            [job.work_id, ch.canonical_chapter_key]
          );
          const cur = curRes.rows?.[0] as { id: string; published_at: string | null; page_count: number } | undefined;

          if (cur && (cur.published_at || Number(cur.page_count) > 0)) {
            if (ch.action !== 'replace' && job.conflict_mode !== 'replace') {
              return { status: 'skipped' as const, chapterId: cur.id };
            }
            const prevPages = await client.query(
              `SELECT ARRAY(SELECT media_id::text FROM public.pages WHERE chapter_id = $1 ORDER BY position) AS pages`,
              [cur.id]
            );
            await commitBatchChapterMedia(
              client,
              orderedItems.map((it) => ({ ...it, chapterId: cur.id }))
            );
            await client.query(`DELETE FROM public.pages WHERE chapter_id = $1`, [cur.id]);
            await client.query(
              `INSERT INTO public.pages (chapter_id, position, media_id, width, height)
               SELECT $1, p.ord::integer, p.media_id, p.width, p.height
               FROM unnest($2::uuid[], $3::int[], $4::int[]) WITH ORDINALITY p(media_id, width, height, ord)`,
              [
                cur.id,
                orderedItems.map((i) => i.id),
                orderedItems.map((i) => i.width),
                orderedItems.map((i) => i.height)
              ]
            );
            await client.query(
              `UPDATE public.chapters SET published_at = COALESCE(published_at, now()) WHERE id = $1`,
              [cur.id]
            );
            await client.query(
              `INSERT INTO public.audit_log (actor_id, action, target_id, metadata) VALUES ($1, 'replace_pages', $2, $3::jsonb)`,
              [
                job.created_by,
                cur.id,
                JSON.stringify({
                  source: 'manual_batch_worker',
                  job_id: job.id,
                  changes: { pages: { before: prevPages.rows?.[0]?.pages || [], after: orderedMediaIds } }
                })
              ]
            );
            await client.query(
              `UPDATE public.manual_upload_job_chapters
               SET status = 'DONE', processed_pages = $3, result_chapter_id = $2, finished_at = now(), updated_at = now()
               WHERE id = $1`,
              [ch.id, cur.id, orderedItems.length]
            );
            await client.query(
              `UPDATE public.manual_upload_jobs
               SET processed_chapters = processed_chapters + 1,
                   replaced_chapters = replaced_chapters + 1,
                   processed_pages = processed_pages + $2,
                   converted_webp_pages = converted_webp_pages + $3,
                   original_bytes = original_bytes + $4,
                   final_bytes = final_bytes + $5,
                   updated_at = now()
               WHERE id = $1`,
              [job.id, orderedMediaIds.length, chConvertedWebp, chOriginalBytes, chFinalBytes]
            );
            return { status: 'replaced' as const, chapterId: cur.id };
          }

          const targetChapterId = cur?.id || crypto.randomUUID();
          const numericLegacy =
            ch.chapter_kind === 'chapter' && /^[0-9]+(\.[0-9]+)?$/.test(ch.display_number!)
              ? ch.display_number!
              : null;

          await client.query(
            `INSERT INTO public.chapters
               (id, work_id, number, display_number, canonical_chapter_key, chapter_order_key, chapter_kind, edition, language, title, published_at)
             VALUES ($1, $2, $3::numeric, $4, $5, $6, $7, 'default', 'pt-BR', $8, now())
             ON CONFLICT (id) DO UPDATE
             SET number = EXCLUDED.number,
                 display_number = EXCLUDED.display_number,
                 canonical_chapter_key = EXCLUDED.canonical_chapter_key,
                 chapter_order_key = EXCLUDED.chapter_order_key,
                 chapter_kind = EXCLUDED.chapter_kind,
                 title = EXCLUDED.title,
                 published_at = COALESCE(public.chapters.published_at, now())`,
            [
              targetChapterId,
              job.work_id,
              numericLegacy,
              ch.display_number,
              ch.canonical_chapter_key,
              ch.chapter_order_key,
              ch.chapter_kind,
              ch.title || ''
            ]
          );

          await commitBatchChapterMedia(
            client,
            orderedItems.map((it) => ({ ...it, chapterId: targetChapterId }))
          );
          await client.query(`DELETE FROM public.pages WHERE chapter_id = $1`, [targetChapterId]);
          await client.query(
            `INSERT INTO public.pages (chapter_id, position, media_id, width, height)
             SELECT $1, p.ord::integer, p.media_id, p.width, p.height
             FROM unnest($2::uuid[], $3::int[], $4::int[]) WITH ORDINALITY p(media_id, width, height, ord)`,
            [
              targetChapterId,
              orderedItems.map((i) => i.id),
              orderedItems.map((i) => i.width),
              orderedItems.map((i) => i.height)
            ]
          );
          await client.query(
            `INSERT INTO public.chapter_scans (chapter_id, scan_id)
             SELECT $1, scan_id FROM public.work_scans WHERE work_id = $2 ON CONFLICT DO NOTHING`,
            [targetChapterId, job.work_id]
          );
          await client.query(
            `INSERT INTO public.audit_log (actor_id, action, target_id, metadata) VALUES ($1, 'publish', $2, $3::jsonb)`,
            [
              job.created_by,
              targetChapterId,
              JSON.stringify({ source: 'manual_batch_worker', job_id: job.id, work_id: job.work_id, pages: orderedMediaIds.length })
            ]
          );
          await client.query(
            `UPDATE public.manual_upload_job_chapters
             SET status = 'DONE', processed_pages = $3, result_chapter_id = $2, finished_at = now(), updated_at = now()
             WHERE id = $1`,
            [ch.id, targetChapterId, orderedItems.length]
          );
          await client.query(
            `UPDATE public.manual_upload_jobs
             SET processed_chapters = processed_chapters + 1,
                 published_chapters = published_chapters + 1,
                 processed_pages = processed_pages + $2,
                 converted_webp_pages = converted_webp_pages + $3,
                 original_bytes = original_bytes + $4,
                 final_bytes = final_bytes + $5,
                 updated_at = now()
             WHERE id = $1`,
            [job.id, orderedMediaIds.length, chConvertedWebp, chOriginalBytes, chFinalBytes]
          );
          return { status: 'published' as const, chapterId: targetChapterId };
        });

        if (outcome.status === 'skipped') {
          await Promise.allSettled(
            uploadedItems.map((it) => deleteTelegramObject(it.botReference, it.chatId, it.messageId))
          );
          await executePostgresSql(
            `UPDATE public.manual_upload_job_chapters
             SET status = 'SKIPPED', result_chapter_id = $2, finished_at = now(), updated_at = now()
             WHERE id = $1`,
            [ch.id, outcome.chapterId]
          );
          await executePostgresSql(
            `UPDATE public.manual_upload_jobs
             SET processed_chapters = processed_chapters + 1, skipped_chapters = skipped_chapters + 1, updated_at = now()
             WHERE id = $1`,
            [job.id]
          );
        }
      } catch (err) {
        await Promise.allSettled(
          uploadedItems.map((it) => deleteTelegramObject(it.botReference, it.chatId, it.messageId))
        );
        await cleanupOrphanMediaIds(uploadedItems.map((i) => i.id));
        const rawMsg = (err as Error)?.message || '';
        if (rawMsg === 'JOB_CANCELED') {
          await executePostgresSql(
            `UPDATE public.manual_upload_job_chapters SET status = 'CANCELED', finished_at = now(), updated_at = now() WHERE id = $1`,
            [ch.id]
          );
          return;
        }
        console.error('MANUAL_UPLOAD_CHAPTER_ERROR', ch.id, rawMsg);
        await executePostgresSql(
          `UPDATE public.manual_upload_job_chapters
           SET status = 'FAILED', error_message = $2, finished_at = now(), updated_at = now()
           WHERE id = $1`,
          [ch.id, sanitizeWorkerError(err, 'Erro interno ao processar capítulo.')]
        );
        await executePostgresSql(
          `UPDATE public.manual_upload_jobs
           SET processed_chapters = processed_chapters + 1, failed_chapters = failed_chapters + 1, updated_at = now()
           WHERE id = $1`,
          [job.id]
        );
      } finally {
        if (stream) await stream.close().catch(() => {});
      }
    });

    const summaryRes = await executePostgresSql<{
      status: string;
      failed_chapters: number;
      published_chapters: number;
      replaced_chapters: number;
    }>(
      `SELECT status, failed_chapters, published_chapters, replaced_chapters
       FROM public.manual_upload_jobs WHERE id = $1::uuid`,
      [job.id]
    );
    const summary = summaryRes.rows?.[0];
    const finalStatus =
      summary?.status === 'CANCELED'
        ? 'CANCELED'
        : Number(summary?.failed_chapters || 0) > 0 &&
            Number(summary?.published_chapters || 0) + Number(summary?.replaced_chapters || 0) === 0
          ? 'FAILED'
          : Number(summary?.failed_chapters || 0) > 0
            ? 'COMPLETED_WITH_ERRORS'
            : 'COMPLETED';

    if (Number(summary?.published_chapters || 0) + Number(summary?.replaced_chapters || 0) > 0) {
      await executePostgresSql(
        `UPDATE public.works SET published = true, updated_at = now() WHERE id = $1::uuid`,
        [job.work_id]
      ).catch(() => {});
      if (Number(summary?.published_chapters || 0) > 0) {
        const pubCnt = Number(summary?.published_chapters || 0);
        await executePostgresSql(
          `INSERT INTO public.notifications (user_id, kind, body, href, dedupe_key)
           SELECT l.user_id, 'chapter',
                  w.title || ': ' || $2::int || CASE WHEN $2::int = 1 THEN ' novo capítulo disponível.' ELSE ' novos capítulos disponíveis.' END,
                  '/obra/' || w.slug,
                  'batch:' || $3::text
           FROM public.library l JOIN public.works w ON w.id = l.work_id
           WHERE l.work_id = $1::uuid AND l.following
           ON CONFLICT DO NOTHING`,
          [job.work_id, pubCnt, job.id]
        ).catch(() => {});
      }
    }

    await flushPendingShardStats().catch(() => {});
    await executePostgresSql(
      `UPDATE public.manual_upload_jobs
       SET status = $2, finished_at = now(), updated_at = now()
       WHERE id = $1 AND status <> 'CANCELED'`,
      [job.id, finalStatus]
    );
    cancelCheckCache.delete(job.id);
    invalidateHomePublicCache();
    invalidateLancamentosCache();
    invalidateObraAuxCache(job.work_id);
  } catch (fatal) {
    console.error('MANUAL_UPLOAD_JOB_ERROR', job.id, (fatal as Error)?.message || fatal);
    await executePostgresSql(
      `UPDATE public.manual_upload_jobs
       SET status = 'FAILED', error_message = $2, finished_at = now(), updated_at = now()
       WHERE id = $1 AND status <> 'CANCELED'`,
      [job.id, sanitizeWorkerError(fatal, 'Falha inesperada no processamento do lote.')]
    ).catch(() => {});
  } finally {
    if (loader) await loader.close();
    releaseStorageBudget(`manual-job:${job.id}`);
    await cleanupJobStagingDir(job.staging_path);
  }
}
