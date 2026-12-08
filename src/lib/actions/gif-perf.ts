export type GifPerfOptions = {
  posterUrl?: string | null;
  enabled?: boolean;
  pauseOnScroll?: boolean;
  rootMargin?: string;
};

type GifEntry = {
  node: HTMLImageElement;
  animatedSrc: string;
  activePosterSrc: string | null;
  canvasCaptureFailed: boolean;
  options: GifPerfOptions;
  isVisible: boolean;
  isPaused: boolean;
  margin: string;
  unobserve: (() => void) | null;
  onLoad: () => void;
};

const DEFAULT_ROOT_MARGIN = '150px 0px';
const MAX_POSTER_CACHE = 64;
const SCROLL_IDLE_MS = 140;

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
let isScrolling = false;
let scrollIdleTimer: ReturnType<typeof setTimeout> | null = null;

export function isGifUrl(src: string | null | undefined): boolean {
  if (!src) return false;
  const trimmed = src.trim();
  return /\.gif(?:$|[?#])/i.test(trimmed) || /[?&](?:f=webp|animated=(?:1|true))(?:&|$)/i.test(trimmed);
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

function shouldEntryPause(entry: GifEntry, forcePause = false): boolean {
  const pauseOnScroll = entry.options.pauseOnScroll !== false;
  return forcePause || !entry.isVisible || (isScrolling && pauseOnScroll) || isGloballyPaused();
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
  if (entry.canvasCaptureFailed || typeof document === 'undefined') return null;

  const { node } = entry;
  if (!node.complete || node.naturalWidth <= 0 || node.naturalHeight <= 0) {
    return null;
  }

  try {
    const maxDim = 512;
    const scale = Math.min(1, maxDim / Math.max(node.naturalWidth, node.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(node.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(node.naturalHeight * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(node, 0, 0, canvas.width, canvas.height);
    let dataUrl = canvas.toDataURL('image/webp', 0.82);
    if (!dataUrl || !dataUrl.startsWith('data:image/')) {
      dataUrl = canvas.toDataURL('image/png');
    }
    cachePoster(entry.animatedSrc, dataUrl);
    return dataUrl;
  } catch {
    // Cross-origin GIF without CORS headers cannot be read back from canvas.
    entry.canvasCaptureFailed = true;
    return null;
  }
}

function resolvePosterForEntry(entry: GifEntry, allowNetworkPosterFallback = true): string | null {
  if (entry.options.posterUrl) return entry.options.posterUrl;
  const canvasPoster = captureCanvasPoster(entry);
  if (canvasPoster) return canvasPoster;
  if (allowNetworkPosterFallback && isMediaRouteUrl(entry.animatedSrc)) {
    return buildMediaPosterUrl(entry.animatedSrc);
  }
  return null;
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
      entry.activePosterSrc = null;
      setImgSrcIfChanged(entry.node, entry.animatedSrc);
    }
    return;
  }

  const shouldPause = shouldEntryPause(entry, forcePause);
  if (shouldPause) {
    const onlyScrollPause = !forcePause && entry.isVisible && !isGloballyPaused() && isScrolling;
    const allowNetworkFallback = !onlyScrollPause;
    const poster = resolvePosterForEntry(entry, allowNetworkFallback);
    if (poster) {
      entry.isPaused = true;
      entry.activePosterSrc = poster;
      setImgSrcIfChanged(entry.node, poster);
    }
  } else if (entry.isPaused) {
    entry.isPaused = false;
    entry.activePosterSrc = null;
    setImgSrcIfChanged(entry.node, entry.animatedSrc);
  }
}

function syncAllEntries(): void {
  for (const entry of trackedEntries) {
    syncEntry(entry);
  }
}

function onGlobalScroll(): void {
  if (typeof document === 'undefined') return;
  if (!isScrolling) {
    isScrolling = true;
    document.documentElement.classList.add('nox-scrolling');
    syncAllEntries();
  }
  if (scrollIdleTimer !== null) {
    clearTimeout(scrollIdleTimer);
  }
  scrollIdleTimer = setTimeout(() => {
    scrollIdleTimer = null;
    if (!isScrolling) return;
    isScrolling = false;
    if (typeof document !== 'undefined') {
      document.documentElement.classList.remove('nox-scrolling');
    }
    syncAllEntries();
  }, SCROLL_IDLE_MS);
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
  window.addEventListener('scroll', onGlobalScroll, { passive: true });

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

  if (scrollIdleTimer !== null) {
    clearTimeout(scrollIdleTimer);
    scrollIdleTimer = null;
  }
  isScrolling = false;

  if (typeof window !== 'undefined') {
    window.removeEventListener('scroll', onGlobalScroll);
  }

  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', syncAllEntries);
    document.documentElement.classList.remove('nox-scrolling');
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
    activePosterSrc: null,
    canvasCaptureFailed: false,
    options: initial,
    isVisible: typeof IntersectionObserver === 'undefined',
    isPaused: false,
    margin: initial.rootMargin || DEFAULT_ROOT_MARGIN,
    unobserve: null,
    onLoad: () => {
      if (entry.isPaused || !isEntryActive(entry)) return;
      if (!entry.options.posterUrl && !entry.canvasCaptureFailed && !posterCache.has(entry.animatedSrc)) {
        captureCanvasPoster(entry);
      }
      if (shouldEntryPause(entry)) {
        syncEntry(entry);
      }
    }
  };

  trackedEntries.add(entry);
  ensureGlobalListeners();
  node.addEventListener('load', entry.onLoad);
  observeEntry(entry);

  if (node.complete && node.naturalWidth > 0 && isEntryActive(entry) && !initial.posterUrl) {
    captureCanvasPoster(entry);
    if (shouldEntryPause(entry)) {
      syncEntry(entry);
    }
  }

  return {
    update(next: GifPerfOptions = {}) {
      const prevMargin = entry.margin;
      entry.options = next;
      const domSrc = node.getAttribute('src') || '';
      if (domSrc && !domSrc.startsWith('data:image/') && domSrc !== entry.activePosterSrc) {
        if (domSrc !== entry.animatedSrc) {
          entry.animatedSrc = domSrc;
          entry.canvasCaptureFailed = false;
          entry.isPaused = false;
          entry.activePosterSrc = null;
        }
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
