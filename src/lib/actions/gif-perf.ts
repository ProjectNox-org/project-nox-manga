export type GifPerfOptions = {
  posterUrl?: string | null;
  enabled?: boolean;
  rootMargin?: string;
};

type GifEntry = {
  node: HTMLImageElement;
  animatedSrc: string;
  options: GifPerfOptions;
  isVisible: boolean;
  isPaused: boolean;
  margin: string;
  unobserve: (() => void) | null;
  onLoad: () => void;
};

const DEFAULT_ROOT_MARGIN = '150px 0px';
const MAX_POSTER_CACHE = 64;

const trackedEntries = new Set<GifEntry>();
const posterCache = new Map<string, string>();
const observerGroups = new Map<
  string,
  {
    observer: IntersectionObserver;
    entries: Map<Element, GifEntry>;
  }
>();

let globalListenersActive = false;
let motionQuery: MediaQueryList | null = null;
let classObserver: MutationObserver | null = null;

export function isGifUrl(src: string | null | undefined): boolean {
  if (!src) return false;
  return /\.gif(?:$|[?#])/i.test(src.trim());
}

function isMediaRouteUrl(src: string): boolean {
  return src.startsWith('/media/');
}

function buildMediaPosterUrl(src: string): string {
  try {
    const base = typeof window !== 'undefined' ? window.location.origin : 'https://project-nox.invalid';
    const url = new URL(src, base);
    url.searchParams.set('poster', '1');
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return src.includes('?') ? `${src}&poster=1` : `${src}?poster=1`;
  }
}

function isEntryActive(entry: GifEntry): boolean {
  if (entry.options.enabled === false) return false;
  if (entry.options.enabled === true) return true;
  if (entry.node.dataset.gif === 'true') return true;
  return isGifUrl(entry.animatedSrc);
}

function isGloballyPaused(): boolean {
  if (typeof document === 'undefined') return false;
  if (document.hidden) return true;
  if (document.documentElement.classList.contains('animations-paused')) return true;
  if (motionQuery?.matches) return true;
  return false;
}

function cachePoster(src: string, dataUrl: string): void {
  if (posterCache.size >= MAX_POSTER_CACHE) {
    const oldestKey = posterCache.keys().next().value;
    if (oldestKey !== undefined) posterCache.delete(oldestKey);
  }
  posterCache.set(src, dataUrl);
}

function captureCanvasPoster(entry: GifEntry): string | null {
  const cached = posterCache.get(entry.animatedSrc);
  if (cached) return cached;
  if (typeof document === 'undefined') return null;

  const { node } = entry;
  if (!node.complete || node.naturalWidth <= 0 || node.naturalHeight <= 0) {
    return null;
  }

  try {
    const canvas = document.createElement('canvas');
    canvas.width = node.naturalWidth;
    canvas.height = node.naturalHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(node, 0, 0);
    const dataUrl = canvas.toDataURL('image/png');
    cachePoster(entry.animatedSrc, dataUrl);
    return dataUrl;
  } catch {
    // Cross-origin GIF without CORS headers cannot be read back from canvas.
    return null;
  }
}

function resolvePosterForEntry(entry: GifEntry): string | null {
  if (entry.options.posterUrl) return entry.options.posterUrl;
  if (isMediaRouteUrl(entry.animatedSrc)) {
    return buildMediaPosterUrl(entry.animatedSrc);
  }
  return captureCanvasPoster(entry);
}

function setImgSrcIfChanged(node: HTMLImageElement, nextSrc: string): void {
  const currentAttr = node.getAttribute('src');
  if (currentAttr === nextSrc) return;
  node.src = nextSrc;
}

function syncEntry(entry: GifEntry, forcePause = false): void {
  if (!entry.animatedSrc || !isEntryActive(entry)) {
    if (entry.isPaused && entry.animatedSrc) {
      entry.isPaused = false;
      setImgSrcIfChanged(entry.node, entry.animatedSrc);
    }
    return;
  }

  const shouldPause = forcePause || !entry.isVisible || isGloballyPaused();
  if (shouldPause) {
    const poster = resolvePosterForEntry(entry);
    if (poster) {
      entry.isPaused = true;
      setImgSrcIfChanged(entry.node, poster);
    }
  } else if (entry.isPaused) {
    entry.isPaused = false;
    setImgSrcIfChanged(entry.node, entry.animatedSrc);
  }
}

function syncAllEntries(): void {
  for (const entry of trackedEntries) {
    syncEntry(entry);
  }
}

function ensureGlobalListeners(): void {
  if (globalListenersActive || typeof window === 'undefined' || typeof document === 'undefined') {
    return;
  }
  globalListenersActive = true;

  motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  if (typeof motionQuery.addEventListener === 'function') {
    motionQuery.addEventListener('change', syncAllEntries);
  }
  document.addEventListener('visibilitychange', syncAllEntries);

  if (typeof MutationObserver !== 'undefined') {
    classObserver = new MutationObserver(() => {
      syncAllEntries();
    });
    classObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class']
    });
  }
}

function cleanupGlobalListenersIfIdle(): void {
  if (!globalListenersActive || trackedEntries.size > 0) return;
  globalListenersActive = false;

  if (motionQuery && typeof motionQuery.removeEventListener === 'function') {
    motionQuery.removeEventListener('change', syncAllEntries);
  }
  motionQuery = null;

  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', syncAllEntries);
  }

  classObserver?.disconnect();
  classObserver = null;
}

function observeEntry(entry: GifEntry): void {
  entry.unobserve?.();
  entry.unobserve = null;

  if (typeof IntersectionObserver === 'undefined') {
    entry.isVisible = true;
    syncEntry(entry);
    return;
  }

  const margin = entry.options.rootMargin || DEFAULT_ROOT_MARGIN;
  entry.margin = margin;

  let group = observerGroups.get(margin);
  if (!group) {
    const entries = new Map<Element, GifEntry>();
    const observer = new IntersectionObserver(
      (records) => {
        for (const record of records) {
          const targetEntry = entries.get(record.target);
          if (!targetEntry) continue;
          targetEntry.isVisible = record.isIntersecting || record.intersectionRatio > 0;
          syncEntry(targetEntry);
        }
      },
      { rootMargin: margin, threshold: 0.01 }
    );
    group = { observer, entries };
    observerGroups.set(margin, group);
  }

  const activeGroup = group;
  activeGroup.entries.set(entry.node, entry);
  activeGroup.observer.observe(entry.node);

  entry.unobserve = () => {
    activeGroup.observer.unobserve(entry.node);
    activeGroup.entries.delete(entry.node);
    if (activeGroup.entries.size === 0 && observerGroups.get(margin) === activeGroup) {
      activeGroup.observer.disconnect();
      observerGroups.delete(margin);
    }
  };
}

/**
 * Pause all offscreen (or all when `forcePause` is true) tracked animated GIFs.
 */
export function pauseOffscreenGifs(forcePause = false): void {
  for (const entry of trackedEntries) {
    syncEntry(entry, forcePause);
  }
}

/**
 * N08 — Global GIF Performance action.
 * Swaps offscreen, hidden-tab, or reduced-motion animated GIFs to a static poster
 * (?poster=1 for /media/ routes or a cached canvas frame-0 dataURL for external GIFs)
 * and restores the animated src smoothly when visible again.
 */
export function gifPerf(node: HTMLImageElement, initial: GifPerfOptions = {}) {
  const initialSrc = node.getAttribute('src') || '';
  const entry: GifEntry = {
    node,
    animatedSrc: initialSrc,
    options: initial,
    isVisible: typeof IntersectionObserver === 'undefined',
    isPaused: false,
    margin: initial.rootMargin || DEFAULT_ROOT_MARGIN,
    unobserve: null,
    onLoad: () => {
      if (!entry.isPaused && isEntryActive(entry) && !isMediaRouteUrl(entry.animatedSrc) && !entry.options.posterUrl) {
        captureCanvasPoster(entry);
      }
      if (isGloballyPaused() || !entry.isVisible) {
        syncEntry(entry);
      }
    }
  };

  trackedEntries.add(entry);
  ensureGlobalListeners();
  node.addEventListener('load', entry.onLoad);
  observeEntry(entry);

  return {
    update(next: GifPerfOptions = {}) {
      const prevMargin = entry.margin;
      entry.options = next;
      const domSrc = node.getAttribute('src') || '';
      const currentPoster = resolvePosterForEntry(entry);
      if (domSrc && domSrc !== currentPoster && !domSrc.startsWith('data:image/png')) {
        entry.animatedSrc = domSrc;
      }
      const nextMargin = next.rootMargin || DEFAULT_ROOT_MARGIN;
      if (nextMargin !== prevMargin) {
        observeEntry(entry);
      }
      syncEntry(entry);
    },
    destroy() {
      node.removeEventListener('load', entry.onLoad);
      entry.unobserve?.();
      entry.unobserve = null;
      trackedEntries.delete(entry);
      cleanupGlobalListenersIfIdle();
    }
  };
}
