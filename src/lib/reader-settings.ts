import { getCookie, readPreference, savePreference, setCookie } from './preferences';

export type ReadingMode = 'webtoon' | 'paginated';
export type PagedDirection = 'ltr' | 'rtl';
export type PageFitMode = 'container' | 'full' | 'custom';
export type ReaderTheme = 'dark' | 'oled' | 'sepia';
export type ProgressPosition = 'off' | 'top' | 'bottom' | 'left' | 'right';
export type ProgressDisplay = 'percent' | 'pages' | 'both' | 'none';
export type PreloadMode = 'turbo' | 'eco';
export type PageImageQuality = 'auto' | 'original' | 'data-saver';

export interface ReaderSettings {
  mode: ReadingMode;
  pagedDirection: PagedDirection;
  fit: PageFitMode;
  width: number;
  gap: boolean;
  theme: ReaderTheme;
  progressPosition: ProgressPosition;
  progressDisplay: ProgressDisplay;
  preloadMode: PreloadMode;
  imageQuality?: PageImageQuality;
  autoHideControls: boolean;
}

export const DEFAULT_READER_SETTINGS: ReaderSettings = {
  mode: 'webtoon',
  pagedDirection: 'ltr',
  fit: 'custom',
  width: 850,
  gap: false,
  theme: 'dark',
  progressPosition: 'off',
  progressDisplay: 'percent',
  preloadMode: 'turbo',
  imageQuality: 'auto',
  autoHideControls: true
};

export const READER_PREFS_KEY = 'nox-reader-settings-v3';
export const READER_PREFS_COOKIE = 'nox_reader_prefs';
const PREFS_KEY = READER_PREFS_KEY;

// Isolated in-memory fallback strictly for Node/Vitest unit tests without localStorage.
// Never read or written in real SSR runtime so settings never leak across requests.
let vitestMemoryStore: Record<string, string> = {};

function isVitestRuntime(): boolean {
  return typeof process !== 'undefined' && Boolean(process.env?.VITEST);
}

export function resetReaderSettingsMemory(): void {
  vitestMemoryStore = {};
}

export function parseReaderSettingsCookie(raw: string | null | undefined): ReaderSettings | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const candidates = [trimmed];
  if (trimmed.includes('%')) {
    try {
      candidates.push(decodeURIComponent(trimmed));
    } catch {
      // Ignore malformed URI component
    }
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object') {
        return sanitizeSettings(parsed);
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

export function loadReaderSettings(ssrInitial?: ReaderSettings | string | null): ReaderSettings {
  if (typeof window === 'undefined') {
    if (typeof ssrInitial === 'string') {
      return parseReaderSettingsCookie(ssrInitial) ?? { ...DEFAULT_READER_SETTINGS };
    }
    if (ssrInitial && typeof ssrInitial === 'object') {
      return sanitizeSettings(ssrInitial);
    }
    if (isVitestRuntime() && vitestMemoryStore[PREFS_KEY]) {
      try {
        return sanitizeSettings(JSON.parse(vitestMemoryStore[PREFS_KEY]));
      } catch {
        // Fall through to defaults
      }
    }
    return { ...DEFAULT_READER_SETTINGS };
  }

  try {
    const raw = readPreference(PREFS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return sanitizeSettings(parsed);
    }

    const fromCookie = parseReaderSettingsCookie(getCookie(READER_PREFS_COOKIE));
    if (fromCookie) {
      savePreference(PREFS_KEY, JSON.stringify(fromCookie));
      return fromCookie;
    }

    if (ssrInitial) {
      const fromSsr =
        typeof ssrInitial === 'string'
          ? parseReaderSettingsCookie(ssrInitial)
          : sanitizeSettings(ssrInitial);
      if (fromSsr) return fromSsr;
    }

    // Migration from v2
    const v2Raw = readPreference('nox-reader-settings-v2');
    if (v2Raw) {
      const v2 = JSON.parse(v2Raw);
      return sanitizeSettings({
        ...DEFAULT_READER_SETTINGS,
        ...v2,
        progressPosition:
          v2.progressBar === true && v2.progressPosition
            ? v2.progressPosition
            : v2.progressPosition === 'top' ||
                v2.progressPosition === 'left' ||
                v2.progressPosition === 'right' ||
                v2.progressPosition === 'bottom'
              ? v2.progressPosition
              : 'off',
        preloadMode: v2.preload === 'off' ? 'eco' : 'turbo'
      });
    }

    // Migration from v1 legacy 'nox-reader'
    const legacyRaw = readPreference('nox-reader');
    if (legacyRaw) {
      const legacy = JSON.parse(legacyRaw);
      return {
        ...DEFAULT_READER_SETTINGS,
        width: Math.min(1400, Math.max(400, Number(legacy.width) || 850)),
        gap: Boolean(legacy.gap),
        preloadMode: legacy.preload === 'off' ? 'eco' : 'turbo'
      };
    }
  } catch {
    // Return defaults if parsing fails
  }

  return { ...DEFAULT_READER_SETTINGS };
}

export function sanitizeSettings(parsed: any): ReaderSettings {
  const validPositions: ProgressPosition[] = ['off', 'top', 'bottom', 'left', 'right'];
  const validDisplays: ProgressDisplay[] = ['percent', 'pages', 'both', 'none'];
  const validThemes: ReaderTheme[] = ['dark', 'oled', 'sepia'];

  return {
    mode: parsed?.mode === 'paginated' ? 'paginated' : 'webtoon',
    pagedDirection: parsed?.pagedDirection === 'rtl' ? 'rtl' : 'ltr',
    fit: parsed?.fit === 'full' || parsed?.fit === 'container' ? parsed.fit : 'custom',
    width: Math.min(1400, Math.max(400, Number(parsed?.width) || 850)),
    gap: Boolean(parsed?.gap),
    theme: validThemes.includes(parsed?.theme) ? parsed.theme : 'dark',
    progressPosition: validPositions.includes(parsed?.progressPosition) ? parsed.progressPosition : 'off',
    progressDisplay: validDisplays.includes(parsed?.progressDisplay) ? parsed.progressDisplay : 'percent',
    preloadMode: parsed?.preloadMode === 'eco' ? 'eco' : 'turbo',
    imageQuality:
      parsed?.imageQuality === 'original' || parsed?.imageQuality === 'data-saver'
        ? parsed.imageQuality
        : 'auto',
    autoHideControls: parsed?.autoHideControls !== false
  };
}

export function saveReaderSettings(settings: ReaderSettings): void {
  try {
    const sanitized = sanitizeSettings(settings);
    const serialized = JSON.stringify(sanitized);

    if (typeof window === 'undefined') {
      if (isVitestRuntime()) {
        vitestMemoryStore[PREFS_KEY] = serialized;
      }
      return;
    }

    savePreference(PREFS_KEY, serialized);
    setCookie(READER_PREFS_COOKIE, serialized, 365);

    // Keep v2 key in sync for backward compatibility
    savePreference(
      'nox-reader-settings-v2',
      JSON.stringify({
        mode: sanitized.mode,
        fit: sanitized.fit,
        width: sanitized.width,
        gap: sanitized.gap,
        theme: sanitized.theme,
        progressBar: sanitized.progressPosition !== 'off',
        progressPosition: sanitized.progressPosition,
        progressDisplay: sanitized.progressDisplay,
        preload: sanitized.preloadMode === 'turbo' ? 'full' : 'off',
        autoHideControls: sanitized.autoHideControls
      })
    );
  } catch {
    // Silent fallback
  }
}

export function subscribeReaderSettings(onChange: (settings: ReaderSettings) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const handleStorage = (e: StorageEvent) => {
    if (e.key !== PREFS_KEY || !e.newValue) return;
    try {
      const parsed = JSON.parse(e.newValue);
      if (parsed && typeof parsed === 'object') {
        onChange(sanitizeSettings(parsed));
      }
    } catch {
      // Ignore malformed cross-tab payload
    }
  };
  window.addEventListener('storage', handleStorage);
  return () => window.removeEventListener('storage', handleStorage);
}
