export type CosmeticImageFit = 'cover' | 'contain';

export interface CosmeticImageFraming {
  x: number;
  y: number;
  zoom: number;
  fit: CosmeticImageFit;
}

export const DEFAULT_COSMETIC_FRAMING: CosmeticImageFraming = {
  x: 50,
  y: 50,
  zoom: 1,
  fit: 'cover'
};

export const DEFAULT_BADGE_FRAMING: CosmeticImageFraming = {
  x: 50,
  y: 50,
  zoom: 1,
  fit: 'contain'
};

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num * 100) / 100));
}

function parseRawObject(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      const parsed = JSON.parse(trimmed);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return null;
}

/**
 * Normalizes cosmetic image framing coordinates (`style_data.media_framing`) into safe bounds.
 * Non-destructive so animated GIF/WebP playback and PNG transparency remain intact.
 */
export function normalizeCosmeticFraming(
  raw: unknown,
  defaultFit: CosmeticImageFit = 'cover'
): CosmeticImageFraming {
  const obj = parseRawObject(raw);
  if (!obj) {
    return { x: 50, y: 50, zoom: 1, fit: defaultFit };
  }
  const rawFit = obj.fit ?? obj.viewMode ?? obj.view_mode;
  const fit: CosmeticImageFit =
    rawFit === 'contain' ? 'contain' : rawFit === 'cover' ? 'cover' : defaultFit;

  return {
    x: clamp(obj.x, 0, 100, 50),
    y: clamp(obj.y, 0, 100, 50),
    zoom: clamp(obj.zoom, 0.5, 3, 1),
    fit
  };
}

/**
 * Builds deterministic inline CSS for an `<img>` element rendering a shop banner or badge.
 * Keeps animations and alpha channels intact across desktop and mobile consumers.
 */
export function getCosmeticImageStyle(
  raw: unknown,
  defaultFit: CosmeticImageFit = 'cover'
): string {
  const framing = normalizeCosmeticFraming(raw, defaultFit);
  if (framing.fit === 'contain') {
    const tx = Math.round((framing.x - 50) * 0.8 * 100) / 100;
    const ty = Math.round((framing.y - 50) * 0.8 * 100) / 100;
    return `object-fit: contain; object-position: ${framing.x}% ${framing.y}%; transform: translate(${tx}%, ${ty}%) scale(${framing.zoom}); transform-origin: 50% 50%;`;
  }
  return `object-fit: cover; object-position: ${framing.x}% ${framing.y}%; transform: scale(${framing.zoom}); transform-origin: ${framing.x}% ${framing.y}%;`;
}

/**
 * Reports whether framing differs from default centered layout.
 */
export function hasCustomFraming(
  raw: unknown,
  defaultFit: CosmeticImageFit = 'cover'
): boolean {
  const f = normalizeCosmeticFraming(raw, defaultFit);
  return f.x !== 50 || f.y !== 50 || f.zoom !== 1 || f.fit !== defaultFit;
}
