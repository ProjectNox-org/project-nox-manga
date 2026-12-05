export type ScanBannerViewMode = 'cover' | 'contain';
export type ScanBannerCropMode = 'preserve_original' | 'custom_crop';

export interface ScanBannerCrop {
  viewMode: ScanBannerViewMode;
  cropMode: ScanBannerCropMode;
  x: number;
  y: number;
  zoom: number;
}

export const DEFAULT_SCAN_BANNER_CROP: ScanBannerCrop = {
  viewMode: 'cover',
  cropMode: 'preserve_original',
  x: 50,
  y: 50,
  zoom: 1
};

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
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
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return null;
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
 * Normalizes untrusted banner crop/framing input into bounded, safe coordinates.
 * Preserves aspect and viewMode while clamping pan [0..100] and zoom [1..2.5].
 */
export function normalizeScanBannerCrop(raw: unknown): ScanBannerCrop {
  const obj = parseRawObject(raw);
  if (!obj) {
    return { ...DEFAULT_SCAN_BANNER_CROP };
  }

  const rawView = obj.viewMode ?? obj.view_mode;
  const viewMode: ScanBannerViewMode = rawView === 'contain' ? 'contain' : 'cover';

  const rawCropMode = obj.cropMode ?? obj.crop_mode;
  const cropMode: ScanBannerCropMode = rawCropMode === 'custom_crop' ? 'custom_crop' : 'preserve_original';

  if (cropMode === 'preserve_original') {
    return {
      viewMode,
      cropMode: 'preserve_original',
      x: 50,
      y: 50,
      zoom: 1
    };
  }

  return {
    viewMode,
    cropMode: 'custom_crop',
    x: clampNumber(obj.x, 0, 100, 50),
    y: clampNumber(obj.y, 0, 100, 50),
    zoom: clampNumber(obj.zoom, 1, 2.5, 1)
  };
}

/**
 * Parses a form/API payload for banner crop, returning null if empty or invalid
 * so callers can omit overwriting existing settings when not submitted.
 */
export function parseScanBannerCropInput(raw: unknown): ScanBannerCrop | null {
  const obj = parseRawObject(raw);
  if (!obj) return null;
  return normalizeScanBannerCrop(obj);
}

/**
 * Builds deterministic CSS styles shared identically between SettingsTab preview
 * and all public consumers (/scans, /scans/[slug]). Works uniformly for PNG, JPG,
 * WEBP, and animated GIFs without destructive canvas cropping.
 */
export function getScanBannerImageStyle(raw: unknown): {
  isContain: boolean;
  style: string;
  crop: ScanBannerCrop;
} {
  const crop = normalizeScanBannerCrop(raw);

  if (crop.viewMode === 'contain') {
    return {
      isContain: true,
      crop,
      style: 'object-fit: contain; object-position: 50% 50%; transform: none; transform-origin: 50% 50%;'
    };
  }

  if (crop.cropMode === 'custom_crop') {
    return {
      isContain: false,
      crop,
      style: `object-fit: cover; object-position: ${crop.x}% ${crop.y}%; transform: scale(${crop.zoom}); transform-origin: ${crop.x}% ${crop.y}%;`
    };
  }

  return {
    isContain: false,
    crop,
    style: 'object-fit: cover; object-position: 50% 50%; transform: none; transform-origin: 50% 50%;'
  };
}
