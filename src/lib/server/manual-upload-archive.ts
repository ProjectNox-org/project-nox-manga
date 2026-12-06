import fsp from 'node:fs/promises';
import { promisify } from 'node:util';
import { inflateRaw as inflateRawCb } from 'node:zlib';
import {
  naturalCompare,
  normalizeDisplay,
  parseChapterFolder,
  type ExistingChapter
} from '$lib/batch-chapters';
import { canonicalChapterKey, chapterKindForInput, chapterOrderKey } from '$lib/chapter-identity';

const inflateRaw = promisify(inflateRawCb);

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|avif)$/i;
const ARCHIVE_EXT_RE = /\.(zip|cbz)$/i;
const DANGEROUS_EXT_RE = /\.(exe|svg|sh|bat|cmd|com|vbs|js|mjs|cjs|html|htm|php|py|bin|dll|so|app|jar|ps1|msi)$/i;

export const MAX_MANUAL_ZIP_CHAPTERS = 2000;
export const MAX_MANUAL_ZIP_PAGES = 25_000;
export const MAX_MANUAL_PAGE_BYTES = 19_000_000;
export const MAX_MANUAL_TOTAL_UNCOMPRESSED = 4 * 1024 * 1024 * 1024; // 4 GB
export const MAX_MANUAL_NESTED_ZIP_BYTES = 300 * 1024 * 1024; // 300 MB per nested chapter zip
export const MAX_COMPRESSION_RATIO = 120;
const MAX_ZIP_CENTRAL_ENTRIES = 100_000;

interface ZipBudget {
  used: number;
  max: number;
}

function chargeZipBudget(budget: ZipBudget | undefined, addedBytes: number, contextName: string): void {
  if (!budget) return;
  if (!Number.isFinite(addedBytes) || addedBytes < 0 || budget.used + addedBytes > budget.max) {
    throw new Error(`Conteúdo descompactado excede o limite de segurança de 4 GB (${contextName}).`);
  }
  budget.used += addedBytes;
}

function assertActualDecompressedBounds(
  actualBytes: number,
  compSize: number,
  maxBytes: number,
  entryName: string
): void {
  if (!Number.isFinite(actualBytes) || actualBytes < 0 || actualBytes > maxBytes) {
    throw new Error(`Entrada descompactada excede o limite permitido (${entryName}).`);
  }
  if (compSize > 0 && actualBytes / compSize > MAX_COMPRESSION_RATIO && actualBytes > 5 * 1024 * 1024) {
    throw new Error(`Taxa de compressão suspeita em ${entryName}.`);
  }
}

export interface CentralZipEntry {
  name: string;
  method: number;
  flags: number;
  compSize: number;
  size: number;
  offset: number;
}

export interface StagedPageRef {
  name: string;
  size: number;
  archiveKind: 'outer_entry' | 'nested_entry';
  outerEntry: CentralZipEntry;
  nestedEntry?: CentralZipEntry;
}

export interface PlannedArchiveChapter {
  sortIndex: number;
  sourceLabel: string;
  sourceKind: 'folder' | 'nested_zip' | 'loose';
  displayNumber: string | null;
  canonicalChapterKey: string | null;
  chapterOrderKey: string | null;
  chapterKind: 'chapter' | 'special';
  title: string;
  pageCount: number;
  planStatus: 'new' | 'existing' | 'empty_draft' | 'conflict';
  reason?: string;
  existingChapterId?: string;
  pages: StagedPageRef[];
}

export interface ArchiveExistingChapter extends ExistingChapter {
  page_count?: number | null;
}

function isSafeZipPath(entryName: string): boolean {
  if (!entryName || entryName.includes('\0') || entryName.includes('\\') || entryName.startsWith('/')) return false;
  if (entryName.split('/').includes('..')) return false;
  if (DANGEROUS_EXT_RE.test(entryName)) return false;
  return true;
}

function isIgnoredOsJunk(entryName: string): boolean {
  if (entryName.includes('__MACOSX')) return true;
  return entryName.split('/').some((part) => part.startsWith('.') || part === 'Thumbs.db' || part === 'desktop.ini');
}

function parseCentralDirectoryFromBuffer(buf: Uint8Array, totalSize: number): CentralZipEntry[] {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const tailStart = Math.max(0, totalSize - 65_557);
  const tailOffset = tailStart > 0 ? tailStart : 0;
  const tailLen = buf.byteLength - tailOffset;
  let eocd = -1;
  for (let i = tailLen - 22; i >= 0; i--) {
    if (view.getUint32(tailOffset + i, true) === 0x06054b50) {
      eocd = tailOffset + i;
      break;
    }
  }
  if (eocd < 0) throw new Error('Arquivo ZIP/CBZ inválido ou corrompido (EOCD ausente).');

  let count = view.getUint16(eocd + 10, true);
  let cdSize = view.getUint32(eocd + 12, true);
  let cdOffset = view.getUint32(eocd + 16, true);
  if (cdOffset === 0xffffffff || count === 0xffff || cdSize === 0xffffffff) {
    if (eocd < 20 || view.getUint32(eocd - 20, true) !== 0x07064b50) {
      throw new Error('Cabeçalho ZIP64 inválido.');
    }
    const loc = Number(view.getBigUint64(eocd - 12, true));
    if (!Number.isSafeInteger(loc) || loc < 0 || loc + 56 > buf.byteLength || view.getUint32(loc, true) !== 0x06064b50) {
      throw new Error('Registro ZIP64 inválido.');
    }
    count = Number(view.getBigUint64(loc + 32, true));
    cdSize = Number(view.getBigUint64(loc + 40, true));
    cdOffset = Number(view.getBigUint64(loc + 48, true));
  }
  if (!Number.isSafeInteger(cdOffset) || !Number.isSafeInteger(cdSize) || cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > buf.byteLength) {
    throw new Error('Diretório central do ZIP truncado.');
  }

  return decodeCentralEntries(buf.subarray(cdOffset, cdOffset + cdSize), count);
}

function decodeCentralEntries(cdBuf: Uint8Array, count: number): CentralZipEntry[] {
  if (!Number.isSafeInteger(count) || count < 0 || count > MAX_ZIP_CENTRAL_ENTRIES) {
    throw new Error('Número excessivo ou inválido de entradas no diretório central do ZIP.');
  }
  const cd = new DataView(cdBuf.buffer, cdBuf.byteOffset, cdBuf.byteLength);
  const entries: CentralZipEntry[] = [];
  const utf8 = new TextDecoder('utf-8');
  const latin1 = new TextDecoder('latin1');

  for (let at = 0, n = 0; n < count; n++) {
    if (at + 46 > cd.byteLength || cd.getUint32(at, true) !== 0x02014b50) {
      throw new Error('Diretório central do ZIP corrompido.');
    }
    const flags = cd.getUint16(at + 8, true);
    const nameLen = cd.getUint16(at + 28, true);
    const extraLen = cd.getUint16(at + 30, true);
    const commentLen = cd.getUint16(at + 32, true);
    if (at + 46 + nameLen > cd.byteLength) throw new Error('Entrada do ZIP truncada.');

    const nameBytes = cdBuf.subarray(at + 46, at + 46 + nameLen);
    const entry: CentralZipEntry = {
      name: (flags & 0x800 ? utf8 : latin1).decode(nameBytes),
      method: cd.getUint16(at + 10, true),
      flags,
      compSize: cd.getUint32(at + 20, true),
      size: cd.getUint32(at + 24, true),
      offset: cd.getUint32(at + 42, true)
    };
    for (let x = at + 46 + nameLen, endX = x + extraLen; x + 4 <= endX; ) {
      const id = cd.getUint16(x, true);
      const len = cd.getUint16(x + 2, true);
      if (id === 1) {
        let y = x + 4;
        for (const k of ['size', 'compSize', 'offset'] as const) {
          if (entry[k] === 0xffffffff && y + 8 <= x + 4 + len) {
            entry[k] = Number(cd.getBigUint64(y, true));
            y += 8;
          }
        }
      }
      x += 4 + len;
    }
    entries.push(entry);
    at += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

export async function readZipDirectoryFromHandle(handle: fsp.FileHandle, fileSize: number): Promise<CentralZipEntry[]> {
  if (fileSize < 22) throw new Error('Arquivo ZIP/CBZ vazio ou corrompido.');
  const tailLen = Math.min(65_557, fileSize);
  const tailOffset = fileSize - tailLen;
  const tailBuf = Buffer.alloc(tailLen);
  const tailRead = await handle.read(tailBuf, 0, tailLen, tailOffset);
  if (tailRead.bytesRead !== tailLen) throw new Error('Leitura incompleta do cabeçalho do ZIP.');
  const tailView = new DataView(tailBuf.buffer, tailBuf.byteOffset, tailBuf.byteLength);

  let eocd = -1;
  for (let i = tailLen - 22; i >= 0; i--) {
    if (tailView.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('Arquivo ZIP/CBZ inválido ou corrompido.');

  let count = tailView.getUint16(eocd + 10, true);
  let cdSize = tailView.getUint32(eocd + 12, true);
  let cdOffset = tailView.getUint32(eocd + 16, true);
  if (cdOffset === 0xffffffff || count === 0xffff || cdSize === 0xffffffff) {
    if (eocd < 20 || tailView.getUint32(eocd - 20, true) !== 0x07064b50) {
      throw new Error('Cabeçalho ZIP64 inválido.');
    }
    const z64Offset = Number(tailView.getBigUint64(eocd - 12, true));
    if (!Number.isSafeInteger(z64Offset) || z64Offset < 0 || z64Offset + 56 > fileSize) {
      throw new Error('Registro ZIP64 fora dos limites do arquivo.');
    }
    const zBuf = Buffer.alloc(56);
    const zRead = await handle.read(zBuf, 0, 56, z64Offset);
    if (zRead.bytesRead !== 56) throw new Error('Leitura incompleta do registro ZIP64.');
    const zView = new DataView(zBuf.buffer, zBuf.byteOffset, zBuf.byteLength);
    if (zView.getUint32(0, true) !== 0x06064b50) throw new Error('Registro ZIP64 inválido.');
    count = Number(zView.getBigUint64(32, true));
    cdSize = Number(zView.getBigUint64(40, true));
    cdOffset = Number(zView.getBigUint64(48, true));
  }
  if (
    !Number.isSafeInteger(cdOffset) ||
    !Number.isSafeInteger(cdSize) ||
    cdOffset < 0 ||
    cdSize < 0 ||
    cdOffset + cdSize > fileSize ||
    cdSize > 64 * 1024 * 1024
  ) {
    throw new Error('Diretório central do ZIP inválido ou acima do limite permitido.');
  }

  const cdBuf = Buffer.alloc(cdSize);
  const cdRead = await handle.read(cdBuf, 0, cdSize, cdOffset);
  if (cdRead.bytesRead !== cdSize) throw new Error('Leitura incompleta do diretório central do ZIP.');
  return decodeCentralEntries(cdBuf, count);
}

async function extractEntryBytesFromHandle(
  handle: fsp.FileHandle,
  fileSize: number,
  entry: CentralZipEntry,
  maxBytes: number,
  budget?: ZipBudget
): Promise<Uint8Array> {
  if (entry.flags & 1) throw new Error(`Arquivo protegido por senha não é suportado: ${entry.name}`);
  if (entry.size > maxBytes) throw new Error(`Entrada excede o limite permitido (${entry.name}).`);
  if (!Number.isSafeInteger(entry.compSize) || entry.compSize < 0 || entry.compSize > maxBytes) {
    throw new Error(`Tamanho compactado excede o limite permitido (${entry.name}).`);
  }
  if (!Number.isSafeInteger(entry.offset) || entry.offset < 0 || entry.offset + 30 > fileSize) {
    throw new Error(`Deslocamento local inválido no ZIP (${entry.name}).`);
  }

  const localBuf = Buffer.alloc(30);
  const localRead = await handle.read(localBuf, 0, 30, entry.offset);
  if (localRead.bytesRead !== 30) throw new Error(`Leitura incompleta do cabeçalho local (${entry.name}).`);
  const localView = new DataView(localBuf.buffer, localBuf.byteOffset, localBuf.byteLength);
  if (localView.getUint32(0, true) !== 0x04034b50) throw new Error(`Cabeçalho local corrompido: ${entry.name}`);

  const start = entry.offset + 30 + localView.getUint16(26, true) + localView.getUint16(28, true);
  if (start + entry.compSize > fileSize) throw new Error(`Entrada truncada no ZIP: ${entry.name}`);

  const compBuf = Buffer.alloc(entry.compSize);
  let totalRead = 0;
  while (totalRead < entry.compSize) {
    const { bytesRead } = await handle.read(compBuf, totalRead, entry.compSize - totalRead, start + totalRead);
    if (bytesRead === 0) throw new Error(`Leitura incompleta no ZIP: ${entry.name}`);
    totalRead += bytesRead;
  }

  let out: Uint8Array;
  if (entry.method === 0) {
    out = new Uint8Array(compBuf.buffer, compBuf.byteOffset, compBuf.byteLength);
  } else if (entry.method === 8) {
    out = new Uint8Array(await inflateRaw(compBuf, { maxOutputLength: maxBytes }));
  } else {
    throw new Error(`Método de compressão não suportado (${entry.method}) em ${entry.name}.`);
  }

  assertActualDecompressedBounds(out.byteLength, entry.compSize, maxBytes, entry.name);
  chargeZipBudget(budget, out.byteLength, entry.name);
  return out;
}

async function extractEntryBytesFromMemory(
  zipBuf: Uint8Array,
  entry: CentralZipEntry,
  maxBytes: number,
  budget?: ZipBudget
): Promise<Uint8Array> {
  if (entry.flags & 1) throw new Error(`Arquivo protegido por senha não é suportado: ${entry.name}`);
  if (entry.size > maxBytes) throw new Error(`Entrada excede o limite permitido (${entry.name}).`);
  if (!Number.isSafeInteger(entry.compSize) || entry.compSize < 0 || entry.compSize > maxBytes) {
    throw new Error(`Tamanho compactado excede o limite permitido no ZIP interno (${entry.name}).`);
  }
  const view = new DataView(zipBuf.buffer, zipBuf.byteOffset, zipBuf.byteLength);
  if (entry.offset < 0 || entry.offset + 30 > zipBuf.byteLength || view.getUint32(entry.offset, true) !== 0x04034b50) {
    throw new Error(`ZIP interno corrompido: ${entry.name}`);
  }
  const start = entry.offset + 30 + view.getUint16(entry.offset + 26, true) + view.getUint16(entry.offset + 28, true);
  if (start + entry.compSize > zipBuf.byteLength) throw new Error(`Entrada truncada no ZIP interno: ${entry.name}`);
  const slice = zipBuf.subarray(start, start + entry.compSize);
  let out: Uint8Array;
  if (entry.method === 0) {
    out = slice;
  } else if (entry.method === 8) {
    out = new Uint8Array(await inflateRaw(slice, { maxOutputLength: maxBytes }));
  } else {
    throw new Error(`Método de compressão inválido no ZIP interno (${entry.method}).`);
  }
  assertActualDecompressedBounds(out.byteLength, entry.compSize, maxBytes, entry.name);
  chargeZipBudget(budget, out.byteLength, entry.name);
  return out;
}

export interface StagedChapterStream {
  readonly length: number;
  readPage(index: number): Promise<{ name: string; bytes: Uint8Array }>;
  close(): Promise<void>;
}

export interface StagedArchiveChapterLoader {
  loadChapterPages(outerEntry: CentralZipEntry, pages: StagedPageRef[]): Promise<Array<{ name: string; bytes: Uint8Array }>>;
  openChapterStream(outerEntry: CentralZipEntry, pages: StagedPageRef[]): Promise<StagedChapterStream>;
  close(): Promise<void>;
}

export async function openStagedZipLoader(filePath: string): Promise<StagedArchiveChapterLoader> {
  const stat = await fsp.stat(filePath);
  const handle = await fsp.open(filePath, 'r');
  const budget: ZipBudget = { used: 0, max: MAX_MANUAL_TOTAL_UNCOMPRESSED };

  const openChapterStream = async (outerEntry: CentralZipEntry, pages: StagedPageRef[]): Promise<StagedChapterStream> => {
    if (pages.length === 0) {
      return { length: 0, async readPage() { throw new Error('Capítulo vazio.'); }, async close() {} };
    }
    const first = pages[0];
    let nestedZipBytes: Uint8Array | null = null;
    if (first.archiveKind === 'nested_entry') {
      nestedZipBytes = await extractEntryBytesFromHandle(handle, stat.size, outerEntry, MAX_MANUAL_NESTED_ZIP_BYTES, budget);
    }
    return {
      length: pages.length,
      async readPage(index: number) {
        const p = pages[index];
        if (!p) throw new Error('Índice de página inválido.');
        if (nestedZipBytes && p.nestedEntry) {
          const bytes = await extractEntryBytesFromMemory(nestedZipBytes, p.nestedEntry, MAX_MANUAL_PAGE_BYTES, budget);
          return { name: p.name, bytes };
        }
        const bytes = await extractEntryBytesFromHandle(handle, stat.size, p.outerEntry, MAX_MANUAL_PAGE_BYTES, budget);
        return { name: p.name, bytes };
      },
      async close() {
        nestedZipBytes = null;
      }
    };
  };

  return {
    openChapterStream,
    async loadChapterPages(outerEntry: CentralZipEntry, pages: StagedPageRef[]) {
      const stream = await openChapterStream(outerEntry, pages);
      try {
        const results: Array<{ name: string; bytes: Uint8Array }> = [];
        for (let i = 0; i < stream.length; i++) {
          results.push(await stream.readPage(i));
        }
        return results;
      } finally {
        await stream.close();
      }
    },
    async close() {
      await handle.close().catch(() => {});
    }
  };
}

/**
 * Inspects a staged ZIP/CBZ file on disk supporting:
 * - Folder-based chapters ("Cap 01/001.jpg", or "Obra/Cap 01/001.jpg")
 * - Nested ZIP/CBZ files inside the parent archive ("Cap 01.zip", "Obra/Cap 02.cbz")
 * - Single-chapter root images ("001.jpg", "002.jpg")
 */
export async function planStagedZipArchive(
  filePath: string,
  sourceFilename: string,
  existingChapters: ArchiveExistingChapter[]
): Promise<{
  chapters: PlannedArchiveChapter[];
  totalPages: number;
  totalBytesEstimate: number;
}> {
  const stat = await fsp.stat(filePath);
  const handle = await fsp.open(filePath, 'r');
  try {
    const entries = await readZipDirectoryFromHandle(handle, stat.size);
    const outerImageEntries: Array<{ path: string; entry: CentralZipEntry }> = [];
    const nestedArchiveEntries: Array<{ path: string; entry: CentralZipEntry }> = [];
    const allPaths: string[] = [];
    let totalUncompressed = 0;

    for (const entry of entries) {
      if (!isSafeZipPath(entry.name)) {
        throw new Error(`O arquivo ZIP contém entrada insegura ou inválida: ${entry.name}`);
      }
      if (isIgnoredOsJunk(entry.name)) continue;
      allPaths.push(entry.name);
      if (entry.name.endsWith('/')) continue;

      totalUncompressed += entry.size;
      if (totalUncompressed > MAX_MANUAL_TOTAL_UNCOMPRESSED) {
        throw new Error('O conteúdo descompactado excede o limite de segurança de 4 GB.');
      }

      if (ARCHIVE_EXT_RE.test(entry.name)) {
        if (entry.size > MAX_MANUAL_NESTED_ZIP_BYTES) {
          throw new Error(`ZIP interno excede 300 MB: ${entry.name}`);
        }
        nestedArchiveEntries.push({ path: entry.name, entry });
      } else if (IMAGE_EXT_RE.test(entry.name)) {
        if (entry.size > MAX_MANUAL_PAGE_BYTES) {
          throw new Error(`Uma imagem excede 19 MB: ${entry.name}`);
        }
        outerImageEntries.push({ path: entry.name, entry });
      }
    }

    if (!outerImageEntries.length && !nestedArchiveEntries.length) {
      throw new Error('Nenhuma imagem válida (.png, .jpg, .webp, .avif) ou ZIP interno encontrado.');
    }

    const split = (p: string) => p.split('/').filter(Boolean);
    const rawUnits: Array<{
      sourceLabel: string;
      sourceKind: 'folder' | 'nested_zip' | 'loose';
      displaySourceName: string;
      pages: StagedPageRef[];
      empty?: boolean;
      errorReason?: string;
    }> = [];

    // 1. Handle nested ZIP/CBZ entries (up to depth 2)
    const planBudget: ZipBudget = { used: totalUncompressed, max: MAX_MANUAL_TOTAL_UNCOMPRESSED };
    let runningPageCount = outerImageEntries.length;
    if (runningPageCount > MAX_MANUAL_ZIP_PAGES) {
      throw new Error(`Limite de ${MAX_MANUAL_ZIP_PAGES} páginas por lote excedido.`);
    }

    for (const item of nestedArchiveEntries) {
      const baseName = split(item.path).pop() || item.path;
      const folderName = baseName.replace(ARCHIVE_EXT_RE, '').trim();
      const nestedBytes = await extractEntryBytesFromHandle(handle, stat.size, item.entry, MAX_MANUAL_NESTED_ZIP_BYTES, planBudget);
      const innerEntries = parseCentralDirectoryFromBuffer(nestedBytes, nestedBytes.byteLength);
      const innerPages: Array<{ relPath: string; page: StagedPageRef }> = [];

      for (const inner of innerEntries) {
        if (!isSafeZipPath(inner.name)) {
          throw new Error(`ZIP interno "${baseName}" contém entrada insegura: ${inner.name}`);
        }
        if (isIgnoredOsJunk(inner.name) || inner.name.endsWith('/')) continue;
        if (ARCHIVE_EXT_RE.test(inner.name)) {
          throw new Error(`ZIP interno "${baseName}" contém outro ZIP aninhado (máximo permitido: 2 níveis).`);
        }
        if (!IMAGE_EXT_RE.test(inner.name)) continue;
        if (inner.size > MAX_MANUAL_PAGE_BYTES || inner.compSize > MAX_MANUAL_PAGE_BYTES) {
          throw new Error(`Imagem em "${baseName}" excede 19 MB: ${inner.name}`);
        }
        chargeZipBudget(planBudget, inner.size, `${baseName}/${inner.name}`);
        runningPageCount++;
        if (runningPageCount > MAX_MANUAL_ZIP_PAGES) {
          throw new Error(`Limite de ${MAX_MANUAL_ZIP_PAGES} páginas por lote excedido.`);
        }
        innerPages.push({
          relPath: inner.name,
          page: {
            name: split(inner.name).pop() || inner.name,
            size: inner.size,
            archiveKind: 'nested_entry',
            outerEntry: item.entry,
            nestedEntry: inner
          }
        });
      }

      innerPages.sort((a, b) => naturalCompare(a.relPath, b.relPath));
      rawUnits.push({
        sourceLabel: baseName,
        sourceKind: 'nested_zip',
        displaySourceName: folderName,
        pages: innerPages.map((x) => x.page),
        empty: innerPages.length === 0,
        errorReason: innerPages.length === 0 ? 'ZIP interno sem imagens válidas.' : undefined
      });
    }

    // 2. Handle image entries in folders (or loose root images)
    if (outerImageEntries.length > 0) {
      const imageParts = outerImageEntries.map((e) => split(e.path));
      const firstPart = imageParts[0][0];
      const wrapped =
        imageParts.every((p) => p.length > 1 && p[0] === firstPart) &&
        imageParts.some((p) => p.length > 2);
      const rel = (parts: string[]) => (wrapped && parts[0] === firstPart ? parts.slice(1) : parts);

      const folderGroups = new Map<string, Array<{ relPath: string; page: StagedPageRef }>>();
      const rootLoosePages: StagedPageRef[] = [];

      outerImageEntries.forEach((item, idx) => {
        const parts = rel(imageParts[idx]);
        const fileName = parts[parts.length - 1] || item.path;
        const ref: StagedPageRef = {
          name: fileName,
          size: item.entry.size,
          archiveKind: 'outer_entry',
          outerEntry: item.entry
        };
        if (parts.length < 2) {
          rootLoosePages.push(ref);
        } else {
          const folder = parts[0];
          const list = folderGroups.get(folder) ?? [];
          list.push({ relPath: parts.slice(1).join('/'), page: ref });
          folderGroups.set(folder, list);
        }
      });

      if (folderGroups.size === 0 && rawUnits.length === 0 && rootLoosePages.length > 0) {
        // Single-chapter ZIP with images directly in root
        rootLoosePages.sort((a, b) => naturalCompare(a.name, b.name));
        const baseName = sourceFilename.replace(ARCHIVE_EXT_RE, '').trim() || 'Capítulo 1';
        rawUnits.push({
          sourceLabel: sourceFilename,
          sourceKind: 'loose',
          displaySourceName: baseName,
          pages: rootLoosePages
        });
      } else {
        for (const [folder, list] of folderGroups.entries()) {
          list.sort((a, b) => naturalCompare(a.relPath, b.relPath));
          rawUnits.push({
            sourceLabel: folder,
            sourceKind: 'folder',
            displaySourceName: folder,
            pages: list.map((x) => x.page)
          });
        }
        // Track empty directories if no nested zip matched them
        const dirSet = new Set(
          allPaths
            .map((p) => ({ parts: rel(split(p)), isDir: p.endsWith('/') }))
            .filter((x) => x.parts.length > 1 || (x.isDir && x.parts.length === 1))
            .map((x) => x.parts[0])
        );
        for (const folder of dirSet) {
          if (!folderGroups.has(folder) && !nestedArchiveEntries.some((n) => split(n.path)[0] === folder)) {
            rawUnits.push({
              sourceLabel: folder,
              sourceKind: 'folder',
              displaySourceName: folder,
              pages: [],
              empty: true,
              errorReason: 'Pasta sem imagens válidas.'
            });
          }
        }
        if (rootLoosePages.length > 0) {
          rawUnits.push({
            sourceLabel: '(raiz do ZIP)',
            sourceKind: 'loose',
            displaySourceName: '(raiz do ZIP)',
            pages: [],
            empty: true,
            errorReason: `${rootLoosePages.length} imagem(ns) solta(s) na raiz junto com pastas/ZIPs de capítulo.`
          });
        }
      }
    }

    if (rawUnits.length > MAX_MANUAL_ZIP_CHAPTERS) {
      throw new Error(`Limite máximo de ${MAX_MANUAL_ZIP_CHAPTERS} capítulos por lote excedido.`);
    }

    const existingMap = new Map<string, ArchiveExistingChapter>();
    for (const ch of existingChapters) {
      const disp = normalizeDisplay(ch.display_number ?? ch.number);
      if (disp) {
        const k = `${ch.chapter_kind === 'special' ? 's' : 'c'}|${disp}`;
        existingMap.set(k, ch);
      }
    }

    const identityCount = new Map<string, number>();
    const parsedUnits = rawUnits.map((u) => {
      const parsed = u.empty ? { display: null, special: false } : parseChapterFolder(u.displaySourceName);
      if (parsed.display) {
        const k = `${parsed.special ? 's' : 'c'}|${parsed.display}`;
        identityCount.set(k, (identityCount.get(k) ?? 0) + 1);
      }
      return { unit: u, parsed };
    });

    let totalPages = 0;
    let totalBytesEstimate = 0;

    const planned: PlannedArchiveChapter[] = parsedUnits.map(({ unit, parsed }) => {
      totalPages += unit.pages.length;
      for (const p of unit.pages) totalBytesEstimate += p.size;

      if (unit.empty) {
        return {
          sortIndex: 0,
          sourceLabel: unit.sourceLabel,
          sourceKind: unit.sourceKind,
          displayNumber: null,
          canonicalChapterKey: null,
          chapterOrderKey: null,
          chapterKind: 'chapter',
          title: '',
          pageCount: 0,
          planStatus: 'conflict',
          reason: unit.errorReason || 'Nenhuma página encontrada.',
          pages: []
        };
      }

      if (!parsed.display) {
        return {
          sortIndex: 0,
          sourceLabel: unit.sourceLabel,
          sourceKind: unit.sourceKind,
          displayNumber: null,
          canonicalChapterKey: null,
          chapterOrderKey: null,
          chapterKind: parsed.special ? 'special' : 'chapter',
          title: '',
          pageCount: unit.pages.length,
          planStatus: 'conflict',
          reason: parsed.special
            ? 'Especial sem número identificável.'
            : 'Não foi possível identificar o número do capítulo pelo nome.',
          pages: unit.pages
        };
      }

      const idKey = `${parsed.special ? 's' : 'c'}|${parsed.display}`;
      if ((identityCount.get(idKey) ?? 0) > 1) {
        return {
          sortIndex: 0,
          sourceLabel: unit.sourceLabel,
          sourceKind: unit.sourceKind,
          displayNumber: parsed.display,
          canonicalChapterKey: null,
          chapterOrderKey: null,
          chapterKind: parsed.special ? 'special' : 'chapter',
          title: '',
          pageCount: unit.pages.length,
          planStatus: 'conflict',
          reason: `Mais de uma entrada para o ${parsed.special ? 'especial' : 'capítulo'} ${parsed.display}.`,
          pages: unit.pages
        };
      }

      const identity = {
        displayNumber: parsed.display,
        title: parsed.special ? unit.displaySourceName : '',
        kind: (parsed.special ? 'special' : 'chapter') as 'special' | 'chapter',
        edition: 'default',
        language: 'pt-BR'
      };
      const canonKey = canonicalChapterKey(identity);
      const ordKey = chapterOrderKey(identity);
      const kind = chapterKindForInput(identity) as 'chapter' | 'special';
      const existing = existingMap.get(idKey);

      if (!existing) {
        return {
          sortIndex: 0,
          sourceLabel: unit.sourceLabel,
          sourceKind: unit.sourceKind,
          displayNumber: parsed.display,
          canonicalChapterKey: canonKey,
          chapterOrderKey: ordKey,
          chapterKind: kind,
          title: identity.title,
          pageCount: unit.pages.length,
          planStatus: 'new',
          pages: unit.pages
        };
      }

      const isEmptyDraft = !existing.published_at && Number(existing.page_count ?? 0) === 0;
      return {
        sortIndex: 0,
        sourceLabel: unit.sourceLabel,
        sourceKind: unit.sourceKind,
        displayNumber: parsed.display,
        canonicalChapterKey: canonKey,
        chapterOrderKey: ordKey,
        chapterKind: kind,
        title: identity.title,
        pageCount: unit.pages.length,
        planStatus: isEmptyDraft ? 'empty_draft' : 'existing',
        reason: isEmptyDraft
          ? `Rascunho vazio (0 páginas) existente — será preenchido e publicado.`
          : undefined,
        existingChapterId: existing.id,
        pages: unit.pages
      };
    });

    if (totalPages > MAX_MANUAL_ZIP_PAGES) {
      throw new Error(`Limite de ${MAX_MANUAL_ZIP_PAGES} páginas por lote excedido (${totalPages} páginas).`);
    }

    planned.sort(
      (a, b) =>
        Number(a.chapterKind === 'special') - Number(b.chapterKind === 'special') ||
        Number(!a.displayNumber) - Number(!b.displayNumber) ||
        naturalCompare(a.displayNumber ?? a.sourceLabel, b.displayNumber ?? b.sourceLabel)
    );
    planned.forEach((c, idx) => {
      c.sortIndex = idx;
    });

    return { chapters: planned, totalPages, totalBytesEstimate };
  } finally {
    await handle.close().catch(() => {});
  }
}
