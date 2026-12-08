/**
 * Project Nox — Canonical Cover Resolver
 * Resolves covers strictly from database media IDs.
 * No hardcoded fixtures, mocks, or synthetic maps.
 */
export type CoverSize = 'thumb' | 'card' | 'hero' | 'detail' | 'raw' | 'full';
export type ResolveCoverOptions = { size?: CoverSize } | CoverSize;

export function resolveCoverUrl(
  coverIdOrUrl?: string | null,
  slugOrOptions?: string | null | ResolveCoverOptions,
  _workId?: string | null,
  options?: ResolveCoverOptions
): string {
  if (coverIdOrUrl && typeof coverIdOrUrl === 'string' && coverIdOrUrl.trim()) {
    const trimmed = coverIdOrUrl.trim();
    if (trimmed.startsWith('/') || trimmed.startsWith('http')) return trimmed;

    const resolvedOpts =
      options !== undefined
        ? options
        : typeof slugOrOptions === 'object' && slugOrOptions !== null
          ? slugOrOptions
          : typeof slugOrOptions === 'string' &&
              _workId === undefined &&
              ['thumb', 'card', 'hero', 'detail', 'raw', 'full'].includes(slugOrOptions)
            ? (slugOrOptions as CoverSize)
            : undefined;

    const size: CoverSize =
      typeof resolvedOpts === 'string'
        ? resolvedOpts
        : resolvedOpts?.size ?? 'card';

    if (size === 'raw' || size === 'full') {
      return `/media/${trimmed}?v=4`;
    }
    if (size === 'hero' || size === 'detail') {
      return coverVariantUrl(trimmed, 650, 4) ?? `/media/${trimmed}?v=4&w=650`;
    }
    return coverVariantUrl(trimmed, 325, 4) ?? `/media/${trimmed}?v=4&w=325`;
  }
  return '/brand/nox-symbol.webp?v=3';
}

/** Return the canonical original media URL for a failed derived variant. */
export function resolveOriginalCoverUrl(src: string): string {
  try {
    const url = new URL(src, 'https://project-nox.invalid');
    url.searchParams.delete('size');
    url.searchParams.delete('v');
    url.searchParams.delete('w');
    return url.origin === 'https://project-nox.invalid'
      ? `${url.pathname}${url.search}`
      : url.toString();
  } catch {
    return src.replace(/[?&]size=(?:thumb|card|hero|detail|raw|full)/g, '').replace(/[?&]v=\d+/g, '').replace(/[?&]w=\d+/g, '').replace(/\?&/, '?').replace(/[?&]$/, '');
  }
}

/** Width-limited webp variant of the canonical cover, served by the media gateway (?w=). */
export function coverVariantUrl(coverId?: string | null, width = 650, version = 4): string | null {
  if (!coverId || typeof coverId !== 'string') return null;
  const trimmed = coverId.trim();
  if (!trimmed || trimmed.startsWith('/') || trimmed.startsWith('http')) return null;
  const w = [325, 650, 750, 900].includes(width) ? width : 650;
  return `/media/${trimmed}?v=${version}&w=${w}`;
}
