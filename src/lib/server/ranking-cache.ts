import { broadcastClusterInvalidation, registerClusterInvalidator } from '$lib/server/cluster-ipc';

type RankingCache = {
  timestamp: number;
  members: any[];
};

export type RankingPageCachePayload = {
  timestamp: number;
  season: any;
  totalMembers: number;
  totalPages: number;
  currentPage: number;
  members: any[];
  top3: any[];
};

let cachedRanking: RankingCache | null = null;
export const RANKING_CACHE_TTL_MS = 45_000;
export const RANKING_CACHE_SWR_MS = 180_000;
const MAX_RANKING_PAGES_CACHED = 25;
const MAX_FLIGHT_AGE_MS = 8_000;

const rankingPageCache = new Map<number | string, RankingPageCachePayload>();
const rankingFlights = new Map<number | string, { promise: Promise<RankingPageCachePayload>; startedAt: number }>();

export function getCachedRanking(): any[] | null {
  if (cachedRanking && Date.now() - cachedRanking.timestamp < RANKING_CACHE_TTL_MS) {
    return cachedRanking.members;
  }
  return null;
}

export function setCachedRanking(members: any[]) {
  cachedRanking = {
    timestamp: Date.now(),
    members
  };
}

function writeRankingPageCache(page: number | string, payload: RankingPageCachePayload) {
  if (!rankingPageCache.has(page) && rankingPageCache.size >= MAX_RANKING_PAGES_CACHED) {
    const oldest = rankingPageCache.keys().next().value;
    if (oldest !== undefined) rankingPageCache.delete(oldest);
  }
  rankingPageCache.set(page, payload);
}

function runRankingSingleflight(
  page: number | string,
  fetcher: () => Promise<RankingPageCachePayload>
): Promise<RankingPageCachePayload> {
  const existing = rankingFlights.get(page);
  if (existing && Date.now() - existing.startedAt < MAX_FLIGHT_AGE_MS) {
    return existing.promise;
  }
  const run = fetcher()
    .then((payload) => {
      if (payload.members.length > 0 || payload.totalMembers === 0) {
        writeRankingPageCache(page, payload);
      }
      return payload;
    })
    .finally(() => {
      if (rankingFlights.get(page)?.promise === run) {
        rankingFlights.delete(page);
      }
    });
  rankingFlights.set(page, { promise: run, startedAt: Date.now() });
  return run;
}

export async function getOrFetchRankingPage(
  page: number | string,
  fetcher: () => Promise<RankingPageCachePayload>,
  bgFetcher?: () => Promise<RankingPageCachePayload>
): Promise<RankingPageCachePayload> {
  const now = Date.now();
  const cached = rankingPageCache.get(page);
  if (cached) {
    const age = now - cached.timestamp;
    if (age < RANKING_CACHE_TTL_MS) {
      return cached;
    }
    if (age < RANKING_CACHE_SWR_MS) {
      const isTest =
        typeof process !== 'undefined' && (process.env?.VITEST === 'true' || process.env?.NODE_ENV === 'test');
      if (!isTest) {
        void runRankingSingleflight(page, bgFetcher || fetcher).catch(() => {});
      }
      return cached;
    }
  }
  return runRankingSingleflight(page, fetcher);
}

export function invalidateRankingCache() {
  cachedRanking = null;
  rankingPageCache.clear();
  rankingFlights.clear();
  broadcastClusterInvalidation('ranking');
}

registerClusterInvalidator('ranking', () => {
  cachedRanking = null;
  rankingPageCache.clear();
  rankingFlights.clear();
});
