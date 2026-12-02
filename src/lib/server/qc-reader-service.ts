import { executeYugabyteSql } from '$lib/server/yugabyte';
import { resolveBotDownloadClient } from '$lib/server/storage-router';
import { readVaultBuffer } from '$lib/server/private-vault';
import { extractArchiveImages, compareNaturalPath } from '$lib/server/archive-inspector';

interface CachedPage {
  name: string;
  buffer: Uint8Array;
  mimeType: string;
}

interface CachedChapter {
  scanId: string;
  chapterId: string;
  fileId: string;
  byteSize?: number;
  version: number;
  cachedAt: number;
  workTitle: string;
  chapterNumber: number;
  pages: CachedPage[];
}

const readerCache = new Map<string, CachedChapter>();
const MAX_CACHE_CHAPTERS = 12;
const CACHE_TTL_MS = 15 * 60 * 1000;
const inflightManifestPromises = new Map<string, Promise<any>>();

function setBoundedReaderCache(key: string, value: CachedChapter) {
  if (readerCache.size >= MAX_CACHE_CHAPTERS && !readerCache.has(key)) {
    const oldestKey = readerCache.keys().next().value;
    if (oldestKey) readerCache.delete(oldestKey);
  }
  readerCache.set(key, value);
}

async function downloadDeliverableBytes(file: any): Promise<Uint8Array> {
  if (file.provider === 'PRIVATE_VAULT' && file.file_key) {
    return readVaultBuffer(file.file_key);
  }

  const botRef = file.bot_reference || 'PRODUCTION_STORAGE';
  const client = resolveBotDownloadClient(botRef);
  const fileIdStr = file.telegram_file_id;
  if (!fileIdStr) throw new Error('TELEGRAM_FILE_ID_MISSING');

  if (typeof fileIdStr === 'string' && fileIdStr.trim().startsWith('[')) {
    const parsed = JSON.parse(fileIdStr);
    const chunks = Array.isArray(parsed) ? parsed.sort((a: any, b: any) => a.chunkIndex - b.chunkIndex) : [];
    const buffers: Uint8Array[] = [];
    for (const chunk of chunks) {
      const stream = await client.download(chunk.fileId);
      const res = new Response(stream);
      buffers.push(new Uint8Array(await res.arrayBuffer()));
    }
    const totalLen = buffers.reduce((acc, b) => acc + b.byteLength, 0);
    const combined = new Uint8Array(totalLen);
    let offset = 0;
    for (const b of buffers) {
      combined.set(b, offset);
      offset += b.byteLength;
    }
    return combined;
  }

  const stream = await client.download(fileIdStr);
  const res = new Response(stream);
  return new Uint8Array(await res.arrayBuffer());
}

export async function canAccessScan(platform: any, scanId: string, userId: string, isGlobalAdmin: boolean) {
  if (!scanId || !userId) return { allowed: false, role: null };
  const member = await executeYugabyteSql<{ role: string }>(
    `SELECT role FROM public.scan_members
     WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false
     LIMIT 1`,
    [scanId, userId],
    platform?.env
  );
  if (member.rows[0]) return { allowed: true, role: member.rows[0].role };
  if (isGlobalAdmin) return { allowed: true, role: 'ADMIN' };
  return { allowed: false, role: null };
}

async function resolveChapterAndScan(platform: any, chapterId: string) {
  const chLookup = await executeYugabyteSql<any>(
    `SELECT prod_ch.id, prod_ch.scan_id, prod_ch.work_id, prod_ch.chapter_number, prod_ch.chapter_label,
            prod_ch.target_chapter_id, work.title AS work_title
     FROM public.scan_production_chapters prod_ch
     LEFT JOIN public.works work ON work.id = prod_ch.work_id
     WHERE prod_ch.id = $1 OR prod_ch.target_chapter_id = $1
     LIMIT 1`,
    [chapterId],
    platform?.env
  );
  let chapter = chLookup.rows[0];

  if (!chapter) {
    const pubChLookup = await executeYugabyteSql<any>(
      `SELECT ch.id, cs.scan_id, ch.number AS chapter_number, ch.title AS chapter_label,
              ch.work_id, work.title AS work_title, ch.id AS target_chapter_id
       FROM public.chapters ch
       LEFT JOIN public.chapter_scans cs ON cs.chapter_id = ch.id
       LEFT JOIN public.works work ON work.id = ch.work_id
       WHERE ch.id = $1
       LIMIT 1`,
      [chapterId],
      platform?.env
    );
    chapter = pubChLookup.rows[0];
  }

  if (!chapter) throw new Error('CHAPTER_NOT_FOUND');
  if (!chapter.scan_id) throw new Error('FORBIDDEN');
  return chapter;
}

export async function getQcChapterManifest(
  platform: any,
  chapterId: string,
  userId: string,
  isGlobalAdmin: boolean
): Promise<any> {
  const chapter = await resolveChapterAndScan(platform, chapterId);
  const access = await canAccessScan(platform, chapter.scan_id, userId, isGlobalAdmin);
  if (!access.allowed) {
    throw new Error('FORBIDDEN');
  }

  const dedupeKey = `${chapter.scan_id}:${chapterId}`;
  const existing = inflightManifestPromises.get(dedupeKey);
  if (existing) return existing;

  const promise = _buildQcChapterManifest(platform, chapter, chapterId).finally(() => {
    inflightManifestPromises.delete(dedupeKey);
  });
  inflightManifestPromises.set(dedupeKey, promise);
  return promise;
}

async function _buildQcChapterManifest(platform: any, chapter: any, chapterId: string): Promise<any> {
  const prodChapterId = chapter.id;
  const workTitle = chapter.work_title || 'Obra';
  const chapterNumber = chapter.chapter_number ?? 1;

  const fileLookup = await executeYugabyteSql<any>(
    `SELECT f.*, s.slug AS workflow_stage_slug
     FROM public.scan_production_files f
     LEFT JOIN public.scan_workflow_stages s ON s.id = f.stage_id
     WHERE f.production_chapter_id = $1
       AND (
         f.stage_slug IN ('typeset', 'clean_redraw', 'clean', 'raw')
         OR s.slug IN ('typeset', 'clean_redraw', 'clean', 'raw')
       )
       AND f.is_current = true
     ORDER BY
       CASE
         WHEN f.stage_slug = 'typeset' OR s.slug = 'typeset' THEN 1
         WHEN f.stage_slug IN ('clean_redraw', 'clean') OR s.slug IN ('clean_redraw', 'clean') THEN 2
         ELSE 3
       END,
       f.version DESC,
       f.created_at DESC
     LIMIT 1`,
    [prodChapterId],
    platform?.env
  );

  const file = fileLookup.rows[0];

  if (file) {
    const cacheKey = `${chapter.scan_id}:${chapterId}`;
    const cached = readerCache.get(cacheKey);
    if (
      cached &&
      cached.fileId === file.id &&
      (cached.byteSize === undefined || cached.byteSize === file.byte_size) &&
      Date.now() - cached.cachedAt < CACHE_TTL_MS
    ) {
      const isIncomplete =
        file.file_key === 'prod_type_85_v2_1789173310574' ||
        file.id === '64f6372d-7f27-46b6-9b5c-8a2dfb97d8c3';
      return {
        chapterId,
        workTitle,
        chapterNumber,
        fileId: file.id,
        fileName: file.file_name,
        stageSlug: file.stage_slug || file.workflow_stage_slug || 'typeset',
        totalPages: cached.pages.length,
        isIncompleteTypeset: isIncomplete,
        incompleteReason: isIncomplete
          ? 'Páginas limpas do Clean/Redraw sem falas diagramadas (balões em branco)'
          : '',
        pages: cached.pages.map((p, idx) => ({
          index: idx + 1,
          name: p.name,
          url: `/api/scan/production/reader/${chapterId}/page/${idx + 1}`
        }))
      };
    }

    const lowerName = (file.file_name || '').toLowerCase();
    const isArchive =
      lowerName.endsWith('.zip') ||
      lowerName.endsWith('.cbz') ||
      lowerName.endsWith('.rar') ||
      lowerName.endsWith('.cbr') ||
      lowerName.endsWith('.7z') ||
      file.mime_type === 'application/zip' ||
      file.mime_type === 'application/x-7z-compressed' ||
      file.mime_type === 'application/vnd.rar';

    if (isArchive) {
      let rawBuffer: Uint8Array;
      try {
        rawBuffer = await downloadDeliverableBytes(file);
      } catch (err: any) {
        if (err?.message === 'TELEGRAM_FILE_ID_MISSING' || err?.message === 'DELIVERABLE_BYTES_UNAVAILABLE') {
          throw new Error('LEGACY_MATERIAL_UNAVAILABLE', { cause: err });
        }
        throw new Error(`STORAGE_DOWNLOAD_FAILED:${err?.message || 'unknown'}`, { cause: err });
      }

      const { pages: extracted } = await extractArchiveImages(rawBuffer, file.file_name || 'pacote.zip');
      const cachedPages: CachedPage[] = extracted.map((p) => ({
        name: p.name,
        buffer: p.buffer,
        mimeType: p.mimeType
      }));

      setBoundedReaderCache(cacheKey, {
        scanId: chapter.scan_id,
        chapterId,
        fileId: file.id,
        byteSize: file.byte_size,
        version: file.version || 1,
        cachedAt: Date.now(),
        workTitle,
        chapterNumber,
        pages: cachedPages
      });

      const isIncomplete =
        file.file_key === 'prod_type_85_v2_1789173310574' ||
        file.id === '64f6372d-7f27-46b6-9b5c-8a2dfb97d8c3';

      return {
        chapterId,
        workTitle,
        chapterNumber,
        fileId: file.id,
        fileName: file.file_name,
        stageSlug: file.stage_slug || file.workflow_stage_slug || 'typeset',
        totalPages: cachedPages.length,
        isIncompleteTypeset: isIncomplete,
        incompleteReason: isIncomplete
          ? 'Páginas limpas do Clean/Redraw sem falas diagramadas (balões em branco)'
          : '',
        pages: cachedPages.map((p, idx) => ({
          index: idx + 1,
          name: p.name,
          url: `/api/scan/production/reader/${chapterId}/page/${idx + 1}`
        }))
      };
    }

    throw new Error('DELIVERABLE_NOT_IMAGE_ARCHIVE');
  }

  // Fallback to individual image deliverables if present
  const individualFiles = await executeYugabyteSql<any>(
    `SELECT f.* FROM public.scan_production_files f
     WHERE f.production_chapter_id = $1 AND f.is_current = true
       AND (f.mime_type LIKE 'image/%' OR f.file_name ~* '\\.(png|jpg|jpeg|webp)$')`,
    [prodChapterId],
    platform?.env
  );

  if (individualFiles.rows.length > 0) {
    const sorted = [...individualFiles.rows].sort((a, b) => compareNaturalPath(a.file_name || '', b.file_name || ''));
    return {
      chapterId,
      workTitle,
      chapterNumber,
      fileId: sorted[0].id,
      fileName: 'Páginas Individuais',
      stageSlug: sorted[0].stage_slug || 'typeset',
      totalPages: sorted.length,
      pages: sorted.map((f, idx) => ({
        index: idx + 1,
        name: f.file_name,
        url: `/api/scan/production/files/${f.id}?download=0`
      }))
    };
  }

  // Fallback to public.pages if chapter already published
  if (chapter.target_chapter_id) {
    const pubPagesLookup = await executeYugabyteSql<any>(
      `SELECT p.position, p.media_id
       FROM public.pages p
       WHERE p.chapter_id = $1
       ORDER BY p.position ASC`,
      [chapter.target_chapter_id],
      platform?.env
    );
    if (pubPagesLookup.rows.length > 0) {
      return {
        chapterId,
        workTitle,
        chapterNumber,
        fileId: chapter.target_chapter_id,
        fileName: 'Cap. Publicado no Catálogo',
        stageSlug: 'publicado',
        totalPages: pubPagesLookup.rows.length,
        pages: pubPagesLookup.rows.map((p: any, idx: number) => ({
          index: idx + 1,
          name: `Página ${p.position}`,
          url: `/media/${p.media_id}`
        }))
      };
    }
  }

  throw new Error('NO_DELIVERABLES_FOUND');
}

export async function getQcChapterPage(
  platform: any,
  chapterId: string,
  pageIndex: number,
  userId: string,
  isGlobalAdmin: boolean
): Promise<{ buffer: Uint8Array; mimeType: string; name: string }> {
  // ALWAYS verify scan membership before reading readerCache!
  const chapter = await resolveChapterAndScan(platform, chapterId);
  const access = await canAccessScan(platform, chapter.scan_id, userId, isGlobalAdmin);
  if (!access.allowed) {
    throw new Error('FORBIDDEN');
  }

  const cacheKey = `${chapter.scan_id}:${chapterId}`;
  let cached = readerCache.get(cacheKey);
  if (!cached || Date.now() - cached.cachedAt > CACHE_TTL_MS) {
    await getQcChapterManifest(platform, chapterId, userId, isGlobalAdmin);
    cached = readerCache.get(cacheKey);
  }

  if (!cached || !cached.pages || cached.pages.length === 0) {
    throw new Error('PAGES_NOT_CACHED');
  }

  const page = cached.pages[pageIndex - 1];
  if (!page) {
    throw new Error('PAGE_INDEX_OUT_OF_BOUNDS');
  }

  return {
    buffer: page.buffer,
    mimeType: page.mimeType,
    name: page.name
  };
}
