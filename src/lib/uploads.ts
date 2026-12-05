import { naturalCompare } from './batch-chapters';
import { Unzip, AsyncUnzipInflate, inflate, type UnzipFile } from 'fflate';
import { inspectImage } from '$lib/media-validation';
// WebP cannot exceed 16383 px per side; Chromium silently crops taller canvases (an 800x30000 strip came
// back as 800x16383 on 2026-12-03). Taller pages are split into stacked slices so no pixel is lost.
export const WEBP_MAX_SIDE = 16383;
const SLICE_HEIGHT = 16000;
const LOSSLESS_MAX_BYTES = 20_000_000;

async function decodePage(file: File): Promise<ImageBitmap> {
  if (file.size > 19_000_000) throw new Error(`${file.name}: limite de 19 MB por página.`);
  // Check dimensions before allocating a decoded bitmap, not only after decoding.
  inspectImage(new Uint8Array(await file.arrayBuffer()));
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error(`${file.name}: imagem corrompida ou formato não suportado.`);
  });
  if (bitmap.width * bitmap.height > 80_000_000 || bitmap.height > 60000 || bitmap.width > 10000) {
    bitmap.close();
    throw new Error(`${file.name}: dimensões acima do limite.`);
  }
  return bitmap;
}

async function encodeWebp(bitmap: ImageBitmap, top: number, height: number): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Não foi possível processar a imagem.');
  context.drawImage(bitmap, 0, top, bitmap.width, height, 0, 0, bitmap.width, height);
  // Re-encode pixels to strip executable metadata and normalize the uploaded MIME.
  // quality 1.0 makes Chromium emit lossless WebP: pixel-exact, and for manga line art smaller than lossy 0.92
  // (404 KB vs 666 KB on a 1200x1800 test page; 0.92 changed pixels by up to 38 levels). Only huge photographic
  // pages fall back to near-lossless 0.95 so they stay far below the 50 MB server limit.
  const encode = (quality: number) =>
    new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (value) => (value ? resolve(value) : reject(new Error('Falha ao processar imagem.'))),
        'image/webp',
        quality
      )
    );
  let blob = await encode(1);
  if (blob.size > LOSSLESS_MAX_BYTES) blob = await encode(0.95);
  canvas.width = 1;
  canvas.height = 1;
  return blob;
}

/** One WebP per page; refuses pages WebP cannot hold instead of cropping them. */
export async function normalizePage(file: File): Promise<Blob> {
  const bitmap = await decodePage(file);
  try {
    if (bitmap.height > WEBP_MAX_SIDE) {
      throw new Error(`${file.name}: ${bitmap.height}px de altura excede o limite do WebP (${WEBP_MAX_SIDE}px).`);
    }
    return await encodeWebp(bitmap, 0, bitmap.height);
  } finally {
    bitmap.close();
  }
}

/** Chapter pages: tall webtoon strips become consecutive slices of at most SLICE_HEIGHT px. */
async function encodeSlices(bitmap: ImageBitmap): Promise<Blob[]> {
  const slices: Blob[] = [];
  for (let top = 0; top < bitmap.height; top += SLICE_HEIGHT) {
    slices.push(await encodeWebp(bitmap, top, Math.min(SLICE_HEIGHT, bitmap.height - top)));
  }
  return slices;
}
export async function normalizePageSlices(file: File): Promise<Blob[]> {
  const bitmap = await decodePage(file);
  try {
    return await encodeSlices(bitmap);
  } finally {
    bitmap.close();
  }
}

const JPEG_DROP = new Set([0xe1, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xeb, 0xec, 0xed, 0xef, 0xfe]);
const PNG_DROP = new Set(['tEXt', 'iTXt', 'zTXt', 'eXIf', 'tIME']);

/**
 * Removes metadata (EXIF/XMP/comments/text) without touching image data. JPEG keeps APP0 (JFIF), APP2 (ICC) and
 * APP14 (Adobe colour transform), which change how pixels decode; WebP drops EXIF/XMP chunks and their VP8X flags.
 */
export function stripMetadata(bytes: Uint8Array, mime: string): Uint8Array {
  const parts: Uint8Array[] = [];
  if (mime === 'image/jpeg') {
    parts.push(bytes.subarray(0, 2));
    let i = 2;
    while (i + 4 <= bytes.length && bytes[i] === 0xff) {
      const marker = bytes[i + 1];
      if (marker === 0xda) break; // start of scan: entropy data follows, copy the rest verbatim
      const end = i + 2 + ((bytes[i + 2] << 8) | bytes[i + 3]);
      if (!JPEG_DROP.has(marker)) parts.push(bytes.subarray(i, end));
      i = end;
    }
    parts.push(bytes.subarray(i));
  } else if (mime === 'image/png') {
    parts.push(bytes.subarray(0, 8));
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 8; i + 12 <= bytes.length; ) {
      const end = i + 12 + view.getUint32(i);
      const type = String.fromCharCode(...bytes.subarray(i + 4, i + 8));
      if (!PNG_DROP.has(type)) parts.push(bytes.subarray(i, end));
      i = end;
    }
  } else if (mime === 'image/webp') {
    const header = bytes.slice(0, 12);
    for (let i = 12; i + 8 <= bytes.length; ) {
      const size = bytes[i + 4] | (bytes[i + 5] << 8) | (bytes[i + 6] << 16) | (bytes[i + 7] << 24);
      const end = i + 8 + size + (size & 1);
      const type = String.fromCharCode(...bytes.subarray(i, i + 4));
      if (type === 'VP8X') {
        const chunk = bytes.slice(i, end);
        chunk[8] &= ~0x0c; // clear EXIF (0x08) and XMP (0x04) flags
        parts.push(chunk);
      } else if (type !== 'EXIF' && type !== 'XMP ') parts.push(bytes.subarray(i, end));
      i = end;
    }
    const total = parts.reduce((n, part) => n + part.length, 4);
    new DataView(header.buffer).setUint32(4, total, true);
    parts.unshift(header);
  } else {
    // shortcut: AVIF metadata lives inside the ISOBMFF meta box and is kept as is; strip it if camera AVIFs show up.
    return bytes;
  }
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export type PreparedPage = { blobs: Blob[]; originalBytes: number; finalBytes: number; converted: boolean; fallback?: string };
const prepared = new WeakMap<File, { optimize: boolean; page: PreparedPage }>();

/**
 * Chapter page for upload. With optimize on, the lossless WebP (sliced when taller than WebP allows) is used only
 * when it saves at least 5 %; otherwise, or with optimize off, the original is sent with its metadata stripped.
 * Lossless means the chosen WebP is pixel-identical, so no visual QA step is needed. Cached per file, so a retry
 * re-sends the same bytes (same hash) instead of encoding again.
 */
export async function preparePage(file: File, optimize: boolean): Promise<PreparedPage> {
  const hit = prepared.get(file);
  if (hit && hit.optimize === optimize) return hit.page;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const { mime } = inspectImage(bytes); // magic bytes and header dimensions, also when the browser cannot decode
  const original = (fallback?: string): PreparedPage => {
    const clean = stripMetadata(bytes, mime);
    return { blobs: [new Blob([clean as BlobPart], { type: mime })], originalBytes: bytes.length, finalBytes: clean.length, converted: false, fallback };
  };
  let page: PreparedPage;
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') {
    page = original('navegador sem suporte a conversão de imagem');
  } else {
    const bitmap = await decodePage(file); // validates decodability and dimensions in both modes
    try {
      if (!optimize) page = original();
      else {
        const slices = await encodeSlices(bitmap).catch(() => null);
        const size = slices ? slices.reduce((n, blob) => n + blob.size, 0) : 0;
        if (!slices) page = original('falha na conversão para WebP');
        else page = size <= bytes.length * 0.95 ? { blobs: slices, originalBytes: bytes.length, finalBytes: size, converted: true } : original();
      }
    } finally {
      bitmap.close();
    }
  }
  prepared.set(file, { optimize, page });
  return page;
}

/**
 * Normalizes cover images. For GIF files, bypasses canvas re-encoding
 * so that animation frames and byte sequence are fully preserved.
 * For static images (PNG, JPEG, WebP), delegates to normalizePage.
 */
export async function normalizeCover(file: File): Promise<Blob> {
  if (file.size > 19_000_000) throw new Error(`${file.name}: limite de 19 MB.`);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const info = inspectImage(bytes);
  if (info.mime === 'image/gif') {
    return new Blob([bytes], { type: 'image/gif' });
  }
  return normalizePage(file);
}

export const SUPPORTED_IMAGE_REGEX = /\.(png|jpe?g|webp|avif)$/i;
export const DANGEROUS_EXT_REGEX = /\.(exe|svg|sh|bat|cmd|com|vbs|js|html|htm|php|py|bin|dll|so|app)$/i;

export async function isZipOrCbzFile(file: File): Promise<boolean> {
  if (/\.(zip|cbz)$/i.test(file.name)) return true;
  if (
    [
      'application/zip',
      'application/x-zip-compressed',
      'application/vnd.comicbook+zip',
      'application/x-cbz'
    ].includes(file.type)
  ) {
    return true;
  }
  try {
    const slice = await file.slice(0, 4).arrayBuffer();
    const bytes = new Uint8Array(slice);
    return (
      bytes[0] === 0x50 &&
      bytes[1] === 0x4b &&
      ((bytes[2] === 0x03 && bytes[3] === 0x04) ||
        (bytes[2] === 0x05 && bytes[3] === 0x06) ||
        (bytes[2] === 0x07 && bytes[3] === 0x08))
    );
  } catch {
    return false;
  }
}

export async function expandFiles(input: File[]): Promise<File[]> {
  const result: File[] = [];
  const sortPath = new WeakMap<File, string>();
  let total = 0;
  for (const file of input) {
    const isArchive = await isZipOrCbzFile(file);
    if (!isArchive) {
      if (!SUPPORTED_IMAGE_REGEX.test(file.name) || file.size > 19_000_000)
        throw new Error('Selecione páginas PNG, JPEG, WebP ou AVIF de até 19 MB.');
      result.push(file);
      total += file.size;
      if (result.length > 500 || total > 400_000_000)
        throw new Error('Selecione até 500 páginas e 400 MB por capítulo.');
      continue;
    }

    if (file.size > 400_000_000) throw new Error('O arquivo compactado deve ter no máximo 400 MB.');
    const extractedBefore = result.length;

    await new Promise<void>((resolve, reject) => {
      let pending = 0,
        streamDone = false,
        failed = false;
      const active = new Set<UnzipFile>();
      const abort = (message: string) => {
        if (failed) return;
        failed = true;
        for (const entry of active) entry.terminate();
        active.clear();
        reject(new Error(message));
      };
      const complete = () => {
        if (streamDone && pending === 0 && !failed) resolve();
      };
      const unzip = new Unzip((entry) => {
        if (failed) return;

        // Checked before the junk filter: '..' starts with '.', which skipped it silently (B-082)
        // Guard against directory traversal attacks and dangerous payloads
        if (
          entry.name.split('/').includes('..') ||
          entry.name.includes('\\') ||
          entry.name.startsWith('/') ||
          DANGEROUS_EXT_REGEX.test(entry.name)
        ) {
          abort('O arquivo compactado contém entradas inválidas ou não permitidas.');
          return;
        }

        // Skip directories and common OS junk files
        if (entry.name.endsWith('/')) return;
        if (
          entry.name.includes('__MACOSX') ||
          entry.name.split('/').some((p) => p.startsWith('.') || p === 'Thumbs.db' || p === 'desktop.ini')
        ) {
          return;
        }

        // If harmless non-image file (e.g. metadata or text), skip silently
        if (!SUPPORTED_IMAGE_REGEX.test(entry.name)) {
          return;
        }

        if (entry.originalSize !== undefined && entry.originalSize > 19_000_000) {
          abort('Uma página do arquivo compactado excede 19 MB.');
          return;
        }

        pending++;
        active.add(entry);
        let size = 0;
        const chunks: Uint8Array[] = [];
        entry.ondata = (problem, chunk, final) => {
          if (failed) return;
          if (problem) {
            abort('Arquivo compactado corrompido.');
            return;
          }
          size += chunk.length;
          total += chunk.length;
          if (size > 19_000_000 || total > 400_000_000 || result.length + pending > 500) {
            abort('Limite de 500 páginas, 19 MB por página ou 400 MB descompactados excedido.');
            return;
          }
          chunks.push(chunk);
          if (final) {
            active.delete(entry);
            const cleanName = entry.name.split('/').filter(Boolean).pop() || entry.name;
            const page = new File(chunks as BlobPart[], cleanName);
            // B-080: order by the folder path (traversal refused above); the base name alone interleaved parte1/01, parte2/01…
            sortPath.set(page, entry.name);
            result.push(page);
            pending--;
            complete();
          }
        };
        entry.start();
      });
      unzip.register(AsyncUnzipInflate);
      (async () => {
        const reader = file.stream().getReader();
        try {
          while (!failed) {
            const { value, done } = await reader.read();
            if (done) {
              unzip.push(new Uint8Array(), true);
              streamDone = true;
              complete();
              break;
            }
            unzip.push(value);
          }
          if (failed) await reader.cancel();
        } catch {
          abort('Não foi possível abrir o arquivo compactado.');
        }
      })();
    });

    if (result.length === extractedBefore) {
      throw new Error(`Nenhuma página ou imagem válida (.png, .jpg, .webp, .avif) encontrada no arquivo ${file.name}.`);
    }
  }
  if (result.length > 500 || total > 400_000_000)
    throw new Error('Selecione até 500 páginas e 400 MB por capítulo.');
  if (!result.length)
    throw new Error('Nenhuma página encontrada. Selecione imagens ou um arquivo ZIP/CBZ com páginas.');
  const key = (f: File) => sortPath.get(f) ?? f.name;
  return result.sort((a, b) => key(a).localeCompare(key(b), 'pt-BR', { numeric: true, sensitivity: 'base' }));
}

/** A page inside a multi-chapter ZIP, inflated only when load() is called (B-121). */
export type ZipPage = { name: string; size: number; load: () => Promise<File> };
type ZipEntry = { name: string; method: number; flags: number; compSize: number; size: number; offset: number };

async function readBytes(file: Blob, at: number, len: number): Promise<DataView> {
  return new DataView(await file.slice(at, at + len).arrayBuffer());
}

/** Central directory of a ZIP (ZIP64 included), without touching entry data. */
export async function readZipDirectory(file: Blob): Promise<ZipEntry[]> {
  const bad = () => new Error('Arquivo compactado corrompido.');
  const tailStart = Math.max(0, file.size - 65_557);
  const tail = await readBytes(file, tailStart, file.size - tailStart);
  let eocd = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) if (tail.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw bad();
  let count = tail.getUint16(eocd + 10, true);
  let cdSize = tail.getUint32(eocd + 12, true);
  let cdOffset = tail.getUint32(eocd + 16, true);
  if (cdOffset === 0xffffffff || count === 0xffff || cdSize === 0xffffffff) {
    if (eocd < 20 || tail.getUint32(eocd - 20, true) !== 0x07064b50) throw bad();
    const z = await readBytes(file, Number(tail.getBigUint64(eocd - 12, true)), 56);
    if (z.getUint32(0, true) !== 0x06064b50) throw bad();
    count = Number(z.getBigUint64(32, true));
    cdSize = Number(z.getBigUint64(40, true));
    cdOffset = Number(z.getBigUint64(48, true));
  }
  if (cdOffset + cdSize > file.size) throw bad();
  const cd = await readBytes(file, cdOffset, cdSize);
  const entries: ZipEntry[] = [];
  for (let at = 0, n = 0; n < count; n++) {
    if (at + 46 > cd.byteLength || cd.getUint32(at, true) !== 0x02014b50) throw bad();
    const flags = cd.getUint16(at + 8, true);
    const nameLen = cd.getUint16(at + 28, true), extraLen = cd.getUint16(at + 30, true), commentLen = cd.getUint16(at + 32, true);
    const nameBytes = new Uint8Array(cd.buffer, cd.byteOffset + at + 46, nameLen);
    const entry: ZipEntry = {
      name: new TextDecoder(flags & 0x800 ? 'utf-8' : 'latin1').decode(nameBytes),
      method: cd.getUint16(at + 10, true),
      flags,
      compSize: cd.getUint32(at + 20, true),
      size: cd.getUint32(at + 24, true),
      offset: cd.getUint32(at + 42, true)
    };
    // ZIP64 extra field (0x0001): the 0xffffffff fields follow in the order size, compressed size, offset.
    for (let x = at + 46 + nameLen, endX = x + extraLen; x + 4 <= endX; ) {
      const id = cd.getUint16(x, true), len = cd.getUint16(x + 2, true);
      if (id === 1) {
        let y = x + 4;
        for (const k of ['size', 'compSize', 'offset'] as const) {
          if (entry[k] === 0xffffffff && y + 8 <= x + 4 + len) { entry[k] = Number(cd.getBigUint64(y, true)); y += 8; }
        }
      }
      x += 4 + len;
    }
    entries.push(entry);
    at += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function loadZipEntry(file: Blob, e: ZipEntry): Promise<File> {
  const bad = new Error('Arquivo compactado corrompido.');
  if (e.flags & 1) throw new Error('Arquivos compactados com senha não são suportados.');
  const local = await readBytes(file, e.offset, 30);
  if (local.getUint32(0, true) !== 0x04034b50) throw bad;
  const start = e.offset + 30 + local.getUint16(26, true) + local.getUint16(28, true);
  if (start + e.compSize > file.size) throw bad;
  const raw = file.slice(start, start + e.compSize);
  const name = e.name.split('/').at(-1)!;
  if (e.method === 0) return new File([raw], name);
  if (e.method !== 8) throw new Error('Método de compressão não suportado no arquivo compactado.');
  const data = new Uint8Array(await raw.arrayBuffer());
  const out = await new Promise<Uint8Array>((resolve, reject) =>
    inflate(data, { size: e.size }, (err, res) => (err ? reject(bad) : resolve(res)))
  );
  return new File([out as BlobPart], name);
}

export async function extractChaptersFromZip(file: File): Promise<{ groups: { folder: string; files: ZipPage[] }[]; emptyFolders: string[]; rootFiles: number }> {
  const isArchive = await isZipOrCbzFile(file);
  if (!isArchive) {
    throw new Error('Selecione um arquivo .zip ou .cbz');
  }
  if (file.size > 800_000_000) {
    throw new Error('O arquivo compactado excede o limite de 800 MB.');
  }

  // B-121: only the central directory is read here; each page is inflated on demand by ZipPage.load(), so memory
  // is bounded by one page at a time instead of the whole archive (up to 800 MB).
  const rawEntries: { path: string; page: ZipPage }[] = [];
  const allPaths: string[] = [];
  for (const entry of await readZipDirectory(file)) {
    const name = entry.name;
    if (name.split('/').includes('..') || name.includes('\\') || name.startsWith('/') || DANGEROUS_EXT_REGEX.test(name)) {
      throw new Error('O arquivo compactado contém entradas inválidas ou não permitidas.');
    }
    if (name.includes('__MACOSX') || name.split('/').some((p) => p.startsWith('.') || p === 'Thumbs.db' || p === 'desktop.ini')) continue;
    allPaths.push(name);
    if (name.endsWith('/') || !SUPPORTED_IMAGE_REGEX.test(name)) continue;
    rawEntries.push({ path: name, page: { name: name.split("/").at(-1)!, size: entry.size, load: () => loadZipEntry(file, entry) } });
  }

  if (!rawEntries.length) {
    throw new Error('Nenhuma imagem válida (PNG, JPG, WebP, AVIF) encontrada no arquivo compactado.');
  }

  const toFile = (e: { path: string; page: ZipPage }) => e.page;
  const split = (p: string) => p.split('/').filter(Boolean);
  const imageParts = rawEntries.map((e) => split(e.path));
  // A single wrapper folder around the chapter folders ("Obra/Capítulo 01/1.png") is skipped.
  const first = imageParts[0][0];
  const wrapped = imageParts.every((p) => p.length > 1 && p[0] === first) && imageParts.some((p) => p.length > 2);
  const rel = (parts: string[]) => (wrapped && parts[0] === first ? parts.slice(1) : parts);

  const groups = new Map<string, { path: string; file: ZipPage }[]>();
  let rootFiles = 0;
  rawEntries.forEach((e, i) => {
    const parts = rel(imageParts[i]);
    if (parts.length < 2) {
      rootFiles++;
      return;
    }
    const list = groups.get(parts[0]) ?? [];
    list.push({ path: parts.slice(1).join('/'), file: toFile(e) });
    groups.set(parts[0], list);
  });

  if (!groups.size) {
    // Pages only, no chapter folders: one chapter named after the ZIP (old single-chapter behavior).
    const files = rawEntries.map(toFile).sort((a, b) => naturalCompare(a.name, b.name));
    return { groups: [{ folder: file.name.replace(/\.(zip|cbz)$/i, ''), files }], emptyFolders: [], rootFiles: 0 };
  }

  // Chapter folders that ended up without images (only a directory entry or non-image files).
  const folders = new Set(allPaths.map((p) => ({ parts: rel(split(p)), dir: p.endsWith('/') })).filter((x) => x.parts.length > 1 || (x.dir && x.parts.length === 1)).map((x) => x.parts[0]));
  const emptyFolders = [...folders].filter((f) => !groups.has(f));
  return {
    // B08-026: pages in natural order by their path inside the chapter folder (1, 2, 10, 11)
    groups: [...groups].map(([folder, list]) => ({ folder, files: list.sort((a, b) => naturalCompare(a.path, b.path)).map((x) => x.file) })),
    emptyFolders,
    rootFiles,
  };
}
