import { inspectImage } from '$lib/media-validation';
import { stripMetadata, WEBP_MAX_SIDE } from '$lib/uploads';
import { isRealWebpMagic, transcodeImageToWebp } from '$lib/server/scan-chapter-publisher';

const SLICE_HEIGHT = 16_000;
const MAX_SINGLE_PAGE_BYTES = 19_000_000;
const MAX_INPUT_PIXELS = 80_000_000;
const MAX_IMAGE_WIDTH = 10_000;
const MAX_IMAGE_HEIGHT = 60_000;
const MAX_CHAPTER_SLICES = 8;
const MAX_SHARP_CONCURRENCY = 2;
const CHAPTER_IMAGE_PURPOSES = new Set(['staff_manual', 'staff_chapter', 'scan_chapter']);

let sharpActive = 0;
const sharpWaiters: Array<() => void> = [];

async function withSharpSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (sharpActive >= MAX_SHARP_CONCURRENCY) {
    await new Promise<void>((resolve) => sharpWaiters.push(resolve));
  }
  sharpActive++;
  try {
    return await fn();
  } finally {
    sharpActive--;
    const next = sharpWaiters.shift();
    if (next) next();
  }
}

export interface ConvertedChapterPage {
  bytes: Uint8Array;
  width: number;
  height: number;
  mime: 'image/webp';
}

export interface ChapterWebpResult {
  pages: ConvertedChapterPage[];
  converted: boolean;
  originalMime: string;
  originalBytes: number;
  finalBytes: number;
}

export function isChapterImagePurpose(purpose: string | null | undefined): boolean {
  return CHAPTER_IMAGE_PURPOSES.has((purpose || '').trim().toLowerCase());
}

type SharpPipeline = {
  rotate: () => SharpPipeline;
  clone: () => SharpPipeline;
  metadata: () => Promise<{ width?: number; height?: number }>;
  extract: (region: { left: number; top: number; width: number; height: number }) => SharpPipeline;
  webp: (options: { quality?: number; effort?: number }) => SharpPipeline;
  toBuffer: (options?: { resolveWithObject?: boolean }) => Promise<Buffer | { data: Buffer; info: { width: number; height: number } }>;
};

type SharpFactory = ((
  input: Buffer | Uint8Array,
  options?: { limitInputPixels?: boolean | number; failOn?: string }
) => SharpPipeline) & {
  concurrency?: (n?: number) => number;
  cache?: (opts?: { memory?: number; files?: number; items?: number } | boolean) => unknown;
};

let sharpLoadAttempted = false;
let cachedSharp: SharpFactory | null = null;

async function getSharp(): Promise<SharpFactory | null> {
  if (sharpLoadAttempted) return cachedSharp;
  sharpLoadAttempted = true;
  if (typeof process === 'undefined' || !process.versions?.node) {
    cachedSharp = null;
    return null;
  }
  try {
    const pkgName = 'sharp';
    const mod = await import(/* @vite-ignore */ pkgName);
    const factory = (mod?.default || mod) as SharpFactory;
    if (typeof factory === 'function') {
      factory.concurrency?.(1);
      factory.cache?.({ memory: 24, files: 10, items: 50 });
      cachedSharp = factory;
    } else {
      cachedSharp = null;
    }
  } catch {
    cachedSharp = null;
  }
  return cachedSharp;
}

/**
 * Normalizes and converts any manual chapter image page (PNG, JPEG, AVIF, WebP)
 * into verified RIFF....WEBP bytes. Static/animated GIFs are rejected for chapter
 * pages unless transcoded, while cosmetics/avatars/banners never call this helper.
 */
export async function ensureChapterPageWebp(inputBytes: Uint8Array): Promise<ChapterWebpResult> {
  const info = inspectImage(inputBytes);
  if (info.mime === 'image/gif') {
    throw new Error('GIF animado não é suportado como página de capítulo; envie PNG, JPG ou WebP.');
  }

  // Already a valid WebP within WebP max dimensions: strip EXIF/XMP only, avoid quality loss.
  if (info.mime === 'image/webp' && info.width <= WEBP_MAX_SIDE && info.height <= WEBP_MAX_SIDE) {
    const clean = stripMetadata(inputBytes, 'image/webp');
    if (!isRealWebpMagic(clean)) {
      throw new Error('Arquivo WebP inválido após remoção de metadados.');
    }
    const cleanInfo = inspectImage(clean);
    return {
      pages: [
        {
          bytes: clean,
          width: cleanInfo.width,
          height: cleanInfo.height,
          mime: 'image/webp'
        }
      ],
      converted: false,
      originalMime: info.mime,
      originalBytes: inputBytes.byteLength,
      finalBytes: clean.byteLength
    };
  }

  const sharp = await getSharp();
  if (sharp) {
    return await withSharpSlot(async () => {
      const base = sharp(inputBytes, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'none' }).rotate();
      const meta = await base.metadata();
      const width = meta.width || info.width;
      const height = meta.height || info.height;
      if (
        !width ||
        !height ||
        width > Math.min(WEBP_MAX_SIDE, MAX_IMAGE_WIDTH) ||
        height > MAX_IMAGE_HEIGHT ||
        width * height > MAX_INPUT_PIXELS
      ) {
        throw new Error(`Dimensões inválidas para página (${width}x${height}).`);
      }

      const sliceCount = Math.ceil(height / SLICE_HEIGHT);
      if (sliceCount > MAX_CHAPTER_SLICES) {
        throw new Error(`Página excede o máximo de ${MAX_CHAPTER_SLICES} fatias verticais.`);
      }

      const pages: ConvertedChapterPage[] = [];
      let finalBytes = 0;

      if (height <= WEBP_MAX_SIDE) {
        const encoded = await encodeSharpSlice(base.clone(), null, width, height);
        pages.push(encoded);
        finalBytes += encoded.bytes.byteLength;
      } else {
        for (let top = 0; top < height; top += SLICE_HEIGHT) {
          const sliceHeight = Math.min(SLICE_HEIGHT, height - top);
          const encoded = await encodeSharpSlice(base.clone(), { left: 0, top, width, height: sliceHeight }, width, sliceHeight);
          pages.push(encoded);
          finalBytes += encoded.bytes.byteLength;
        }
      }

      return {
        pages,
        converted: true,
        originalMime: info.mime,
        originalBytes: inputBytes.byteLength,
        finalBytes
      };
    });
  }

  // Fallback path (non-native / test runtime): @jsquash/webp via scan-chapter-publisher
  if (info.mime === 'image/avif') {
    throw new Error('Conversão de AVIF requer módulo nativo sharp no servidor.');
  }
  if (info.width > WEBP_MAX_SIDE || info.height > WEBP_MAX_SIDE) {
    throw new Error(`Página ${info.width}x${info.height} excede o limite de WebP (${WEBP_MAX_SIDE}px).`);
  }

  const transcoded = await transcodeImageToWebp(inputBytes, 86);
  const outInfo = inspectImage(transcoded.bytes);
  if (outInfo.mime !== 'image/webp' || !isRealWebpMagic(transcoded.bytes)) {
    throw new Error('Falha ao validar saída WebP.');
  }
  return {
    pages: [
      {
        bytes: transcoded.bytes,
        width: outInfo.width,
        height: outInfo.height,
        mime: 'image/webp'
      }
    ],
    converted: true,
    originalMime: info.mime,
    originalBytes: inputBytes.byteLength,
    finalBytes: transcoded.bytes.byteLength
  };
}

async function encodeSharpSlice(
  basePipeline: SharpPipeline,
  region: { left: number; top: number; width: number; height: number } | null,
  fallbackWidth: number,
  fallbackHeight: number
): Promise<ConvertedChapterPage> {
  const sliced = region ? basePipeline.clone().extract(region) : basePipeline.clone();
  let res = (await sliced.webp({ quality: 84, effort: 2 }).toBuffer({ resolveWithObject: true })) as {
    data: Buffer;
    info: { width: number; height: number };
  };
  let out = new Uint8Array(res.data.buffer, res.data.byteOffset, res.data.byteLength);
  if (out.byteLength > MAX_SINGLE_PAGE_BYTES) {
    const retryPipe = region ? basePipeline.clone().extract(region) : basePipeline.clone();
    res = (await retryPipe.webp({ quality: 74, effort: 2 }).toBuffer({ resolveWithObject: true })) as {
      data: Buffer;
      info: { width: number; height: number };
    };
    out = new Uint8Array(res.data.buffer, res.data.byteOffset, res.data.byteLength);
  }
  if (!isRealWebpMagic(out)) {
    throw new Error('Conversão para WebP produziu bytes inválidos.');
  }
  return {
    bytes: out,
    width: Number(res.info?.width || fallbackWidth),
    height: Number(res.info?.height || fallbackHeight),
    mime: 'image/webp'
  };
}
