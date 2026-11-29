import type { HomeMode } from '$lib/adult-classification';

// Cache publico da home, segmentado por modo e compartilhado para invalidacao imediata.
export type HomeCachePayload = {
  timestamp: number;
  works: any[];
  recentReleases: any[];
  mostReadWorks: any[];
};

export const HOME_CACHE_TTL_MS = 60_000;
export const MAX_LKG_FALLBACK_AGE_MS = 15 * 60 * 1000; // 15-minute maximum safe stale fallback window

const homePublicCache: Record<HomeMode, HomeCachePayload | null> = {
  NORMAL: null,
  ADULT: null
};

export function readHomePublicCache(mode: HomeMode = 'NORMAL'): HomeCachePayload | null {
  return homePublicCache[mode];
}

export function writeHomePublicCache(payload: HomeCachePayload, mode: HomeMode = 'NORMAL'): void {
  homePublicCache[mode] = payload;
}

export function invalidateHomePublicCache(mode?: HomeMode): void {
  if (mode) {
    homePublicCache[mode] = null;
    return;
  }
  homePublicCache.NORMAL = null;
  homePublicCache.ADULT = null;
}
