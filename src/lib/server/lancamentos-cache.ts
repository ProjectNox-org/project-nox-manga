import { broadcastClusterInvalidation, registerClusterInvalidator } from '$lib/server/cluster-ipc';

/**
 * Event-invalidated coordinated cache for `/lancamentos` SSR pages.
 * Safety TTL ceiling (60s) protects memory while DB publication events invalidate immediately (<5ms)
 * via PG LISTEN/NOTIFY + cross-worker cluster IPC without stale wait.
 */
export const LANCAMENTOS_PAGE1_TTL_MS = 60_000;
export const LANCAMENTOS_DEEP_PAGE_TTL_MS = 60_000;
const MAX_LANCAMENTOS_CACHE_ENTRIES = 24;

type CacheEntry = { timestamp: number; generation: number; result: any };

const lancamentosCache = new Map<string, CacheEntry>();
const lancamentosInFlight = new Map<string, Promise<any>>();
let cacheGeneration = 0;

export function getLancamentosCacheTtl(page: number): number {
  return page <= 1 ? LANCAMENTOS_PAGE1_TTL_MS : LANCAMENTOS_DEEP_PAGE_TTL_MS;
}

export function readLancamentosCache(key: string, page: number): any | null {
  const entry = lancamentosCache.get(key);
  if (!entry) return null;
  if (entry.generation !== cacheGeneration) {
    lancamentosCache.delete(key);
    return null;
  }
  if (Date.now() - entry.timestamp >= getLancamentosCacheTtl(page)) {
    return null;
  }
  return entry.result;
}

export function writeLancamentosCache(key: string, result: any, generation: number): void {
  if (generation !== cacheGeneration) return;
  if (!lancamentosCache.has(key) && lancamentosCache.size >= MAX_LANCAMENTOS_CACHE_ENTRIES) {
    const oldest = lancamentosCache.keys().next().value;
    if (oldest !== undefined) lancamentosCache.delete(oldest);
  }
  lancamentosCache.set(key, { timestamp: Date.now(), generation, result });
}

export function getOrRunLancamentosFlight<T>(key: string, fetcher: (generation: number) => Promise<T>): Promise<T> {
  const existing = lancamentosInFlight.get(key);
  if (existing) return existing as Promise<T>;
  const gen = cacheGeneration;
  const pending = Promise.resolve()
    .then(() => fetcher(gen))
    .finally(() => lancamentosInFlight.delete(key));
  lancamentosInFlight.set(key, pending);
  return pending;
}

export function invalidateLancamentosCacheLocal(): void {
  cacheGeneration += 1;
  lancamentosCache.clear();
  lancamentosInFlight.clear();
}

export function invalidateLancamentosCache(): void {
  invalidateLancamentosCacheLocal();
  broadcastClusterInvalidation('lancamentos');
}

registerClusterInvalidator('lancamentos', () => {
  invalidateLancamentosCacheLocal();
});
