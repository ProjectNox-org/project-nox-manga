import type { HomeMode } from '$lib/adult-classification';
import { broadcastClusterInvalidation, registerClusterInvalidator } from '$lib/server/cluster-ipc';

// Cache publico da home, segmentado por modo e compartilhado para invalidacao imediata.
export type HomeCachePayload = {
  timestamp: number;
  works: any[];
  recentReleases: any[];
  mostReadWorks: any[];
};

export const HOME_CACHE_TTL_MS = 30_000;
export const HOME_CACHE_SWR_MS = 120_000;
export const MAX_LKG_FALLBACK_AGE_MS = 15 * 60 * 1000; // 15-minute maximum safe stale fallback window
const MAX_HOME_FLIGHT_AGE_MS = 10_000;

const homePublicCache: Record<HomeMode, HomeCachePayload | null> = {
  NORMAL: null,
  ADULT: null
};

const homeInFlight = new Map<HomeMode, { promise: Promise<HomeCachePayload | null>; startedAt: number }>();

export function readHomePublicCache(mode: HomeMode = 'NORMAL'): HomeCachePayload | null {
  return homePublicCache[mode];
}

export function writeHomePublicCache(payload: HomeCachePayload, mode: HomeMode = 'NORMAL'): void {
  homePublicCache[mode] = payload;
}

export function runHomeSingleflight(
  mode: HomeMode,
  fetcher: () => Promise<HomeCachePayload | null>
): Promise<HomeCachePayload | null> {
  const existing = homeInFlight.get(mode);
  if (existing && Date.now() - existing.startedAt < MAX_HOME_FLIGHT_AGE_MS) {
    return existing.promise;
  }
  const run = fetcher()
    .then((payload) => {
      if (payload) {
        writeHomePublicCache(payload, mode);
      }
      return payload;
    })
    .finally(() => {
      if (homeInFlight.get(mode)?.promise === run) {
        homeInFlight.delete(mode);
      }
    });
  homeInFlight.set(mode, { promise: run, startedAt: Date.now() });
  return run;
}

export function invalidateHomePublicCache(mode?: HomeMode): void {
  if (mode) {
    homePublicCache[mode] = null;
    homeInFlight.delete(mode);
    broadcastClusterInvalidation('home', mode);
    return;
  }
  homePublicCache.NORMAL = null;
  homePublicCache.ADULT = null;
  homeInFlight.clear();
  broadcastClusterInvalidation('home');
}

registerClusterInvalidator('home', (key) => {
  if (key === 'NORMAL' || key === 'ADULT') {
    homePublicCache[key] = null;
    homeInFlight.delete(key);
    return;
  }
  homePublicCache.NORMAL = null;
  homePublicCache.ADULT = null;
  homeInFlight.clear();
});
