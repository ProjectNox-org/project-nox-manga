/**
 * Fire-and-forget loopback warmer for Reader chapter pages.
 * Populates nox-api hot RAM, variant RAM, disk cache, and getFile pathCache ahead of client requests.
 */
import { normalizeReaderVariantWidth } from '$lib/reader-media';

const warmedChaptersCache = new Map<string, number>();
const CHAPTER_WARM_DEDUP_MS = 20_000;
const CHAPTER_WARM_MAX_ENTRIES = 200;

export function warmChapterPagesInBackground(
  chapterId: string,
  mediaIds: Array<string | null | undefined>,
  options: {
    maxPages?: number;
    concurrency?: number;
    variantWidth?: number;
    pathIds?: Array<string | null | undefined>;
  } = {}
): void {
  if (!chapterId || typeof process === 'undefined' || !process.versions?.node) return;
  if (process.env.VITEST || process.env.NODE_ENV === 'test' || process.env.NOX_DISABLE_PUBLISH_COVER_WARM === '1') {
    return;
  }

  const variantWidth = normalizeReaderVariantWidth(options.variantWidth);
  const dedupKey = `${chapterId}:w${variantWidth}`;
  const now = Date.now();
  const prevAt = warmedChaptersCache.get(dedupKey);
  if (prevAt && now - prevAt < CHAPTER_WARM_DEDUP_MS) return;
  if (warmedChaptersCache.size >= CHAPTER_WARM_MAX_ENTRIES) {
    const oldest = warmedChaptersCache.keys().next().value;
    if (oldest !== undefined) warmedChaptersCache.delete(oldest);
  }
  warmedChaptersCache.set(dedupKey, now);

  const maxPages = Math.max(1, Math.min(20, options.maxPages ?? 8));
  const concurrency = Math.max(1, Math.min(12, options.concurrency ?? 6));
  const ids = mediaIds
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
    .slice(0, maxPages);
  if (ids.length === 0) return;

  const idSet = new Set(ids);
  const pathIds = (options.pathIds || [])
    .filter((id): id is string => typeof id === 'string' && id.length > 0 && !idSet.has(id))
    .slice(0, 40);

  const warmUrl = process.env.NOX_INTERNAL_MEDIA_WARM_URL || 'http://127.0.0.1:3000/internal/warm-media';
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (process.env.NOX_SERVICO_SECRET) {
    headers['x-nox-token'] = process.env.NOX_SERVICO_SECRET;
  }

  void fetch(warmUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      ids,
      pathIds,
      mode: variantWidth > 0 ? 'reader' : 'raw',
      variantWidth,
      concurrency
    }),
    signal: AbortSignal.timeout(800)
  }).catch(() => {});
}
