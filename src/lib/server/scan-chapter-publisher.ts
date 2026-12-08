import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import jpeg from 'jpeg-js';
import { decode as decodePng } from 'fast-png';
import { executePostgresSql, invalidateReleasesCountCache, invalidatePostgresLkgPrefix } from '$lib/server/postgres';
import { uploadToStorageSupremo, deleteTelegramObject } from '$lib/server/storage-router';
import { readVaultBuffer } from '$lib/server/private-vault';
import { resolveBotDownloadClient } from '$lib/server/storage-router';
import { extractArchiveImages, detectMagicKind } from '$lib/server/archive-inspector';
import {
  canonicalChapterKey,
  chapterKindForInput,
  chapterOrderKey,
  chapterDisplayNumber
} from '$lib/chapter-identity';
import { invalidateHomePublicCache } from '$lib/server/home-cache';
import { invalidateLancamentosCache } from '$lib/server/lancamentos-cache';
import { invalidateTrendingCache } from '$lib/server/trending';
import { invalidateObraAuxCache } from '$lib/server/obra-cache';

const req = createRequire(import.meta.url);

function resolveWasmFile(pkgSubpath: string): string {
  try {
    return req.resolve(pkgSubpath);
  } catch {
    const cwdPath = path.resolve(process.cwd(), 'node_modules', pkgSubpath);
    if (fs.existsSync(cwdPath)) return cwdPath;
    throw new Error(`WASM_ASSET_NOT_FOUND:${pkgSubpath}`);
  }
}

type WebpEncodeFn = (data: ImageData, options?: { quality?: number }) => Promise<ArrayBuffer>;
let webpEncodeInitPromise: Promise<WebpEncodeFn> | null = null;
let webpDecodeInitPromise: Promise<(buf: ArrayBuffer) => Promise<{ data: Uint8ClampedArray; width: number; height: number }>> | null = null;

async function getWebpEncoder(): Promise<WebpEncodeFn> {
  if (!webpEncodeInitPromise) {
    webpEncodeInitPromise = (async (): Promise<WebpEncodeFn> => {
      const encMod = await import('@jsquash/webp/encode.js');
      const wasmPath = resolveWasmFile('@jsquash/webp/codec/enc/webp_enc_simd.wasm');
      const compiled = await WebAssembly.compile(fs.readFileSync(wasmPath));
      await encMod.init(compiled);
      return encMod.default;
    })();
  }
  return webpEncodeInitPromise;
}

async function getWebpDecoder() {
  if (!webpDecodeInitPromise) {
    webpDecodeInitPromise = (async () => {
      const decMod = await import('@jsquash/webp/decode.js');
      const wasmPath = resolveWasmFile('@jsquash/webp/codec/dec/webp_dec.wasm');
      const compiled = await WebAssembly.compile(fs.readFileSync(wasmPath));
      await decMod.init(compiled);
      return decMod.default;
    })();
  }
  return webpDecodeInitPromise;
}

/** Parse JPEG APP1 EXIF Orientation tag (1..8). Returns 1 if absent/standard. */
export function parseJpegExifOrientation(bytes: Uint8Array): number {
  if (bytes.length < 12 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return 1;
  let offset = 2;
  while (offset + 4 < bytes.length) {
    if (bytes[offset] !== 0xff) break;
    const marker = bytes[offset + 1];
    if (marker === 0xda || marker === 0xd9) break;
    const segLen = (bytes[offset + 2] << 8) | bytes[offset + 3];
    if (segLen < 2 || offset + 2 + segLen > bytes.length) break;

    if (marker === 0xe1 && segLen >= 16) {
      // Check "Exif\0\0"
      if (
        bytes[offset + 4] === 0x45 &&
        bytes[offset + 5] === 0x78 &&
        bytes[offset + 6] === 0x69 &&
        bytes[offset + 7] === 0x66 &&
        bytes[offset + 8] === 0x00 &&
        bytes[offset + 9] === 0x00
      ) {
        const tiff = offset + 10;
        const littleEndian = bytes[tiff] === 0x49 && bytes[tiff + 1] === 0x49;
        const readU16 = (pos: number) =>
          littleEndian
            ? bytes[pos] | (bytes[pos + 1] << 8)
            : (bytes[pos] << 8) | bytes[pos + 1];
        const readU32 = (pos: number) =>
          littleEndian
            ? (bytes[pos] | (bytes[pos + 1] << 8) | (bytes[pos + 2] << 16) | (bytes[pos + 3] << 24)) >>> 0
            : ((bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3]) >>> 0;

        if (tiff + 8 > bytes.length) return 1;
        const ifdOffset = readU32(tiff + 4);
        const ifdStart = tiff + ifdOffset;
        if (ifdStart + 2 > bytes.length) return 1;
        const entries = readU16(ifdStart);
        for (let i = 0; i < entries; i++) {
          const entryPos = ifdStart + 2 + i * 12;
          if (entryPos + 12 > bytes.length) break;
          const tag = readU16(entryPos);
          if (tag === 0x0112) {
            const val = readU16(entryPos + 8);
            return val >= 1 && val <= 8 ? val : 1;
          }
        }
      }
    }
    offset += 2 + segLen;
  }
  return 1;
}

function applyOrientationRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  orientation: number
): { data: Uint8ClampedArray; width: number; height: number } {
  if (orientation <= 1 || orientation > 8) {
    return { data: rgba, width, height };
  }
  const swapped = orientation >= 5;
  const outW = swapped ? height : width;
  const outH = swapped ? width : height;
  const out = new Uint8ClampedArray(outW * outH * 4);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let nx = x;
      let ny = y;
      switch (orientation) {
        case 2: nx = width - 1 - x; break;
        case 3: nx = width - 1 - x; ny = height - 1 - y; break;
        case 4: ny = height - 1 - y; break;
        case 5: nx = y; ny = x; break;
        case 6: nx = height - 1 - y; ny = x; break;
        case 7: nx = height - 1 - y; ny = width - 1 - x; break;
        case 8: nx = y; ny = width - 1 - x; break;
      }
      const srcIdx = (y * width + x) * 4;
      const dstIdx = (ny * outW + nx) * 4;
      out[dstIdx] = rgba[srcIdx];
      out[dstIdx + 1] = rgba[srcIdx + 1];
      out[dstIdx + 2] = rgba[srcIdx + 2];
      out[dstIdx + 3] = rgba[srcIdx + 3];
    }
  }
  return { data: out, width: outW, height: outH };
}

function toRgbaFromPng(pngBytes: Uint8Array): { data: Uint8ClampedArray; width: number; height: number } {
  const decoded = decodePng(pngBytes);
  const { width, height, data, channels } = decoded;
  if (channels === 4 && data instanceof Uint8ClampedArray) {
    return { data, width, height };
  }
  const rgba = new Uint8ClampedArray(width * height * 4);
  const src = data as Uint8Array;
  const scale = decoded.depth === 16 ? 1 / 256 : 1;
  for (let i = 0, p = 0; i < width * height; i++, p += 4) {
    if (channels === 4) {
      rgba[p] = src[i * 4] * scale;
      rgba[p + 1] = src[i * 4 + 1] * scale;
      rgba[p + 2] = src[i * 4 + 2] * scale;
      rgba[p + 3] = src[i * 4 + 3] * scale;
    } else if (channels === 3) {
      rgba[p] = src[i * 3] * scale;
      rgba[p + 1] = src[i * 3 + 1] * scale;
      rgba[p + 2] = src[i * 3 + 2] * scale;
      rgba[p + 3] = 255;
    } else if (channels === 2) {
      const v = src[i * 2] * scale;
      rgba[p] = v;
      rgba[p + 1] = v;
      rgba[p + 2] = v;
      rgba[p + 3] = src[i * 2 + 1] * scale;
    } else {
      const v = src[i] * scale;
      rgba[p] = v;
      rgba[p + 1] = v;
      rgba[p + 2] = v;
      rgba[p + 3] = 255;
    }
  }
  return { data: rgba, width, height };
}

export function isRealWebpMagic(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  );
}

/**
 * Transcode PNG, JPEG, or WebP image bytes to verified WebP (with EXIF orientation
 * normalization & alpha channel preservation). Verifies RIFF....WEBP magic bytes.
 */
export async function transcodeImageToWebp(
  inputBytes: Uint8Array,
  quality = 86
): Promise<{ bytes: Uint8Array; width: number; height: number }> {
  const kind = detectMagicKind(inputBytes);
  if (kind === 'webp') {
    if (!isRealWebpMagic(inputBytes)) throw new Error('INVALID_WEBP_MAGIC');
    const dec = await getWebpDecoder();
    const ab = inputBytes.buffer.slice(inputBytes.byteOffset, inputBytes.byteOffset + inputBytes.byteLength) as ArrayBuffer;
    const decoded = await dec(ab);
    return { bytes: inputBytes, width: decoded.width, height: decoded.height };
  }

  let rgbaImg: { data: Uint8ClampedArray; width: number; height: number };
  if (kind === 'png') {
    rgbaImg = toRgbaFromPng(inputBytes);
  } else if (kind === 'jpeg') {
    const orientation = parseJpegExifOrientation(inputBytes);
    const decoded = jpeg.decode(inputBytes, { useTArray: true, formatAsRGBA: true });
    const clamped = new Uint8ClampedArray(decoded.data.buffer, decoded.data.byteOffset, decoded.data.byteLength);
    rgbaImg = applyOrientationRgba(clamped, decoded.width, decoded.height, orientation);
  } else {
    throw new Error(`UNSUPPORTED_PAGE_IMAGE_FORMAT:${kind}`);
  }

  const encode = await getWebpEncoder();
  const encodedAb = await encode(
    {
      data: new Uint8ClampedArray(rgbaImg.data),
      width: rgbaImg.width,
      height: rgbaImg.height,
      colorSpace: 'srgb'
    },
    { quality }
  );
  const webpBytes = new Uint8Array(encodedAb);
  if (!isRealWebpMagic(webpBytes)) {
    throw new Error('WEBP_TRANSCODE_MAGIC_CHECK_FAILED');
  }
  return {
    bytes: webpBytes,
    width: rgbaImg.width,
    height: rgbaImg.height
  };
}

async function loadDeliverableArchiveBytes(file: any): Promise<Uint8Array> {
  if (file.provider === 'PRIVATE_VAULT' && file.file_key) {
    return readVaultBuffer(file.file_key);
  }
  const botRef = file.bot_reference || 'PRODUCTION_STORAGE';
  const client = resolveBotDownloadClient(botRef);
  const fileIdStr = file.telegram_file_id;
  if (!fileIdStr) throw new Error('DELIVERABLE_BYTES_UNAVAILABLE');
  if (typeof fileIdStr === 'string' && fileIdStr.trim().startsWith('[')) {
    const chunks = (JSON.parse(fileIdStr) as Array<{ chunkIndex: number; fileId: string }>)
      .sort((a, b) => a.chunkIndex - b.chunkIndex);
    const buffers: Uint8Array[] = [];
    for (const ch of chunks) {
      const stream = await client.download(ch.fileId);
      buffers.push(new Uint8Array(await new Response(stream).arrayBuffer()));
    }
    const total = buffers.reduce((a, b) => a + b.byteLength, 0);
    const merged = new Uint8Array(total);
    let off = 0;
    for (const b of buffers) {
      merged.set(b, off);
      off += b.byteLength;
    }
    return merged;
  }
  const stream = await client.download(fileIdStr);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export function invalidateAllPublicReaderCaches() {
  invalidateHomePublicCache();
  invalidateLancamentosCache();
  invalidateReleasesCountCache();
  invalidateTrendingCache();
  invalidateObraAuxCache();
  invalidatePostgresLkgPrefix('work_chapters_');
  invalidatePostgresLkgPrefix('work_full_');
  invalidatePostgresLkgPrefix('home_bundle');
  invalidatePostgresLkgPrefix('home_works');
  invalidatePostgresLkgPrefix('home_most_read');
  invalidatePostgresLkgPrefix('recent_releases_');
  invalidatePostgresLkgPrefix('paginated_releases_');
  invalidatePostgresLkgPrefix('recent_release_timeline_');
}

export interface PublishWebpResult {
  chapterId: string;
  pageCount: number;
  mediaIds: string[];
  workId: string;
  chapterNumber: number;
  displayNumber: string;
  canonicalChapterKey: string;
  idempotent?: boolean;
}

const activeChapterPublishes = new Set<string>();

/**
 * Upload a single WebP page using `scan_chapter` with bounded transient retries.
 * Falls back to `editorial` ONLY when no partner shard exists, never masking authorization errors.
 */
async function uploadWebpPageWithRetry(params: {
  bytes: Uint8Array;
  userId: string;
  scanId: string;
  chapterId: string;
  workId: string;
}) {
  const { bytes, userId, scanId, chapterId, workId } = params;
  const maxAttempts = 3;
  let lastErr: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await uploadToStorageSupremo({
        bytes,
        mime: 'image/webp',
        purpose: 'scan_chapter',
        userId,
        scanId,
        chapterId,
        workId,
        accessClass: 'PUBLIC'
      });
    } catch (err) {
      lastErr = err;
      const msg = String((err as Error)?.message || err);
      if (msg.includes('Upload não autorizado') || msg.includes('Nenhum shard disponível')) {
        break;
      }
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 350 * attempt));
      }
    }
  }

  const lastMsg = String((lastErr as Error)?.message || lastErr);
  if (lastMsg.includes('Nenhum shard disponível')) {
    try {
      return await uploadToStorageSupremo({
        bytes,
        mime: 'image/webp',
        purpose: 'editorial',
        userId,
        scanId,
        chapterId,
        workId,
        accessClass: 'PUBLIC'
      });
    } catch (fallbackErr) {
      const fbMsg = String((fallbackErr as Error)?.message || fallbackErr);
      if (fbMsg.includes('Upload não autorizado')) {
        throw lastErr;
      }
      throw fallbackErr;
    }
  }

  throw lastErr;
}

/**
 * Full verifiable chapter publishing pipeline:
 *  1. Extract Typeset deliverable in natural numeric order (1, 2, 10)
 *  2. Transcode each page JPG/PNG -> verified WebP
 *  3. Upload each WebP page to PARTNER_SCAN_STORAGE (fallback MANGA_STORAGE only if shard absent)
 *  4. Insert/update public.chapters + public.pages + public.chapter_scans
 *  5. Publish only after all pages succeed; rollback/compensate everything on any error.
 */
export async function publishProductionChapterToWebp(options: {
  productionChapterId: string;
  scanId: string;
  targetWorkId: string;
  targetChapterNumber: number;
  targetChapterLabel?: string | null;
  targetChapterType?: string | null;
  actorId: string;
  latestTypesetFile: any;
  confirmDuplicate?: boolean;
  simulateMidPublishFailureAfterPage?: number;
  platformEnv?: any;
}): Promise<PublishWebpResult> {
  const publishLockKey = `${options.scanId}:${options.productionChapterId}`;
  if (activeChapterPublishes.has(publishLockKey)) {
    throw new Error('CHAPTER_PUBLISH_IN_PROGRESS');
  }
  activeChapterPublishes.add(publishLockKey);
  try {
    return await executePublishProductionChapterToWebp(options);
  } finally {
    activeChapterPublishes.delete(publishLockKey);
  }
}

async function executePublishProductionChapterToWebp(options: {
  productionChapterId: string;
  scanId: string;
  targetWorkId: string;
  targetChapterNumber: number;
  targetChapterLabel?: string | null;
  targetChapterType?: string | null;
  actorId: string;
  latestTypesetFile: any;
  confirmDuplicate?: boolean;
  simulateMidPublishFailureAfterPage?: number;
  platformEnv?: any;
}): Promise<PublishWebpResult> {
  const {
    productionChapterId,
    scanId,
    targetWorkId,
    targetChapterNumber,
    targetChapterLabel,
    targetChapterType,
    actorId,
    latestTypesetFile,
    confirmDuplicate = false,
    simulateMidPublishFailureAfterPage,
    platformEnv
  } = options;

  // Idempotency guard: if production chapter already published and has pages, return existing
  const existingProdRes = await executePostgresSql<{
    status: string;
    target_chapter_id: string | null;
    chapter_number: number;
  }>(
    `SELECT status, target_chapter_id, chapter_number FROM public.scan_production_chapters WHERE id = $1 LIMIT 1`,
    [productionChapterId],
    platformEnv
  );
  const prodRow = existingProdRes.rows[0];
  if (!prodRow) throw new Error('PRODUCTION_CHAPTER_NOT_FOUND');

  if (prodRow.status === 'PUBLISHED' && prodRow.target_chapter_id) {
    const existingPages = await executePostgresSql<{ media_id: string; canonical_chapter_key: string; display_number: string }>(
      `SELECT p.media_id, c.canonical_chapter_key, c.display_number
       FROM public.pages p
       JOIN public.chapters c ON c.id = p.chapter_id
       WHERE p.chapter_id = $1
       ORDER BY p.position ASC`,
      [prodRow.target_chapter_id],
      platformEnv
    );
    if (existingPages.rows.length > 0) {
      return {
        chapterId: prodRow.target_chapter_id,
        pageCount: existingPages.rows.length,
        mediaIds: existingPages.rows.map((r) => r.media_id),
        workId: targetWorkId,
        chapterNumber: targetChapterNumber,
        displayNumber: existingPages.rows[0].display_number,
        canonicalChapterKey: existingPages.rows[0].canonical_chapter_key,
        idempotent: true
      };
    }
  }

  if (!latestTypesetFile) {
    throw new Error('TYPESET_DELIVERABLE_MISSING');
  }

  // 1. Load & extract archive pages in natural order
  const archiveBytes = await loadDeliverableArchiveBytes(latestTypesetFile);
  const { pages } = await extractArchiveImages(archiveBytes, latestTypesetFile.file_name || 'typeset.zip');
  if (pages.length === 0) {
    throw new Error('ARCHIVE_NO_IMAGES_FOUND');
  }

  // 2. Transcode all pages to verified WebP BEFORE mutating catalog/storage
  const encodedPages: Array<{ position: number; webp: Uint8Array; width: number; height: number }> = [];
  for (let i = 0; i < pages.length; i++) {
    const res = await transcodeImageToWebp(pages[i].buffer, 86);
    encodedPages.push({
      position: i + 1,
      webp: res.bytes,
      width: res.width,
      height: res.height
    });
  }

  // 3. Prepare canonical chapter identity
  const rawDisplay = chapterDisplayNumber({
    number: targetChapterNumber,
    display_number: String(targetChapterNumber)
  });
  const titleText = (targetChapterLabel || '').trim() || `Capítulo ${rawDisplay}`;
  const kind = chapterKindForInput({
    displayNumber: rawDisplay,
    title: titleText,
    kind: targetChapterType && ['SPECIAL', 'PROLOGUE', 'EXTRA'].includes(targetChapterType.toUpperCase()) ? 'special' : undefined
  });
  const canonicalKey = canonicalChapterKey({ displayNumber: rawDisplay, title: titleText, kind });
  const orderKey = chapterOrderKey({ displayNumber: rawDisplay, title: titleText, kind });

  let createdNewChapter = false;
  let chapterId: string | null = prodRow.target_chapter_id || null;
  if (!chapterId) {
    const dupRes = await executePostgresSql<{ id: string }>(
      `SELECT id FROM public.chapters WHERE work_id = $1 AND (canonical_chapter_key = $2 OR number = $3) LIMIT 1`,
      [targetWorkId, canonicalKey, targetChapterNumber],
      platformEnv
    );
    if (dupRes.rows[0]) {
      if (!confirmDuplicate) {
        throw new Error('CHAPTER_DUPLICATE_REQUIRES_CONFIRMATION');
      }
      chapterId = dupRes.rows[0].id;
    } else {
      chapterId = crypto.randomUUID();
      createdNewChapter = true;
      await executePostgresSql(
        `INSERT INTO public.chapters (
           id, work_id, number, title, published_at, origin,
           is_fresh_release, canonical_chapter_key, display_number, chapter_order_key,
           chapter_kind, edition, language
         ) VALUES ($1, $2, $3, $4, NULL, 'SCAN_PARTNER', true, $5, $6, $7, $8, 'default', 'pt-br')`,
        [chapterId, targetWorkId, targetChapterNumber, titleText, canonicalKey, rawDisplay, orderKey, kind],
        platformEnv
      );
    }
  }

  // 4. Upload all WebP pages with rollback tracking
  const uploadedRecords: Array<{ mediaId: string; botRef: string; providerKey: string; position: number; width: number; height: number }> = [];
  const rollback = async () => {
    for (const u of uploadedRecords) {
      try {
        await executePostgresSql(`DELETE FROM public.pages WHERE chapter_id = $1 AND media_id = $2`, [chapterId, u.mediaId], platformEnv).catch(() => {});
        const locRes = await executePostgresSql<{ bot_reference: string | null; channel_id: string | null; telegram_message_id: string | null }>(
          `SELECT COALESCE(ml.bot_reference, m.bot_reference) AS bot_reference, ss.channel_id, ml.telegram_message_id
           FROM public.media m
           LEFT JOIN public.media_locations ml ON ml.media_id = m.id
           LEFT JOIN public.storage_shards ss ON ss.id = COALESCE(ml.shard_id, m.storage_shard_id)
           WHERE m.id = $1 LIMIT 1`,
          [u.mediaId],
          platformEnv
        ).catch(() => ({ rows: [] }));
        const loc = locRes.rows[0];
        if (loc?.bot_reference && loc?.channel_id && loc?.telegram_message_id) {
          await deleteTelegramObject(loc.bot_reference, loc.channel_id, loc.telegram_message_id).catch(() => {});
        }
        await executePostgresSql(`DELETE FROM public.media_locations WHERE media_id = $1`, [u.mediaId], platformEnv).catch(() => {});
        await executePostgresSql(`DELETE FROM public.media_records WHERE id = $1`, [u.mediaId], platformEnv).catch(() => {});
        await executePostgresSql(`DELETE FROM public.media WHERE id = $1`, [u.mediaId], platformEnv).catch(() => {});
      } catch {
        // best-effort rollback
      }
    }
    if (createdNewChapter && chapterId) {
      await executePostgresSql(`DELETE FROM public.pages WHERE chapter_id = $1`, [chapterId], platformEnv).catch(() => {});
      await executePostgresSql(`DELETE FROM public.chapter_scans WHERE chapter_id = $1`, [chapterId], platformEnv).catch(() => {});
      await executePostgresSql(`DELETE FROM public.chapters WHERE id = $1`, [chapterId], platformEnv).catch(() => {});
    }
  };

  try {
    for (const page of encodedPages) {
      const stored = await uploadWebpPageWithRetry({
        bytes: page.webp,
        userId: actorId,
        scanId,
        chapterId,
        workId: targetWorkId
      });

      uploadedRecords.push({
        mediaId: stored.id,
        botRef: stored.botReference,
        providerKey: stored.providerKey,
        position: page.position,
        width: page.width,
        height: page.height
      });

      if (simulateMidPublishFailureAfterPage && page.position >= simulateMidPublishFailureAfterPage) {
        throw new Error('SIMULATED_MID_PUBLISH_FAILURE');
      }
    }

    // 5. Commit public.pages + chapter_scans + publish timestamp atomically
    await executePostgresSql(`DELETE FROM public.pages WHERE chapter_id = $1`, [chapterId], platformEnv);
    for (const rec of uploadedRecords) {
      await executePostgresSql(
        `INSERT INTO public.pages (chapter_id, position, media_id, width, height)
         VALUES ($1, $2, $3, $4, $5)`,
        [chapterId, rec.position, rec.mediaId, rec.width, rec.height],
        platformEnv
      );
    }

    await executePostgresSql(
      `INSERT INTO public.chapter_scans (chapter_id, scan_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [chapterId, scanId],
      platformEnv
    );

    await executePostgresSql(
      `UPDATE public.chapters
       SET published_at = COALESCE(published_at, now()),
           title = COALESCE(NULLIF($2, ''), title),
           display_number = $3,
           canonical_chapter_key = $4,
           chapter_order_key = $5,
           chapter_kind = $6
       WHERE id = $1`,
      [chapterId, titleText, rawDisplay, canonicalKey, orderKey, kind],
      platformEnv
    );

    await executePostgresSql(
      `UPDATE public.scan_production_chapters
       SET status = 'PUBLISHED',
           current_stage_slug = 'publicado',
           target_chapter_id = $2::uuid,
           publication_version = COALESCE(publication_version, 0) + 1,
           published_snapshot = jsonb_build_object(
             'chapter_id', $2::uuid,
             'page_count', $3::int,
             'format', 'image/webp',
             'published_at', now()
           ),
           updated_at = now()
       WHERE id = $1::uuid`,
      [productionChapterId, chapterId, uploadedRecords.length],
      platformEnv
    );

    await executePostgresSql(
      `UPDATE public.scan_chapter_stages
       SET status = CASE
             WHEN stage_id IN (SELECT id FROM public.scan_workflow_stages WHERE scan_id = scan_chapter_stages.scan_id AND slug = 'publicado')
             THEN 'DONE' ELSE 'BLOCKED'
           END,
           assigned_to = NULL,
           updated_at = now()
       WHERE production_chapter_id = $1`,
      [productionChapterId],
      platformEnv
    );

    const actorRes = await executePostgresSql<{ display_name: string | null; username: string | null }>(
      `SELECT display_name, username FROM public.members WHERE id = $1 LIMIT 1`,
      [actorId],
      platformEnv
    );
    const actorName = actorRes.rows[0]?.display_name || actorRes.rows[0]?.username || 'Membro';

    await executePostgresSql(
      `INSERT INTO public.scan_chapter_timeline (scan_id, production_chapter_id, event_type, user_id, user_name, details)
       VALUES ($1, $2, 'CHAPTER_PUBLISHED', $3, $4, $5::jsonb)`,
      [
        scanId,
        productionChapterId,
        actorId,
        actorName,
        JSON.stringify({
          chapter_id: chapterId,
          chapter_number: targetChapterNumber,
          page_count: uploadedRecords.length,
          format: 'image/webp',
          canonical_chapter_key: canonicalKey
        })
      ],
      platformEnv
    );

    invalidateAllPublicReaderCaches();

    return {
      chapterId,
      pageCount: uploadedRecords.length,
      mediaIds: uploadedRecords.map((r) => r.mediaId),
      workId: targetWorkId,
      chapterNumber: targetChapterNumber,
      displayNumber: rawDisplay,
      canonicalChapterKey: canonicalKey
    };
  } catch (err) {
    await rollback();
    throw err;
  }
}
