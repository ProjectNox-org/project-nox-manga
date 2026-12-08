export type PerfTier = 0 | 1 | 2 | 3;

export interface AdaptiveBudget {
  tier: PerfTier;
  isConstrainedNetwork: boolean;
  isUltraSlowNetwork: boolean;
  saveData: boolean;
  prefersReducedMotion: boolean;
  allowParticles: boolean;
  allowBackdropBlur: boolean;
  allowHeavySvgAnimations: boolean;
  gifAutoPlay: boolean;
  gifDefaultPosterInLists: boolean;
  readerDomWindowBack: number;
  readerDomWindowAhead: number;
  readerDecodeWindow: number;
  readerPrefetchLookahead: number;
  readerPrefetchConcurrency: number;
  readerAdultBlobLru: number;
  readerNextChapterPages: number;
  readerPreloadRootMargin: string;
}

const VALID_TIERS = new Set([0, 1, 2, 3]);
let currentTier: PerfTier | null = null;
const listeners = new Set<(tier: PerfTier, budget: AdaptiveBudget) => void>();
let monitorStarted = false;

function readNavigatorSignals() {
  if (typeof navigator === 'undefined' || typeof window === 'undefined') {
    return {
      memoryGb: 4,
      cores: 4,
      effectiveType: '4g',
      downlink: 10,
      rtt: 40,
      saveData: false,
      reducedMotion: false,
      isCoarseMobile: false
    };
  }
  const nav = navigator as any;
  const conn = nav.connection || nav.mozConnection || nav.webkitConnection;
  const rawMem = Number(nav.deviceMemory || 0);
  const cores = Number(nav.hardwareConcurrency || 0);
  const reducedMotion = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
  const isCoarseMobile =
    Boolean(window.matchMedia?.('(pointer: coarse)')?.matches) || (window.innerWidth || 1024) <= 768;

  // Firefox & Safari omit deviceMemory; infer conservatively from cores + viewport class
  const memoryGb = rawMem > 0 ? rawMem : cores > 0 && cores <= 2 ? 2 : isCoarseMobile ? 4 : 8;

  return {
    memoryGb,
    cores: cores > 0 ? cores : 4,
    effectiveType: String(conn?.effectiveType || '4g').toLowerCase(),
    downlink: Number(conn?.downlink || 10),
    rtt: Number(conn?.rtt || 40),
    saveData: Boolean(conn?.saveData),
    reducedMotion,
    isCoarseMobile
  };
}

export function computeInitialPerfTier(): PerfTier {
  if (typeof document !== 'undefined') {
    const pre = Number(document.documentElement.dataset.perfTier);
    if (VALID_TIERS.has(pre)) return pre as PerfTier;
  }

  const s = readNavigatorSignals();
  if (
    s.reducedMotion ||
    s.saveData ||
    s.memoryGb <= 1.5 ||
    s.cores <= 2 ||
    s.effectiveType === 'slow-2g' ||
    s.effectiveType === '2g'
  ) {
    return 0;
  }
  if (
    s.memoryGb <= 2.5 ||
    s.effectiveType === '3g' ||
    (s.isCoarseMobile && s.cores <= 4 && s.memoryGb <= 3) ||
    s.downlink < 1.8
  ) {
    return 1;
  }
  if (s.memoryGb >= 6 && s.cores >= 6 && !s.isCoarseMobile && s.effectiveType === '4g' && s.downlink >= 5) {
    return 3;
  }
  return 2;
}

function applyTierToDom(tier: PerfTier): void {
  if (typeof document === 'undefined') return;
  document.documentElement.dataset.perfTier = String(tier);
}

export function getPerfTier(): PerfTier {
  if (currentTier === null) {
    currentTier = computeInitialPerfTier();
    applyTierToDom(currentTier);
  }
  return currentTier;
}

export function stepDownPerfTier(): PerfTier {
  const cur = getPerfTier();
  if (cur <= 0) return 0;
  const next = (cur - 1) as PerfTier;
  currentTier = next;
  applyTierToDom(next);
  const budget = getAdaptiveBudget();
  for (const fn of listeners) {
    try {
      fn(next, budget);
    } catch {
      /* isolate subscriber */
    }
  }
  return next;
}

export function getAdaptiveBudget(explicitTier?: PerfTier): AdaptiveBudget {
  const tier = explicitTier ?? getPerfTier();
  const s = readNavigatorSignals();
  const isUltraSlowNetwork = s.saveData || s.effectiveType === 'slow-2g' || s.effectiveType === '2g';
  const isConstrainedNetwork = isUltraSlowNetwork || s.effectiveType === '3g' || s.downlink < 2;

  if (tier === 0) {
    return {
      tier,
      isConstrainedNetwork: true,
      isUltraSlowNetwork,
      saveData: s.saveData,
      prefersReducedMotion: s.reducedMotion,
      allowParticles: false,
      allowBackdropBlur: false,
      allowHeavySvgAnimations: false,
      gifAutoPlay: !s.reducedMotion && !s.saveData,
      gifDefaultPosterInLists: true,
      readerDomWindowBack: 2,
      readerDomWindowAhead: 3,
      readerDecodeWindow: 2,
      readerPrefetchLookahead: isUltraSlowNetwork ? 6 : 16,
      readerPrefetchConcurrency: 2,
      readerAdultBlobLru: 12,
      readerNextChapterPages: isUltraSlowNetwork ? 0 : 1,
      readerPreloadRootMargin: '600px 0px'
    };
  }

  if (tier === 1) {
    return {
      tier,
      isConstrainedNetwork,
      isUltraSlowNetwork,
      saveData: s.saveData,
      prefersReducedMotion: s.reducedMotion,
      allowParticles: false,
      allowBackdropBlur: false,
      allowHeavySvgAnimations: true,
      gifAutoPlay: !s.reducedMotion,
      gifDefaultPosterInLists: true,
      readerDomWindowBack: 3,
      readerDomWindowAhead: 5,
      readerDecodeWindow: 4,
      readerPrefetchLookahead: isUltraSlowNetwork ? 10 : 40,
      readerPrefetchConcurrency: isConstrainedNetwork ? 2 : 3,
      readerAdultBlobLru: 14,
      readerNextChapterPages: isUltraSlowNetwork ? 0 : 2,
      readerPreloadRootMargin: '800px 0px'
    };
  }

  if (tier === 2) {
    return {
      tier,
      isConstrainedNetwork,
      isUltraSlowNetwork,
      saveData: s.saveData,
      prefersReducedMotion: s.reducedMotion,
      allowParticles: !s.reducedMotion && !s.isCoarseMobile,
      allowBackdropBlur: !s.isCoarseMobile,
      allowHeavySvgAnimations: true,
      gifAutoPlay: !s.reducedMotion,
      gifDefaultPosterInLists: false,
      readerDomWindowBack: 6,
      readerDomWindowAhead: 8,
      readerDecodeWindow: 8,
      readerPrefetchLookahead: isConstrainedNetwork ? 24 : 120,
      readerPrefetchConcurrency: isConstrainedNetwork ? 3 : 5,
      readerAdultBlobLru: 20,
      readerNextChapterPages: isConstrainedNetwork ? 1 : 3,
      readerPreloadRootMargin: '1400px 0px'
    };
  }

  // Tier 3 (High-end desktop / flagship tablet or phone with strong CPU + RAM + network)
  return {
    tier,
    isConstrainedNetwork,
    isUltraSlowNetwork,
    saveData: s.saveData,
    prefersReducedMotion: s.reducedMotion,
    allowParticles: !s.reducedMotion,
    allowBackdropBlur: true,
    allowHeavySvgAnimations: true,
    gifAutoPlay: !s.reducedMotion,
    gifDefaultPosterInLists: false,
    readerDomWindowBack: 8,
    readerDomWindowAhead: 12,
    readerDecodeWindow: 10,
    readerPrefetchLookahead: isConstrainedNetwork ? 32 : 250,
    readerPrefetchConcurrency: isConstrainedNetwork ? 4 : 6,
    readerAdultBlobLru: 26,
    readerNextChapterPages: isConstrainedNetwork ? 2 : 5,
    readerPreloadRootMargin: '2000px 0px'
  };
}

export function subscribePerfTier(cb: (tier: PerfTier, budget: AdaptiveBudget) => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/**
 * Runtime adaptive monitor: observes frame budget & long tasks and steps down 1 tier
 * if sustained jank occurs, plus reacts to navigator.connection changes.
 */
export function startAdaptivePerfMonitor(): () => void {
  if (typeof window === 'undefined' || monitorStarted) return () => {};
  monitorStarted = true;
  getPerfTier();

  let slowLongTasks = 0;
  let lastResetAt = performance.now();
  let observer: PerformanceObserver | null = null;

  if (typeof PerformanceObserver !== 'undefined') {
    try {
      observer = new PerformanceObserver((list) => {
        const now = performance.now();
        if (now - lastResetAt > 4000) {
          slowLongTasks = 0;
          lastResetAt = now;
        }
        for (const entry of list.getEntries()) {
          if (entry.duration >= 120) {
            slowLongTasks += 1;
          }
        }
        if (slowLongTasks >= 4) {
          slowLongTasks = 0;
          lastResetAt = now;
          stepDownPerfTier();
        }
      });
      observer.observe({ type: 'longtask', buffered: false });
    } catch {
      observer = null;
    }
  }

  const conn = (navigator as any)?.connection;
  const onConnChange = () => {
    const recomputed = computeInitialPerfTier();
    if (recomputed !== currentTier) {
      currentTier = recomputed;
      applyTierToDom(recomputed);
      const budget = getAdaptiveBudget(recomputed);
      for (const fn of listeners) {
        try {
          fn(recomputed, budget);
        } catch {
          /* ignore */
        }
      }
    }
  };
  conn?.addEventListener?.('change', onConnChange);

  return () => {
    monitorStarted = false;
    observer?.disconnect();
    conn?.removeEventListener?.('change', onConnChange);
  };
}

export function resetPerfTierForTests(): void {
  currentTier = null;
  monitorStarted = false;
  listeners.clear();
}
