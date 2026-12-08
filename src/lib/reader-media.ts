import { getCookie, setCookie } from './preferences';
import type { AdaptiveBudget } from './perf-tier';
import type { PageImageQuality } from './reader-settings';

export const READER_NET_HINT_COOKIE = 'nox_net_hint';
export const READER_VARIANT_WIDTHS = [540, 750, 900, 1080] as const;
export type ReaderVariantWidth = (typeof READER_VARIANT_WIDTHS)[number];

const VALID_READER_WIDTH_SET = new Set<number>(READER_VARIANT_WIDTHS);

export interface ReaderNetHint {
  w?: number;
  kbps?: number;
  vw?: number;
  dpr?: number;
}

export interface SsrReaderImagePlan {
  variantWidth: number;
  isSlowNetwork: boolean;
  preloadCount: number;
  ssrVarySensitive: boolean;
}

export function normalizeReaderVariantWidth(value: unknown): number {
  const n = Number(value || 0);
  return VALID_READER_WIDTH_SET.has(n) ? n : 0;
}

export function resolveReaderMediaUrl(mediaBaseUrl: string, mediaId: string, variantWidth = 0): string {
  const base = mediaBaseUrl ? mediaBaseUrl.replace(/\/+$/, '') : '';
  const w = normalizeReaderVariantWidth(variantWidth);
  return w > 0 ? `${base}/media/${mediaId}?v=4&w=${w}` : `${base}/media/${mediaId}`;
}

export function parseNetHintCookie(raw: string | null | undefined): ReaderNetHint | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256) return null;
  let candidate = trimmed;
  if (trimmed.includes('%')) {
    try {
      candidate = decodeURIComponent(trimmed);
    } catch {
      candidate = trimmed;
    }
  }
  try {
    const parsed = JSON.parse(candidate);
    if (!parsed || typeof parsed !== 'object') return null;
    const out: ReaderNetHint = {};
    const w = normalizeReaderVariantWidth(parsed.w);
    if (w > 0) out.w = w;
    const kbps = Number(parsed.kbps);
    if (Number.isFinite(kbps) && kbps > 0 && kbps < 10_000_000) out.kbps = Math.round(kbps);
    const vw = Number(parsed.vw);
    if (Number.isFinite(vw) && vw >= 200 && vw <= 10_000) out.vw = Math.round(vw);
    const dpr = Number(parsed.dpr);
    if (Number.isFinite(dpr) && dpr >= 1 && dpr <= 6) out.dpr = Number(dpr.toFixed(2));
    return out;
  } catch {
    return null;
  }
}

export function serializeNetHintCookie(hint: ReaderNetHint): string {
  const compact: Record<string, number> = {};
  const w = normalizeReaderVariantWidth(hint.w);
  if (w > 0) compact.w = w;
  if (hint.kbps && Number.isFinite(hint.kbps) && hint.kbps > 0) compact.kbps = Math.round(hint.kbps);
  if (hint.vw && Number.isFinite(hint.vw) && hint.vw > 0) compact.vw = Math.round(hint.vw);
  if (hint.dpr && Number.isFinite(hint.dpr) && hint.dpr > 0) compact.dpr = Number(hint.dpr.toFixed(2));
  return JSON.stringify(compact);
}

function headerGet(headers: Headers | Record<string, string> | null | undefined, name: string): string {
  if (!headers) return '';
  if (typeof (headers as Headers).get === 'function') {
    return String((headers as Headers).get(name) || '').trim();
  }
  const rec = headers as Record<string, string>;
  return String(rec[name] || rec[name.toLowerCase()] || '').trim();
}

export function resolveSsrReaderImagePlan(params: {
  headers?: Headers | Record<string, string> | null;
  netHintCookie?: string | null;
  imageQuality?: PageImageQuality | null;
  isAdultChapter?: boolean;
}): SsrReaderImagePlan {
  const { headers, netHintCookie, imageQuality = 'auto', isAdultChapter = false } = params;
  const quality = imageQuality === 'original' || imageQuality === 'data-saver' ? imageQuality : 'auto';

  // Private +18 blobs or explicit HD override never downgrade resolution on SSR
  if (quality === 'original' || isAdultChapter) {
    return {
      variantWidth: 0,
      isSlowNetwork: false,
      preloadCount: 2,
      ssrVarySensitive: quality === 'original'
    };
  }

  if (quality === 'data-saver') {
    return {
      variantWidth: 540,
      isSlowNetwork: true,
      preloadCount: 1,
      ssrVarySensitive: true
    };
  }

  const saveData = headerGet(headers, 'save-data').toLowerCase() === 'on';
  const ect = headerGet(headers, 'ect').toLowerCase();
  const downlink = Number(headerGet(headers, 'downlink') || 0);
  const deviceMemory = Number(headerGet(headers, 'device-memory') || 0);
  const chMobile = headerGet(headers, 'sec-ch-ua-mobile') === '?1';
  const ua = headerGet(headers, 'user-agent');
  const isMobileUa = chMobile || /Android|Mobile|iPhone|iPod|IEMobile|Opera Mini|SamsungBrowser/i.test(ua);
  const netHint = parseNetHintCookie(netHintCookie);
  const hintedKbps = Number(netHint?.kbps || 0);

  if (
    saveData ||
    ect === 'slow-2g' ||
    ect === '2g' ||
    (downlink > 0 && downlink < 0.5) ||
    (deviceMemory > 0 && deviceMemory <= 1) ||
    (hintedKbps > 0 && hintedKbps < 450)
  ) {
    return {
      variantWidth: 540,
      isSlowNetwork: true,
      preloadCount: 1,
      ssrVarySensitive: true
    };
  }

  if (
    ect === '3g' ||
    (downlink > 0 && downlink < 2.0) ||
    (deviceMemory > 0 && deviceMemory <= 2) ||
    (hintedKbps >= 450 && hintedKbps < 2200)
  ) {
    return {
      variantWidth: 750,
      isSlowNetwork: true,
      preloadCount: 1,
      ssrVarySensitive: true
    };
  }

  const vw = Number(headerGet(headers, 'viewport-width') || netHint?.vw || 0);
  if (isMobileUa || (vw > 0 && vw <= 768) || (hintedKbps >= 2200 && hintedKbps < 12000)) {
    return {
      variantWidth: 900,
      isSlowNetwork: false,
      preloadCount: 1,
      ssrVarySensitive: true
    };
  }

  return {
    variantWidth: 0,
    isSlowNetwork: false,
    preloadCount: 2,
    ssrVarySensitive: false
  };
}

export function computeClientReaderVariantWidth(params: {
  imageQuality?: PageImageQuality | null;
  perfBudget: AdaptiveBudget;
  measuredKbps?: number | null;
  viewportWidth?: number;
  isAdultChapter?: boolean;
}): number {
  const { imageQuality = 'auto', perfBudget, measuredKbps = null, viewportWidth = 1024, isAdultChapter = false } = params;
  if (isAdultChapter || imageQuality === 'original') return 0;
  if (imageQuality === 'data-saver') return 540;

  const kbps = measuredKbps && Number.isFinite(measuredKbps) && measuredKbps > 0 ? measuredKbps : 0;
  if (perfBudget.isUltraSlowNetwork || (kbps > 0 && kbps < 450)) {
    return 540;
  }
  if (perfBudget.isConstrainedNetwork || perfBudget.tier <= 1 || (kbps >= 450 && kbps < 2200)) {
    return 750;
  }
  if (viewportWidth <= 768 || (kbps >= 2200 && kbps < 12000)) {
    return 900;
  }
  return 0;
}

let ewmaKbps: number | null = null;
let hintCookieTimer: ReturnType<typeof setTimeout> | null = null;

export function getMeasuredKbps(): number | null {
  return ewmaKbps;
}

export function resetMeasuredThroughputForTests(): void {
  ewmaKbps = null;
  if (hintCookieTimer) {
    clearTimeout(hintCookieTimer);
    hintCookieTimer = null;
  }
}

export function recordMeasuredThroughput(
  bytes: number,
  durationMs: number,
  perfBudget?: AdaptiveBudget,
  currentWidth = 0
): number | null {
  if (!Number.isFinite(bytes) || !Number.isFinite(durationMs) || bytes < 8_192 || durationMs < 25) {
    return ewmaKbps;
  }
  // Cap instantaneous fast cache-hit samples (> 120 Mbps likely memory/SW cache rather than WAN throughput)
  const rawKbps = (bytes * 8) / durationMs;
  if (rawKbps > 150_000) return ewmaKbps;

  ewmaKbps = ewmaKbps === null ? rawKbps : ewmaKbps * 0.65 + rawKbps * 0.35;

  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    const roundedKbps = Math.round(ewmaKbps);
    if (hintCookieTimer) clearTimeout(hintCookieTimer);
    hintCookieTimer = setTimeout(() => {
      hintCookieTimer = null;
      try {
        const w = perfBudget
          ? computeClientReaderVariantWidth({
              perfBudget,
              measuredKbps: roundedKbps,
              viewportWidth: window.innerWidth || 1024
            })
          : currentWidth;
        const val = serializeNetHintCookie({
          w,
          kbps: roundedKbps,
          vw: window.innerWidth || 1024,
          dpr: window.devicePixelRatio || 1
        });
        setCookie(READER_NET_HINT_COOKIE, val, 1);
      } catch {
        /* ignore cookie write failure */
      }
    }, 600);
  }
  return ewmaKbps;
}

export function readClientHintWidthFallback(): number {
  if (typeof document === 'undefined') return 0;
  const parsed = parseNetHintCookie(getCookie(READER_NET_HINT_COOKIE));
  return parsed?.w ? normalizeReaderVariantWidth(parsed.w) : 0;
}
