/**
 * Event-invalidated cache store for `/api/releases` segmented by HomeMode (`NORMAL` vs `ADULT`).
 * Kept in a leaf server module so both `+server.ts` and `releases-realtime.ts` can mutate it cleanly.
 */
export type ReleaseCacheMode = 'NORMAL' | 'ADULT';

export const RELEASES_API_CACHE_TTL_MS = 60_000;
const MAX_RELEASES_CACHE_SIZE = 100;

type CacheRecord = { expiresAt: number; mode: ReleaseCacheMode; value: unknown };

const releasesCache = new Map<string, CacheRecord>();
const releasesInFlight = new Map<string, { mode: ReleaseCacheMode; superseded: boolean; promise: Promise<unknown> }>();

function pruneReleasesCache(now: number): void {
  for (const [k, item] of releasesCache) {
    if (item.expiresAt <= now) {
      releasesCache.delete(k);
    }
  }
  while (releasesCache.size >= MAX_RELEASES_CACHE_SIZE) {
    const oldestKey = releasesCache.keys().next().value;
    if (!oldestKey) break;
    releasesCache.delete(oldestKey);
  }
}

export function getOrLoadCachedReleases(
  key: string,
  mode: ReleaseCacheMode,
  load: () => Promise<unknown>,
  ttlMs = RELEASES_API_CACHE_TTL_MS
): Promise<unknown> {
  const now = Date.now();
  const hit = releasesCache.get(key);
  if (hit && hit.expiresAt > now) {
    return Promise.resolve(hit.value);
  }
  const existingFlight = releasesInFlight.get(key);
  if (existingFlight && !existingFlight.superseded) {
    return existingFlight.promise;
  }

  if (releasesCache.size >= MAX_RELEASES_CACHE_SIZE) {
    pruneReleasesCache(now);
  }

  const flightState = { mode, superseded: false, promise: Promise.resolve() as Promise<unknown> };
  const pending = load()
    .then((value) => {
      if (!flightState.superseded) {
        releasesCache.set(key, { mode, value, expiresAt: Date.now() + ttlMs });
      }
      return value;
    })
    .finally(() => {
      if (releasesInFlight.get(key) === flightState) {
        releasesInFlight.delete(key);
      }
    });
  flightState.promise = pending;
  releasesInFlight.set(key, flightState);
  return pending;
}

export function invalidateReleasesApiCache(mode?: ReleaseCacheMode): number {
  let removed = 0;
  for (const [key, entry] of releasesCache) {
    if (!mode || entry.mode === mode) {
      releasesCache.delete(key);
      removed += 1;
    }
  }
  for (const [key, flight] of releasesInFlight) {
    if (!mode || flight.mode === mode) {
      flight.superseded = true;
      releasesInFlight.delete(key);
    }
  }
  return removed;
}

export function clearReleasesApiCacheForTests(): void {
  releasesCache.clear();
  for (const flight of releasesInFlight.values()) {
    flight.superseded = true;
  }
  releasesInFlight.clear();
}
