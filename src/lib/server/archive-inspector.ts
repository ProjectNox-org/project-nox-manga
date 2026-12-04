import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fflate from 'fflate';

const execFileAsync = promisify(execFile);

export const MAX_ARCHIVE_ENTRIES = 400;
export const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;
export const MAX_COMPRESSION_RATIO = 120;

export type DetectedMagicKind =
  | 'zip'
  | 'rar'
  | '7z'
  | 'png'
  | 'jpeg'
  | 'gif'
  | 'webp'
  | 'pdf'
  | 'mp4'
  | 'webm'
  | 'rtf'
  | 'text'
  | 'executable'
  | 'unknown';

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.avif', '.gif', '.bmp']);
const BLOCKED_EXTENSIONS = new Set([
  '.exe', '.apk', '.bat', '.cmd', '.sh', '.bash', '.zsh', '.bin', '.dll', '.so',
  '.dylib', '.msi', '.vbs', '.ps1', '.scr', '.com', '.pif', '.hta', '.cpl', '.jar',
  '.js', '.mjs', '.cjs', '.php', '.py', '.rb', '.pl', '.html', '.htm', '.svg'
]);
const TRANSLATION_DOC_EXTENSIONS = new Set(['.txt', '.md', '.markdown', '.docx', '.odt', '.rtf']);

const collator = new Intl.Collator('pt-BR', { numeric: true, sensitivity: 'base' });

export function compareNaturalPath(a: string, b: string): number {
  const pa = a.split('/');
  const pb = b.split('/');
  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const cmp = collator.compare(pa[i], pb[i]);
    if (cmp !== 0) return cmp;
  }
  return pa.length - pb.length;
}

export function detectMagicKind(bytes: Uint8Array): DetectedMagicKind {
  if (bytes.length === 0) return 'unknown';

  // Executables: ELF, PE/MZ, Mach-O, shebang
  if (
    (bytes.length >= 4 && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) ||
    (bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) ||
    (bytes.length >= 4 && bytes[0] === 0xcf && bytes[1] === 0xfa && bytes[2] === 0xed && bytes[3] === 0xfe) ||
    (bytes.length >= 2 && bytes[0] === 0x23 && bytes[1] === 0x21)
  ) {
    return 'executable';
  }

  // ZIP / CBZ / DOCX / ODT
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06))
  ) {
    return 'zip';
  }

  // RAR4 / RAR5
  if (
    bytes.length >= 7 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x61 &&
    bytes[2] === 0x72 &&
    bytes[3] === 0x21 &&
    bytes[4] === 0x1a &&
    bytes[5] === 0x07
  ) {
    return 'rar';
  }

  // 7z
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x37 &&
    bytes[1] === 0x7a &&
    bytes[2] === 0xbc &&
    bytes[3] === 0xaf &&
    bytes[4] === 0x27 &&
    bytes[5] === 0x1c
  ) {
    return '7z';
  }

  // PNG
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return 'png';
  }

  // JPEG
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'jpeg';
  }

  // GIF
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) {
    return 'gif';
  }

  // WebP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return 'webp';
  }

  // PDF
  if (bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d) {
    return 'pdf';
  }

  // WebM / EBML
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return 'webm';
  }

  // MP4 / MOV ftyp box
  if (bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    return 'mp4';
  }

  // RTF
  if (bytes.length >= 5 && bytes[0] === 0x7b && bytes[1] === 0x5c && bytes[2] === 0x72 && bytes[3] === 0x74 && bytes[4] === 0x66) {
    return 'rtf';
  }

  // Validate printable/UTF-8 text without NUL bytes
  const probeLen = Math.min(bytes.length, 65536);
  let controlCount = 0;
  for (let i = 0; i < probeLen; i++) {
    const b = bytes[i];
    if (b === 0) return 'unknown';
    if (b < 0x09 || (b > 0x0d && b < 0x20 && b !== 0x1b)) {
      controlCount++;
    }
  }
  if (controlCount / probeLen > 0.02) return 'unknown';

  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    decoder.decode(bytes.subarray(0, probeLen));
    return 'text';
  } catch {
    return 'unknown';
  }
}

export function getExtension(filename: string): string {
  const base = path.posix.basename(filename.replace(/\\/g, '/'));
  const idx = base.lastIndexOf('.');
  return idx >= 0 ? base.slice(idx).toLowerCase() : '';
}

export function isUnsafeArchivePath(entryName: string): boolean {
  if (!entryName || entryName.includes('\0')) return true;
  const norm = entryName.replace(/\\/g, '/');
  if (norm.startsWith('/') || /^[a-zA-Z]:/.test(norm)) return true;
  const segments = norm.split('/');
  if (segments.some((s) => s === '..')) return true;
  return false;
}

function isIgnoredArchiveJunk(entryName: string): boolean {
  const norm = entryName.replace(/\\/g, '/');
  const base = path.posix.basename(norm);
  if (!norm || norm.endsWith('/')) return true;
  if (norm.startsWith('__MACOSX/') || norm.includes('/__MACOSX/')) return true;
  if (base === '.DS_Store' || base === 'Thumbs.db' || base === 'desktop.ini') return true;
  return false;
}

export function imageMimeFromNameOrBytes(name: string, bytes?: Uint8Array): string {
  if (bytes) {
    const kind = detectMagicKind(bytes);
    if (kind === 'png') return 'image/png';
    if (kind === 'jpeg') return 'image/jpeg';
    if (kind === 'webp') return 'image/webp';
    if (kind === 'gif') return 'image/gif';
  }
  const ext = getExtension(name);
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.avif') return 'image/avif';
  if (ext === '.bmp') return 'image/bmp';
  return 'application/octet-stream';
}

export interface ExtractedImagePage {
  name: string;
  mimeType: string;
  buffer: Uint8Array;
}

/**
 * Inspect ZIP central directory headers BEFORE inflating so zip bombs & path
 * traversal are stopped without allocating huge buffers.
 */
function inspectZipCentralDirectory(bytes: Uint8Array): {
  entries: Array<{ name: string; compressedSize: number; uncompressedSize: number; externalAttr: number }>;
  totalUncompressed: number;
} | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Locate EOCD signature (0x06054b50) scanning backward up to 65KB
  const minOffset = Math.max(0, bytes.length - 65557);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;

  const cdOffset = view.getUint32(eocd + 16, true);
  const cdSize = view.getUint32(eocd + 12, true);
  if (cdOffset + cdSize > bytes.length) return null;

  const entries: Array<{ name: string; compressedSize: number; uncompressedSize: number; externalAttr: number }> = [];
  let pos = cdOffset;
  let totalUncompressed = 0;

  while (pos + 46 <= cdOffset + cdSize) {
    if (view.getUint32(pos, true) !== 0x02014b50) break;
    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const externalAttr = view.getUint32(pos + 38, true);

    if (pos + 46 + nameLen > bytes.length) break;
    const name = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    entries.push({ name, compressedSize, uncompressedSize, externalAttr });
    totalUncompressed += uncompressedSize;
    if (entries.length > MAX_ARCHIVE_ENTRIES || totalUncompressed > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
      break;
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }

  return { entries, totalUncompressed };
}

function commandExists(bin: string): boolean {
  const dirs = (process.env.PATH || '/usr/bin:/bin:/usr/local/bin').split(':');
  for (const d of dirs) {
    const full = path.join(d, bin);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return true;
    } catch {
      // continue
    }
  }
  return false;
}

export async function extractArchiveImages(
  bytes: Uint8Array,
  _fileName: string
): Promise<{ pages: ExtractedImagePage[]; format: 'zip' | 'rar' | '7z' }> {
  const magic = detectMagicKind(bytes);
  if (magic !== 'zip' && magic !== 'rar' && magic !== '7z') {
    throw new Error('UNSUPPORTED_OR_CORRUPT_ARCHIVE');
  }

  if (magic === 'zip') {
    const cd = inspectZipCentralDirectory(bytes);
    if (!cd) {
      throw new Error('CORRUPT_ZIP_ARCHIVE');
    }
    if (cd.entries.length > MAX_ARCHIVE_ENTRIES) {
      throw new Error('ARCHIVE_TOO_MANY_ENTRIES');
    }
    if (cd.totalUncompressed > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
      throw new Error('ARCHIVE_UNCOMPRESSED_LIMIT_EXCEEDED');
    }
    if (bytes.byteLength > 65536 && cd.totalUncompressed / Math.max(1, bytes.byteLength) > MAX_COMPRESSION_RATIO) {
      throw new Error('ARCHIVE_ZIP_BOMB_DETECTED');
    }

    for (const entry of cd.entries) {
      if (isUnsafeArchivePath(entry.name)) {
        throw new Error('ARCHIVE_UNSAFE_PATH');
      }
      // Unix symlink bit in external file attributes (upper 16 bits, 0120000)
      const unixMode = (entry.externalAttr >>> 16) & 0o170000;
      if (unixMode === 0o120000) {
        throw new Error('ARCHIVE_SYMLINK_BLOCKED');
      }
      if (!isIgnoredArchiveJunk(entry.name) && BLOCKED_EXTENSIONS.has(getExtension(entry.name))) {
        throw new Error('ARCHIVE_BLOCKED_FILE_INSIDE');
      }
    }

    let entries: Record<string, Uint8Array>;
    try {
      let runningTotal = 0;
      entries = fflate.unzipSync(bytes, {
        filter: (file) => {
          if (isUnsafeArchivePath(file.name)) {
            throw new Error('ARCHIVE_UNSAFE_PATH');
          }
          runningTotal += file.originalSize || 0;
          if (runningTotal > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
            throw new Error('ARCHIVE_UNCOMPRESSED_LIMIT_EXCEEDED');
          }
          if (isIgnoredArchiveJunk(file.name)) return false;
          return IMAGE_EXTENSIONS.has(getExtension(file.name));
        }
      });
    } catch (err: any) {
      if (typeof err?.message === 'string' && err.message.startsWith('ARCHIVE_')) throw err;
      throw new Error('CORRUPT_ZIP_ARCHIVE', { cause: err });
    }

    const pages: ExtractedImagePage[] = [];
    const sortedNames = Object.keys(entries).sort(compareNaturalPath);
    for (const name of sortedNames) {
      const buf = entries[name];
      if (!buf || buf.byteLength < 16) continue;
      const pageKind = detectMagicKind(buf);
      if (pageKind !== 'png' && pageKind !== 'jpeg' && pageKind !== 'webp' && pageKind !== 'gif') {
        throw new Error('ARCHIVE_INVALID_IMAGE_BYTES');
      }
      pages.push({
        name,
        mimeType: imageMimeFromNameOrBytes(name, buf),
        buffer: buf
      });
    }

    if (pages.length === 0) {
      throw new Error('ARCHIVE_NO_IMAGES_FOUND');
    }

    return { pages, format: 'zip' };
  }

  // RAR / 7z extraction using system 7z/7za, with bsdtar fallback when needed
  const sevenZipBin = commandExists('7z') ? '7z' : commandExists('7za') ? '7za' : commandExists('7zz') ? '7zz' : null;
  const bsdtarBin = commandExists('bsdtar') ? 'bsdtar' : null;
  if (!sevenZipBin && !bsdtarBin) {
    throw new Error('ARCHIVE_FORMAT_EXTRACTOR_UNAVAILABLE');
  }

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'nox-arch-'));
  try {
    const ext = magic === 'rar' ? '.rar' : '.7z';
    const archivePath = path.join(tmpDir, `payload${ext}`);
    await fsp.writeFile(archivePath, bytes);
    const extractDir = path.join(tmpDir, 'out');
    await fsp.mkdir(extractDir, { recursive: true });

    let extractedWith7z = false;
    if (sevenZipBin) {
      try {
        // 1. List archive contents with -slt before extracting
        const { stdout: listOut } = await execFileAsync(sevenZipBin, ['l', '-slt', '-p-', archivePath], {
          timeout: 20_000,
          maxBuffer: 10 * 1024 * 1024
        });

        const blocks = listOut.split(/\r?\n\r?\n+/);
        let totalSize = 0;
        let entryCount = 0;
        for (const blk of blocks) {
          const pathMatch = /^Path = (.+)$/m.exec(blk);
          if (!pathMatch) continue;
          const entryPath = pathMatch[1].trim();
          if (entryPath === archivePath) continue;
          entryCount++;
          if (entryCount > MAX_ARCHIVE_ENTRIES) throw new Error('ARCHIVE_TOO_MANY_ENTRIES');
          if (isUnsafeArchivePath(entryPath)) throw new Error('ARCHIVE_UNSAFE_PATH');
          const attrMatch = /^Attributes = (.+)$/m.exec(blk);
          if (attrMatch && attrMatch[1].includes('L')) throw new Error('ARCHIVE_SYMLINK_BLOCKED');
          if (/^Symbolic Link = /m.test(blk)) throw new Error('ARCHIVE_SYMLINK_BLOCKED');
          const sizeMatch = /^Size = (\d+)$/m.exec(blk);
          const sz = sizeMatch ? Number(sizeMatch[1]) : 0;
          totalSize += sz;
          if (totalSize > MAX_ARCHIVE_UNCOMPRESSED_BYTES) throw new Error('ARCHIVE_UNCOMPRESSED_LIMIT_EXCEEDED');
          if (!isIgnoredArchiveJunk(entryPath) && BLOCKED_EXTENSIONS.has(getExtension(entryPath))) {
            throw new Error('ARCHIVE_BLOCKED_FILE_INSIDE');
          }
        }
        if (bytes.byteLength > 65536 && totalSize / Math.max(1, bytes.byteLength) > MAX_COMPRESSION_RATIO) {
          throw new Error('ARCHIVE_ZIP_BOMB_DETECTED');
        }

        await execFileAsync(sevenZipBin, ['x', '-y', '-p-', `-o${extractDir}`, archivePath], {
          timeout: 30_000,
          maxBuffer: 10 * 1024 * 1024
        });
        extractedWith7z = true;
      } catch (err: any) {
        if (typeof err?.message === 'string' && err.message.startsWith('ARCHIVE_')) throw err;
        if (!bsdtarBin) throw new Error('CORRUPT_OR_ENCRYPTED_ARCHIVE', { cause: err });
      }
    }

    if (!extractedWith7z) {
      if (!bsdtarBin) throw new Error('ARCHIVE_FORMAT_EXTRACTOR_UNAVAILABLE');
      const { stdout: tarList } = await execFileAsync(bsdtarBin, ['-tvf', archivePath], {
        timeout: 20_000,
        maxBuffer: 10 * 1024 * 1024
      }).catch(() => {
        throw new Error('CORRUPT_OR_ENCRYPTED_ARCHIVE');
      });

      let totalSize = 0;
      let entryCount = 0;
      for (const rawLine of tarList.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        entryCount++;
        if (entryCount > MAX_ARCHIVE_ENTRIES) throw new Error('ARCHIVE_TOO_MANY_ENTRIES');
        if (line.startsWith('l')) throw new Error('ARCHIVE_SYMLINK_BLOCKED');
        const m = /\s(\d+)\s+\S+\s+\S+\s+\S+\s+(.+)$/.exec(line);
        const sz = m ? Number(m[1]) : 0;
        const entryPath = m ? m[2].trim() : line.split(/\s+/).pop() || '';
        if (isUnsafeArchivePath(entryPath)) throw new Error('ARCHIVE_UNSAFE_PATH');
        totalSize += Number.isFinite(sz) ? sz : 0;
        if (totalSize > MAX_ARCHIVE_UNCOMPRESSED_BYTES) throw new Error('ARCHIVE_UNCOMPRESSED_LIMIT_EXCEEDED');
        if (!isIgnoredArchiveJunk(entryPath) && BLOCKED_EXTENSIONS.has(getExtension(entryPath))) {
          throw new Error('ARCHIVE_BLOCKED_FILE_INSIDE');
        }
      }
      if (bytes.byteLength > 65536 && totalSize / Math.max(1, bytes.byteLength) > MAX_COMPRESSION_RATIO) {
        throw new Error('ARCHIVE_ZIP_BOMB_DETECTED');
      }

      await execFileAsync(bsdtarBin, ['-xf', archivePath, '-C', extractDir], {
        timeout: 30_000,
        maxBuffer: 10 * 1024 * 1024
      }).catch(() => {
        throw new Error('CORRUPT_OR_ENCRYPTED_ARCHIVE');
      });
    }

    const foundFiles: string[] = [];
    async function walk(dir: string, relBase: string) {
      const items = await fsp.readdir(dir, { withFileTypes: true });
      for (const item of items) {
        if (item.isSymbolicLink()) throw new Error('ARCHIVE_SYMLINK_BLOCKED');
        const full = path.join(dir, item.name);
        const rel = relBase ? `${relBase}/${item.name}` : item.name;
        if (item.isDirectory()) {
          await walk(full, rel);
        } else if (item.isFile() && !isIgnoredArchiveJunk(rel) && IMAGE_EXTENSIONS.has(getExtension(rel))) {
          foundFiles.push(rel);
        }
      }
    }
    await walk(extractDir, '');
    foundFiles.sort(compareNaturalPath);

    const pages: ExtractedImagePage[] = [];
    for (const rel of foundFiles) {
      const buf = await fsp.readFile(path.join(extractDir, ...rel.split('/')));
      const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      if (u8.byteLength < 16) continue;
      const pageKind = detectMagicKind(u8);
      if (pageKind !== 'png' && pageKind !== 'jpeg' && pageKind !== 'webp' && pageKind !== 'gif') {
        throw new Error('ARCHIVE_INVALID_IMAGE_BYTES');
      }
      pages.push({
        name: rel,
        mimeType: imageMimeFromNameOrBytes(rel, u8),
        buffer: u8
      });
    }

    if (pages.length === 0) {
      throw new Error('ARCHIVE_NO_IMAGES_FOUND');
    }
    return { pages, format: magic };
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function validateStageDeliverable(options: {
  stageSlug: string;
  fileName: string;
  mimeType: string;
  bytes: Uint8Array;
}): Promise<{ ok: true; pageCount?: number; format?: string } | { ok: false; code: string; message: string }> {
  const { stageSlug, fileName, mimeType, bytes } = options;
  const ext = getExtension(fileName);

  if (BLOCKED_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      code: 'BLOCKED_EXECUTABLE_EXTENSION',
      message: 'Formato executável ou script bloqueado por segurança.'
    };
  }

  if (!bytes || bytes.byteLength === 0) {
    return {
      ok: false,
      code: 'EMPTY_FILE',
      message: 'O arquivo enviado está vazio (0 bytes).'
    };
  }

  const magic = detectMagicKind(bytes);
  if (magic === 'executable') {
    return {
      ok: false,
      code: 'EXECUTABLE_MAGIC_BYTES',
      message: 'Arquivo executável ou binário malicioso disfarçado foi bloqueado na verificação de magic bytes.'
    };
  }

  const normStage = stageSlug.toLowerCase();
  const isArchiveStage = ['raw', 'clean_redraw', 'clean', 'typeset'].includes(normStage);

  if (isArchiveStage) {
    if (magic === 'png' || magic === 'jpeg' || magic === 'webp' || magic === 'gif' || IMAGE_EXTENSIONS.has(ext)) {
      return {
        ok: false,
        code: 'LOOSE_IMAGE_NOT_ALLOWED',
        message: 'Esta etapa exige pacote compactado (ZIP, CBZ, RAR ou 7z) com as páginas ordenadas; imagens avulsas não são aceitas.'
      };
    }

    if (magic !== 'zip' && magic !== 'rar' && magic !== '7z') {
      return {
        ok: false,
        code: 'INVALID_ARCHIVE_MAGIC',
        message: 'O arquivo enviado não é um pacote compactado válido (assinatura ZIP/CBZ, RAR ou 7z inválida).'
      };
    }

    try {
      const extracted = await extractArchiveImages(bytes, fileName);
      return { ok: true, pageCount: extracted.pages.length, format: extracted.format };
    } catch (err: any) {
      const code = String(err?.message || 'ARCHIVE_INVALID');
      const messages: Record<string, string> = {
        ARCHIVE_TOO_MANY_ENTRIES: 'O pacote excede o limite de 400 entradas permitidas.',
        ARCHIVE_UNCOMPRESSED_LIMIT_EXCEEDED: 'O pacote excede o limite seguro de 512 MB descompactados.',
        ARCHIVE_ZIP_BOMB_DETECTED: 'Taxa de compressão suspeita detectada (proteção anti zip-bomb).',
        ARCHIVE_UNSAFE_PATH: 'O pacote contém caminho inseguro (../ ou caminho absoluto).',
        ARCHIVE_SYMLINK_BLOCKED: 'Links simbólicos dentro do pacote foram bloqueados por segurança.',
        ARCHIVE_BLOCKED_FILE_INSIDE: 'O pacote contém arquivos executáveis ou scripts bloqueados.',
        ARCHIVE_NO_IMAGES_FOUND: 'O pacote compactado não possui imagens válidas (PNG, JPG, WebP ou GIF).',
        ARCHIVE_INVALID_IMAGE_BYTES: 'Uma ou mais imagens do pacote estão corrompidas ou com extensão falsa.',
        ARCHIVE_FORMAT_EXTRACTOR_UNAVAILABLE: 'Extrator de RAR/7z não disponível neste servidor; envie em ZIP ou CBZ.',
        CORRUPT_ZIP_ARCHIVE: 'Arquivo ZIP/CBZ corrompido ou truncado.',
        CORRUPT_OR_ENCRYPTED_ARCHIVE: 'Arquivo RAR/7z corrompido ou protegido por senha.'
      };
      return {
        ok: false,
        code,
        message: messages[code] || 'Não foi possível validar o conteúdo do pacote compactado.'
      };
    }
  }

  if (normStage === 'traducao') {
    if (!TRANSLATION_DOC_EXTENSIONS.has(ext)) {
      return {
        ok: false,
        code: 'INVALID_TRANSLATION_EXTENSION',
        message: 'Envie documentos de tradução suportados: TXT, MD, DOCX, ODT ou RTF.'
      };
    }
    const normMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
    const CONFLICTING_TEXT_MIMES = new Set([
      'application/pdf',
      'application/zip',
      'application/x-zip-compressed',
      'application/x-rar-compressed',
      'application/vnd.rar',
      'application/x-7z-compressed',
      'application/x-msdownload',
      'application/x-dosexec',
      'application/x-elf',
      'application/x-executable',
      'application/octet-stream'
    ]);
    if (ext === '.txt' || ext === '.md' || ext === '.markdown') {
      if (
        normMime &&
        (normMime.startsWith('image/') ||
          normMime.startsWith('video/') ||
          normMime.startsWith('audio/') ||
          CONFLICTING_TEXT_MIMES.has(normMime))
      ) {
        return {
          ok: false,
          code: 'INVALID_TEXT_MIME',
          message: `Tipo MIME "${normMime}" incompatível com documento textual ${ext.toUpperCase()}.`
        };
      }
      if (magic !== 'text') {
        return {
          ok: false,
          code: 'INVALID_TEXT_MAGIC',
          message: 'Arquivo .txt/.md inválido ou com bytes binários/MIME incorreto.'
        };
      }
      return { ok: true, format: ext.slice(1) };
    }
    if (ext === '.docx' || ext === '.odt') {
      if (magic !== 'zip') {
        return {
          ok: false,
          code: 'INVALID_OFFICE_CONTAINER',
          message: `O arquivo ${ext.toUpperCase()} não possui container ODF/OOXML válido.`
        };
      }
      try {
        let unsafePathFound = false;
        const unzipped = fflate.unzipSync(bytes, {
          filter: (f) => {
            if (isUnsafeArchivePath(f.name)) {
              unsafePathFound = true;
              return false;
            }
            return (f.originalSize || 0) < 25 * 1024 * 1024;
          }
        });
        if (unsafePathFound) {
          return {
            ok: false,
            code: 'UNSAFE_OFFICE_ARCHIVE_PATH',
            message: `O arquivo ${ext.toUpperCase()} contém caminho inseguro dentro do pacote.`
          };
        }
        const expectedEntry = ext === '.docx' ? 'word/document.xml' : 'content.xml';
        const docBytes = unzipped[expectedEntry];
        if (!docBytes || docBytes.byteLength === 0) {
          return {
            ok: false,
            code: 'INVALID_OFFICE_STRUCTURE',
            message: `O arquivo ${ext.toUpperCase()} não contém documento editorial válido.`
          };
        }
        const headText = new TextDecoder('utf-8', { fatal: false }).decode(docBytes.subarray(0, 64)).trimStart();
        if (!headText.startsWith('<')) {
          return {
            ok: false,
            code: 'INVALID_OFFICE_STRUCTURE',
            message: `O conteúdo principal do arquivo ${ext.toUpperCase()} está malformado.`
          };
        }
        return { ok: true, format: ext.slice(1) };
      } catch {
        return {
          ok: false,
          code: 'CORRUPT_OFFICE_FILE',
          message: `O arquivo ${ext.toUpperCase()} está corrompido.`
        };
      }
    }
    if (ext === '.rtf') {
      if (magic !== 'rtf') {
        return {
          ok: false,
          code: 'INVALID_RTF_MAGIC',
          message: 'O arquivo .rtf não começa com cabeçalho RTF válido ({\\rtf).'
        };
      }
      return { ok: true, format: 'rtf' };
    }
  }

  return { ok: true };
}

export async function validateAttachmentFile(options: {
  fileName: string;
  mimeType: string;
  bytes: Uint8Array;
  maxBytes?: number;
}): Promise<{ ok: true; detectedKind: DetectedMagicKind; resolvedMime: string } | { ok: false; code: string; message: string }> {
  const { fileName, mimeType, bytes, maxBytes = 200 * 1024 * 1024 } = options;
  const ext = getExtension(fileName);

  if (BLOCKED_EXTENSIONS.has(ext)) {
    return { ok: false, code: 'BLOCKED_EXTENSION', message: 'Extensão bloqueada por segurança.' };
  }
  if (!bytes || bytes.byteLength === 0) {
    return { ok: false, code: 'EMPTY_FILE', message: 'O arquivo enviado está vazio (0 bytes).' };
  }
  if (bytes.byteLength > maxBytes) {
    return {
      ok: false,
      code: 'FILE_TOO_LARGE',
      message: `Arquivo excede o limite de ${Math.round(maxBytes / (1024 * 1024))} MB.`
    };
  }

  const kind = detectMagicKind(bytes);
  if (kind === 'executable') {
    return { ok: false, code: 'EXECUTABLE_BLOCKED', message: 'Arquivo executável bloqueado na verificação de conteúdo.' };
  }

  const mimeMap: Partial<Record<DetectedMagicKind, string>> = {
    png: 'image/png',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    pdf: 'application/pdf',
    zip: 'application/zip',
    rar: 'application/vnd.rar',
    '7z': 'application/x-7z-compressed',
    mp4: 'video/mp4',
    webm: 'video/webm',
    rtf: 'application/rtf',
    text: ext === '.md' || ext === '.markdown' ? 'text/markdown; charset=utf-8' : 'text/plain; charset=utf-8'
  };

  const resolvedMime = mimeMap[kind] || mimeType || 'application/octet-stream';
  if (kind === 'unknown' && ['.psd', '.kra', '.clip', '.ttf', '.otf', '.woff2'].includes(ext)) {
    return { ok: true, detectedKind: 'unknown', resolvedMime: mimeType || 'application/octet-stream' };
  }
  if (kind === 'unknown') {
    return {
      ok: false,
      code: 'UNVERIFIED_FILE_TYPE',
      message: 'Formato de arquivo não reconhecido ou incompatível com a extensão.'
    };
  }

  return { ok: true, detectedKind: kind, resolvedMime };
}
