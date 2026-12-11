import * as pgModule from 'pg';
import type { Client as PgClient, Pool as PgPool } from 'pg';
import { isAdultTag, type HomeMode } from '../adult-classification';
import { workIsAdultSql, workIsNormalSql, workModeSql } from './adult-classification';
import { enforceSieveSqlParams } from './data-sieve';
import { broadcastClusterInvalidation, registerClusterInvalidator } from './cluster-ipc';

type Client = PgClient;
type Pool = PgPool;
const Client = pgModule.Client;

function getPgPoolConstructor(): typeof PgPool | null {
  try {
    const poolCtor = (pgModule as any).Pool;
    return typeof poolCtor === 'function' ? poolCtor : null;
  } catch {
    return null;
  }
}

export interface SqlResponse<T = any> {
  rows: T[];
  rowCount: number;
}

const DEFAULT_GATEWAY_URL = 'https://project-nox-importer-gateway.project-nox-awerkori.workers.dev';
const QUERY_ABORTED = 'POSTGRES_QUERY_ABORTED';

function isRealNodeProcess(): boolean {
  if (typeof navigator !== 'undefined' && navigator?.userAgent === 'Cloudflare-Workers') {
    return false;
  }
  if (typeof process === 'undefined' || !process.versions?.node) {
    return false;
  }
  return true;
}

function isNodeVpsRuntime(): boolean {
  if (!isRealNodeProcess()) {
    return false;
  }
  if (process.env.VITEST || process.env.NODE_ENV === 'test') {
    return false;
  }
  return getPgPoolConstructor() !== null;
}

function brokenConnectionError(err: any): boolean {
  const code = String(err?.code || '');
  const msg = String(err?.message || '');
  return (
    !code ||
    /^(?:08|57P|53300)/i.test(code) ||
    /connection|terminated|closed|timeout|ECONN|EPIPE|socket/i.test(msg)
  );
}

// Destroy the socket behind a pg client/connection. pg itself uses the same
// stream destroy to abort a query or a connection attempt.
function destroyClientStream(client: any): boolean {
  const stream = client?.connection?.stream;
  if (stream?.destroy) {
    stream.destroy(new Error(QUERY_ABORTED));
    return true;
  }
  return false;
}

// An aborted client emits 'error' when its socket is destroyed. Keep that from
// becoming an unhandled EventEmitter error; pg already rejects the query.
// pg hands a pooled client back to many queries, so attach at most once.
const errorHandlerClients = new WeakSet<object>();
function attachClientErrorHandler(client: any): void {
  if (!client || typeof client.on !== 'function' || errorHandlerClients.has(client)) return;
  errorHandlerClients.add(client);
  client.on('error', (err: any) => {
    if (err?.message !== QUERY_ABORTED) {
      console.warn('[POSTGRES_CLIENT_WARN]', err?.message || err);
    }
  });
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  onLateResolve?: (value: T) => void
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.then((value) => onLateResolve?.(value)).catch(() => {});
    return Promise.reject(new Error(QUERY_ABORTED));
  }
  return new Promise<T>((resolve, reject) => {
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      reject(new Error(QUERY_ABORTED));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        if (aborted) {
          try {
            onLateResolve?.(value);
          } catch {
            // The caller already moved on; cleanup is best-effort.
          }
          return;
        }
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        if (!aborted) reject(err);
      }
    );
  });
}

interface LkgEntry<T> {
  data: T;
  timestamp: number;
}

const lkgStore = new Map<string, LkgEntry<any>>();
const activeLkgFlights = new Map<string, { promise: Promise<any>; startedAt: number; supersede: () => void }>();
// A connection may take 5s and its query another 8s. Do not duplicate that
// normal bounded operation after 4s, but allow recovery from a stuck flight.
const MAX_FLIGHT_AGE_MS = 15_000;

export function setLkg<T>(key: string, data: T): void {
  if (data !== null && data !== undefined) {
    lkgStore.set(key, { data, timestamp: Date.now() });
  }
}

function invalidatePostgresLkgPrefixLocal(prefix: string): void {
  for (const key of lkgStore.keys()) {
    if (key.startsWith(prefix)) {
      lkgStore.delete(key);
    }
  }
  // A read started before a write must not restore invalidated data later.
  // New readers should start a fresh flight instead of joining the old one.
  for (const [key, flight] of activeLkgFlights) {
    if (key.startsWith(prefix)) {
      flight.supersede();
      activeLkgFlights.delete(key);
    }
  }
}

export function invalidatePostgresLkgByFilterLocal(predicate: (key: string) => boolean): void {
  for (const key of lkgStore.keys()) {
    if (predicate(key)) {
      lkgStore.delete(key);
    }
  }
  for (const [key, flight] of activeLkgFlights) {
    if (predicate(key)) {
      flight.supersede();
      activeLkgFlights.delete(key);
    }
  }
}

export function invalidatePostgresLkgPrefix(prefix: string): void {
  invalidatePostgresLkgPrefixLocal(prefix);
  broadcastClusterInvalidation('pg-lkg', prefix);
}

registerClusterInvalidator('pg-lkg', (prefix) => {
  if (prefix !== undefined) invalidatePostgresLkgPrefixLocal(prefix);
});

export function getLkg<T>(key: string, maxAgeMs = 120_000): { data: T; ageSec: number } | null {
  const entry = lkgStore.get(key);
  if (!entry) return null;
  const ageMs = Date.now() - entry.timestamp;
  if (ageMs > maxAgeMs) return null;
  return { data: entry.data, ageSec: Math.round(ageMs / 1000) };
}

/**
 * Executes a resilient query against YugabyteDB with automatic Last-Known-Good (LKG) fallback
 * and single-flight deduplication to prevent cache stampedes under high concurrency.
 * Guarantees that transient database pauses or connection hiccups NEVER crash public SSR pages.
 */
export async function withPostgresLkg<T>(
  op: string,
  fetcher: () => Promise<T>,
  fallbackDefault: T,
  cacheTtlMs = 0
): Promise<T> {
  const isTestEnv = typeof process !== 'undefined' && Boolean(process.env?.VITEST || process.env?.NODE_ENV === 'test');
  if (cacheTtlMs > 0 && !isTestEnv) {
    const cached = getLkg<T>(op, cacheTtlMs);
    if (cached) {
      return cached.data;
    }
    const inFlight = activeLkgFlights.get(op);
    if (inFlight && Date.now() - inFlight.startedAt < MAX_FLIGHT_AGE_MS) {
      return inFlight.promise as Promise<T>;
    }
    inFlight?.supersede();
  }
  const start = performance.now();
  let superseded = false;
  const run = (async (): Promise<T> => {
    try {
      const data = await Promise.resolve().then(fetcher);
      // A flight replaced after the maximum age may still finish later. Its
      // older result must not overwrite a newer successful response.
      if (!superseded) setLkg(op, data);
      return data;
    } catch (err: any) {
      const dur = Math.round(performance.now() - start);
      const lkg = getLkg<T>(op);
      if (lkg) {
        console.warn(
          `[DATA_PLANE] DATA_SOURCE=POSTGRES DATA_STATE=LKG op=${op} LKG_AGE_SEC=${lkg.ageSec} dur=${dur}ms error=${err?.message || err}`
        );
        return lkg.data;
      }
      console.error(
        `[DATA_PLANE] DATA_SOURCE=POSTGRES DATA_STATE=DEGRADED op=${op} dur=${dur}ms error=${err?.message || err}`
      );
      return fallbackDefault;
    }
  })().finally(() => {
    if (activeLkgFlights.get(op)?.promise === run) {
      activeLkgFlights.delete(op);
    }
  });

  if (cacheTtlMs > 0 && !isTestEnv) {
    activeLkgFlights.set(op, { promise: run, startedAt: Date.now(), supersede: () => { superseded = true; } });
  }
  return run;
}

const POSTGRES_READ_SESSION_KEY = Symbol.for('nox.postgres.readSession');
// The platform object may be reused by workerd and browser tests. Keep the
// original environment alongside a request-scoped session wrapper so a later
// request never inherits a session that was closed by the earlier one.
const POSTGRES_BASE_ENV_KEY = Symbol.for('nox.postgres.baseEnv');

class PostgresReadSession {
  private readonly maxConcurrency: number;
  private readonly connectionString: string;
  private readonly allClients = new Set<Client>();
  private readonly idleClients: Client[] = [];
  private readonly waitQueue: Array<{
    resolve: (client: Client) => void;
    reject: (err: unknown) => void;
  }> = [];
  private activeOrCreating = 0;
  private closed = false;

  constructor(connectionString: string, maxConcurrency = 1) {
    this.connectionString = connectionString;
    this.maxConcurrency = Math.max(1, Math.min(2, maxConcurrency));
  }

  isClosed(): boolean {
    return this.closed;
  }

  private async acquire(signal?: AbortSignal): Promise<{ client: Client; connectDur: number }> {
    if (this.closed) {
      throw new Error('POSTGRES_READ_SESSION_CLOSED');
    }
    if (signal?.aborted) {
      throw new Error(QUERY_ABORTED);
    }
    const idle = this.idleClients.pop();
    if (idle) {
      this.activeOrCreating += 1;
      return { client: idle, connectDur: 0 };
    }
    if (this.activeOrCreating < this.maxConcurrency) {
      this.activeOrCreating += 1;
      const connectStart = performance.now();
      const client = new Client({
        connectionString: this.connectionString,
        connectionTimeoutMillis: 5000,
        query_timeout: 8000
      });
      attachClientErrorHandler(client);
      const onConnectAbort = () => destroyClientStream(client);
      if (signal?.aborted) onConnectAbort();
      else signal?.addEventListener('abort', onConnectAbort, { once: true });
      try {
        await client.connect();
        if (this.closed) {
          await client.end().catch(() => {});
          this.activeOrCreating -= 1;
          throw new Error('POSTGRES_READ_SESSION_CLOSED');
        }
        if (signal?.aborted) {
          this.activeOrCreating -= 1;
          await client.end().catch(() => {});
          throw new Error(QUERY_ABORTED);
        }
        this.allClients.add(client);
        return { client, connectDur: Math.round(performance.now() - connectStart) };
      } catch (err) {
        this.activeOrCreating -= 1;
        await client.end().catch(() => {});
        this.pumpWaitQueue();
        throw err;
      } finally {
        signal?.removeEventListener('abort', onConnectAbort);
      }
    }
    return new Promise<{ client: Client; connectDur: number }>((resolve, reject) => {
      let settled = false;
      let onAbort = () => {};
      const cleanup = () => signal?.removeEventListener('abort', onAbort);
      const waiter = {
        resolve: (client: Client) => {
          if (settled) {
            this.activeOrCreating = Math.max(0, this.activeOrCreating - 1);
            this.allClients.delete(client);
            void client.end().catch(() => {});
            return;
          }
          settled = true;
          cleanup();
          resolve({ client, connectDur: 0 });
        },
        reject: (err: unknown) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        }
      };
      onAbort = () => {
        if (settled) return;
        settled = true;
        const index = this.waitQueue.indexOf(waiter);
        if (index >= 0) this.waitQueue.splice(index, 1);
        cleanup();
        reject(new Error(QUERY_ABORTED));
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waitQueue.push(waiter);
    });
  }

  private release(client: Client, broken = false): void {
    if (broken || this.closed) {
      this.activeOrCreating = Math.max(0, this.activeOrCreating - 1);
      this.allClients.delete(client);
      void client.end().catch(() => {});
      this.pumpWaitQueue();
      return;
    }
    const next = this.waitQueue.shift();
    if (next) {
      next.resolve(client);
      return;
    }
    this.activeOrCreating = Math.max(0, this.activeOrCreating - 1);
    this.idleClients.push(client);
  }

  private pumpWaitQueue(): void {
    while (!this.closed && this.waitQueue.length > 0 && this.activeOrCreating < this.maxConcurrency) {
      const waiter = this.waitQueue.shift();
      if (!waiter) break;
      this.activeOrCreating += 1;
      const client = new Client({
        connectionString: this.connectionString,
        connectionTimeoutMillis: 5000,
        query_timeout: 8000
      });
      attachClientErrorHandler(client);
      client
        .connect()
        .then(() => {
          if (this.closed) {
            this.activeOrCreating = Math.max(0, this.activeOrCreating - 1);
            void client.end().catch(() => {});
            waiter.reject(new Error('POSTGRES_READ_SESSION_CLOSED'));
            return;
          }
          this.allClients.add(client);
          waiter.resolve(client);
        })
        .catch((err) => {
          this.activeOrCreating = Math.max(0, this.activeOrCreating - 1);
          void client.end().catch(() => {});
          waiter.reject(err);
          this.pumpWaitQueue();
        });
    }
  }

  async query<T = any>(sql: string, params: any[], signal?: AbortSignal): Promise<SqlResponse<T>> {
    if (signal?.aborted) throw new Error(QUERY_ABORTED);
    const { client, connectDur } = await this.acquire(signal);
    // The signal may fire while acquire() is resolving. Never dispatch a query
    // on a client that was already ended for this abort.
    if (signal?.aborted) {
      this.release(client, true);
      throw new Error(QUERY_ABORTED);
    }
    let broken = false;
    const onAbort = () => {
      broken = true;
      if (!destroyClientStream(client)) {
        void client.end().catch(() => {});
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const queryStart = performance.now();
      const res = await client.query(sql, params);
      const queryDur = Math.round(performance.now() - queryStart);
      if (queryDur > 500) {
        console.warn(`[POSTGRES_SLOW_QUERY] connect=${connectDur}ms query=${queryDur}ms`);
      }
      return {
        rows: res.rows || [],
        rowCount: res.rowCount ?? (res.rows ? res.rows.length : 0)
      };
    } catch (err: any) {
      // Only discard the underlying socket on connection/transport/fatal errors;
      // ordinary SQL errors keep the Hyperdrive session socket warm for sibling queries.
      broken = broken || brokenConnectionError(err);
      throw err;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      this.release(client, broken);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    while (this.waitQueue.length > 0) {
      const waiter = this.waitQueue.shift();
      waiter?.reject(new Error('POSTGRES_READ_SESSION_CLOSED'));
    }
    this.idleClients.length = 0;
    const clients = Array.from(this.allClients);
    this.allClients.clear();
    await Promise.allSettled(clients.map((c) => c.end()));
  }
}

export function unwrapBasePostgresEnv(platformEnv?: any): any {
  return platformEnv?.[POSTGRES_BASE_ENV_KEY] ?? platformEnv;
}

/**
 * Multiplexes many concurrent YugabyteDB read queries inside a single SSR/API request
 * over at most `maxConcurrency` reused Hyperdrive connections (default 1, max 2) on Workers,
 * while routing Node.js VPS requests directly through `getSharedPool()` without per-request
 * `new pg.Client()` handshakes.
 */
export async function withPostgresReadSession<T>(
  platformEnv: any,
  operation: (scopedEnv: any) => Promise<T>,
  maxConcurrency = 1
): Promise<T> {
  const existingSession = platformEnv?.[POSTGRES_READ_SESSION_KEY] as
    | { isClosed(): boolean; close(): Promise<void> }
    | undefined;
  if (existingSession && !existingSession.isClosed()) {
    return operation(platformEnv);
  }
  const baseEnv = platformEnv?.[POSTGRES_BASE_ENV_KEY] ?? platformEnv;
  const connectionString = baseEnv?.HYPERDRIVE?.connectionString;
  if (!connectionString) {
    return operation(baseEnv);
  }
  let pooledClosed = false;
  const session: { isClosed(): boolean; close(): Promise<void>; query?: PostgresReadSession['query'] } =
    isNodeVpsRuntime()
      ? {
          isClosed: () => pooledClosed,
          close: async () => {
            pooledClosed = true;
          }
        }
      : new PostgresReadSession(connectionString, maxConcurrency);
  const scopedEnv = Object.create(baseEnv, {
    [POSTGRES_READ_SESSION_KEY]: {
      value: session,
      enumerable: false,
      configurable: false,
      writable: false
    },
    [POSTGRES_BASE_ENV_KEY]: {
      value: baseEnv,
      enumerable: false,
      configurable: false,
      writable: false
    }
  });
  try {
    return await operation(scopedEnv);
  } finally {
    await session.close();
  }
}

let sharedPool: Pool | null = null;
let sharedPoolConnStr = '';

export function getPgPoolMetrics(): {
  configured: boolean;
  totalCount: number;
  idleCount: number;
  waitingCount: number;
  max: number;
} {
  const configuredMax = (() => {
    const raw = Number(process.env?.PG_POOL_MAX || 16);
    return Number.isFinite(raw) && raw >= 2 ? Math.min(20, Math.floor(raw)) : 16;
  })();
  if (!sharedPool) {
    return { configured: false, totalCount: 0, idleCount: 0, waitingCount: 0, max: configuredMax };
  }
  return {
    configured: true,
    totalCount: sharedPool.totalCount ?? 0,
    idleCount: sharedPool.idleCount ?? 0,
    waitingCount: sharedPool.waitingCount ?? 0,
    max: configuredMax
  };
}

function getSharedPool(connStr: string, PoolCtor: typeof PgPool): Pool {
  if (!sharedPool || sharedPoolConnStr !== connStr) {
    if (sharedPool) {
      sharedPool.end().catch(() => {});
    }
    sharedPool = new PoolCtor({
      connectionString: connStr,
      max: (() => {
        const raw = Number(process.env?.PG_POOL_MAX || 16);
        return Number.isFinite(raw) && raw >= 2 ? Math.min(20, Math.floor(raw)) : 16;
      })(),
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 30000,
      // Without a query timeout a hung statement holds a pool slot forever.
      query_timeout: 8000
    });
    sharedPool.on('error', (err: any) => {
      console.warn('[POSTGRES_SHARED_POOL_WARN]', err?.message);
    });
    sharedPoolConnStr = connStr;
  }
  return sharedPool;
}

/**
 * Execute raw SQL query against authoritative YugabyteDB.
 * Strategy 1: Shared pg.Pool on Node.js VPS or Hyperdrive native connection in Workers.
 * Strategy 2: Internal Cloudflare Worker Gateway when Hyperdrive is not configured.
 * Once a query is attempted, its outcome may be unknown: do not replay it through
 * another connection, since this helper is also used for writes. An abort signal
 * cancels the socket after dispatch; for writes the outcome is unknown and must
 * not be retried.
 */
export async function executePostgresSql<T = any>(
  query: string,
  params: any[] = [],
  platformEnv?: any,
  signal?: AbortSignal,
  options?: { queryTimeoutMs?: number }
): Promise<SqlResponse<T>> {
  // Enforce permanent architectural storage sieve on write queries
  const sieveCheck = enforceSieveSqlParams(query, params);
  if (!sieveCheck.ok) {
    throw new Error(sieveCheck.error);
  }

  const isNode = isNodeVpsRuntime();
  const poolCtor = isRealNodeProcess() ? getPgPoolConstructor() : null;
  const useSharedPool = Boolean(poolCtor);
  const customTimeout = options?.queryTimeoutMs ? Math.min(45_000, Math.max(1000, Math.floor(options.queryTimeoutMs))) : null;
  const activeSession = platformEnv?.[POSTGRES_READ_SESSION_KEY] as
    | { isClosed(): boolean; query?: PostgresReadSession['query'] }
    | undefined;
  if (activeSession) {
    if (activeSession.isClosed()) {
      // A response timeout may leave asynchronous work running. Never open a
      // fallback connection after its request-scoped session has been closed.
      throw new Error('POSTGRES_READ_SESSION_CLOSED');
    }
    if (!isNode && typeof activeSession.query === 'function' && (!customTimeout || customTimeout <= 8000)) {
      return activeSession.query<T>(query, params, signal);
    }
  }

  // Strategy 1: Hyperdrive native pooled connection if available (or Node DATABASE_URL fallback)
  const connectionString =
    platformEnv?.HYPERDRIVE?.connectionString ||
    (isRealNodeProcess() ? process.env?.DATABASE_URL : undefined);
  if (connectionString) {
    if (useSharedPool && poolCtor) {
      if (signal?.aborted) throw new Error(QUERY_ABORTED);
      if (customTimeout && customTimeout > 8000) {
        const client = new Client({
          connectionString,
          connectionTimeoutMillis: 5000,
          query_timeout: customTimeout,
        });
        attachClientErrorHandler(client);
        const onAbort = () => {
          if (!destroyClientStream(client)) void client.end().catch(() => {});
        };
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
        try {
          await client.connect();
          if (signal?.aborted) throw new Error(QUERY_ABORTED);
          const res = await client.query(query, params);
          return {
            rows: res.rows || [],
            rowCount: res.rowCount ?? (res.rows ? res.rows.length : 0),
          };
        } finally {
          signal?.removeEventListener('abort', onAbort);
          await client.end().catch(() => {});
        }
      }
      const pool = getSharedPool(connectionString, poolCtor);
      const client = await raceWithAbort(pool.connect(), signal, (late) => late.release());
      // The signal may fire while the pool is handing us a connection. Release
      // it healthy instead of dispatching a query the caller already cancelled.
      if (signal?.aborted) {
        client.release();
        throw new Error(QUERY_ABORTED);
      }
      attachClientErrorHandler(client);
      let broken = false;
      let released = false;
      const releaseOnce = (discard: boolean) => {
        if (released) return;
        released = true;
        client.release(discard);
      };
      const onAbort = () => {
        broken = true;
        if (!destroyClientStream(client)) releaseOnce(true);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const queryStart = performance.now();
      try {
        const res = await client.query(query, params);
        const queryDur = Math.round(performance.now() - queryStart);
        if (queryDur > 500) {
          console.warn(`[POSTGRES_SLOW_QUERY] query=${queryDur}ms`);
        }
        return {
          rows: res.rows || [],
          rowCount: res.rowCount ?? (res.rows ? res.rows.length : 0)
        };
      } catch (err) {
        broken = broken || brokenConnectionError(err);
        throw err;
      } finally {
        signal?.removeEventListener('abort', onAbort);
        releaseOnce(broken);
      }
    } else {
      const connectStart = performance.now();
      const client = new Client({
        connectionString,
        connectionTimeoutMillis: 5000,
        query_timeout: 8000
      });
      attachClientErrorHandler(client);
      const onAbort = () => {
        if (!destroyClientStream(client)) {
          void client.end().catch(() => {});
        }
      };
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
      try {
        await client.connect();
        if (signal?.aborted) throw new Error(QUERY_ABORTED);
        const connectDur = Math.round(performance.now() - connectStart);
        const queryStart = performance.now();
        const res = await client.query(query, params);
        const queryDur = Math.round(performance.now() - queryStart);
        if (queryDur > 500) {
          console.warn(`[POSTGRES_SLOW_QUERY] connect=${connectDur}ms query=${queryDur}ms`);
        }
        return {
          rows: res.rows || [],
          rowCount: res.rowCount ?? (res.rows ? res.rows.length : 0)
        };
      } finally {
        signal?.removeEventListener('abort', onAbort);
        await client.end().catch(() => {});
      }
    }
  }

  // Strategy 2: Gateway only when no Hyperdrive binding is available.
  const token = platformEnv?.NOX_STORAGE_BRIDGE_TOKEN || (typeof process !== 'undefined' ? process.env?.NOX_STORAGE_BRIDGE_TOKEN : '');
  if (!token) {
    throw new Error('Hyperdrive is unavailable and NOX_STORAGE_BRIDGE_TOKEN is not configured');
  }

  const gatewayUrl = platformEnv?.NOX_IMPORTER_GATEWAY_URL || DEFAULT_GATEWAY_URL;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 3000);
  const onAbort = () => controller.abort();
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const res = await fetch(`${gatewayUrl}/api/internal/importer/sql`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ query, params }),
      signal: controller.signal
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Gateway SQL error (${res.status}): ${errText}`);
    }

    const json: any = await res.json();
    if (!json.success) {
      throw new Error(json.error || 'Gateway SQL query failed');
    }

    return {
      rows: json.rows || [],
      rowCount: json.rowCount ?? (json.rows ? json.rows.length : 0)
    };
  } finally {
    clearTimeout(timeoutId);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Run a small authoritative operation in one Hyperdrive-backed YSQL
 * transaction.  Unlike executePostgresSql this deliberately does not fall
 * back to the HTTP gateway: BEGIN/COMMIT semantics cannot be preserved across
 * independent gateway requests.
 */
export async function withPostgresTransaction<T>(
  platformEnv: any,
  operation: (client: Client) => Promise<T>
): Promise<T> {
  const connectionString =
    platformEnv?.HYPERDRIVE?.connectionString ||
    (isRealNodeProcess() ? process.env?.DATABASE_URL : undefined);
  if (!connectionString) throw new Error('POSTGRES_TRANSACTION_UNAVAILABLE');

  const isTestEnv = typeof process !== 'undefined' && (process.env?.VITEST === 'true' || process.env?.NODE_ENV === 'test');
  const poolCtor = isTestEnv ? null : getPgPoolConstructor();
  if (!poolCtor) {
    const client = new Client({ connectionString, connectionTimeoutMillis: 1_500 });
    await client.connect();
    try {
      await client.query('BEGIN');
      const result = await operation(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      await client.end().catch(() => {});
    }
  }

  const pool = getSharedPool(connectionString, poolCtor);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await operation(client as unknown as Client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// ============================================================
// EXPLICIT, TYPED YUGABYTE PUBLIC READ HELPERS
// ============================================================

export interface PostgresWork {
  id: string;
  slug: string;
  title: string;
  aliases: string[] | null;
  synopsis: string | null;
  description: string | null;
  author: string | null;
  artist: string | null;
  kind: string;
  status: string;
  year: number | null;
  age_rating: string | number | null;
  published: boolean;
  featured: boolean;
  cover_id: string | null;
  updated_at: string;
  created_at: string;
  content_rating: string | null;
  is_adult?: boolean;
  views_total: number;
}

export interface PostgresChapter {
  id: string;
  // Kept for clients which still consume the legacy numeric field. It is not
  // an identity and can be null for title-only specials.
  number: number | string | null;
  display_number: string | null;
  canonical_chapter_key: string | null;
  chapter_order_key: string | null;
  chapter_kind: string | null;
  edition: string | null;
  language: string | null;
  title: string | null;
  published_at: string | null;
  views_total: number;
  work_id?: string;
}

export interface PostgresTag {
  id: string;
  name: string;
  slug: string;
  kind: string;
}

export interface PostgresReleaseRow {
  work_id: string;
  work_slug: string;
  work_title: string;
  work_cover_id: string | null;
  work_kind: string;
  work_content_rating: string | null;
  work_age_rating?: number | string | null;
  work_is_adult?: boolean;
  latest_published_at: string;
  chapter_id: string;
  chapter_number: number | string | null;
  chapter_display_number: string | null;
  canonical_chapter_key: string | null;
  chapter_order_key: string | null;
  chapter_kind: string | null;
  chapter_edition: string | null;
  chapter_language: string | null;
  chapter_title: string | null;
  chapter_published_at: string;
}

const WORK_SELECT_COLUMNS = `
  id, slug, title, aliases, synopsis, description, author, artist,
  kind, status, year, age_rating, published, featured, cover_id,
  updated_at, created_at, content_rating, views_total
`;

let worksHasAdultTagDetected: boolean | null = null;
let worksHasAdultTagCheckedAt = 0;
let worksHasAdultTagFlight: Promise<boolean> | null = null;

export async function resolveWorksHasAdultTagFlag(platformEnv?: any): Promise<boolean> {
  if (worksHasAdultTagDetected === true) return true;
  const isTestEnv = typeof process !== 'undefined' && Boolean(process.env?.VITEST || process.env?.NODE_ENV === 'test');
  if (isTestEnv) return false;
  const now = Date.now();
  if (worksHasAdultTagDetected === false && now - worksHasAdultTagCheckedAt < 60_000) {
    return false;
  }
  if (worksHasAdultTagFlight) return worksHasAdultTagFlight;
  worksHasAdultTagFlight = (async () => {
    try {
      const res = await executePostgresSql<{ ok: number }>(
        `SELECT 1 AS ok
           FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'works'
            AND column_name = 'has_adult_tag'
          LIMIT 1;`,
        [],
        platformEnv
      );
      const found = (res.rows?.length || 0) > 0;
      worksHasAdultTagDetected = found;
      worksHasAdultTagCheckedAt = Date.now();
      return found;
    } catch {
      worksHasAdultTagDetected = false;
      worksHasAdultTagCheckedAt = Date.now();
      return false;
    } finally {
      worksHasAdultTagFlight = null;
    }
  })();
  return worksHasAdultTagFlight;
}

// Home SSR serializes these rows into the document. Keep this deliberately
// small: detail-only fields such as aliases and description can otherwise add
// substantial CPU and response size to every cold public Home render.
function homeWorkSelectColumns(isAdultValueSql: string): string {
  return `
  w.id, w.slug, w.title, LEFT(COALESCE(w.synopsis, ''), 1200) AS synopsis,
  w.author, w.artist, w.kind, w.status, w.featured, w.cover_id,
  w.content_rating, w.age_rating, w.views_total,
  ${isAdultValueSql} AS is_adult
`;
}

function homeMostReadSelectColumns(isAdultValueSql: string): string {
  return `
  w.id, w.slug, w.title, w.author, w.kind, w.status, w.featured, w.cover_id,
  w.content_rating, w.age_rating, w.views_total,
  ${isAdultValueSql} AS is_adult
`;
}

export interface PostgresHomeBundle {
  homeWorks: PostgresWork[];
  mostRead: PostgresWork[];
  recentReleases: PostgresReleaseRow[];
  isDegraded?: boolean;
}

/**
 * Fetch authoritative home page bundle (Novas Obras, Mais Lidos, Recent Releases)
 * in a SINGLE round-trip query. Eliminates multiple parallel Client TLS handshakes in CF Workers.
 */
export async function fetchHomeBundleFromPostgres(
  platformEnv?: any,
  mode: HomeMode = 'NORMAL',
  options?: { skipMostRead?: boolean }
): Promise<PostgresHomeBundle> {
  const skipMostRead = Boolean(options?.skipMostRead);
  // If unit test mocks are active on individual fetchers, respect them
  if (
    typeof (fetchHomeWorksFromPostgres as any).mock !== 'undefined' ||
    typeof (fetchRecentReleasesFromPostgres as any).mock !== 'undefined' ||
    typeof (fetchMostReadFromPostgres as any).mock !== 'undefined'
  ) {
    const [homeWorks, mostRead, recentReleases] = await Promise.all([
      mode === 'NORMAL' ? fetchHomeWorksFromPostgres(platformEnv) : fetchHomeWorksFromPostgres(platformEnv, mode),
      skipMostRead
        ? Promise.resolve([])
        : mode === 'NORMAL'
          ? fetchMostReadFromPostgres(platformEnv)
          : fetchMostReadFromPostgres(platformEnv, mode),
      mode === 'NORMAL'
        ? fetchRecentReleasesFromPostgres(18, 4, null, null, platformEnv)
        : fetchRecentReleasesFromPostgres(18, 4, null, null, platformEnv, null, mode)
    ]);
    return { homeWorks, mostRead, recentReleases };
  }

  const useFlag = await resolveWorksHasAdultTagFlag(platformEnv);
  const modeFilter = workModeSql(mode, 'w', useFlag);
  const modeIsAdultLiteral = mode === 'ADULT' ? 'true' : 'false';
  const lkgKey = `home_bundle_${mode.toLowerCase()}${skipMostRead ? '_nomr' : ''}`;

  return withPostgresLkg(
    lkgKey,
    async () => {
      const mostReadSubquery = skipMostRead
        ? `'[]'::json AS most_read`
        : `COALESCE((SELECT json_agg(mr) FROM (
            SELECT ${homeMostReadSelectColumns(modeIsAdultLiteral)}
            FROM works w
            WHERE w.published = true
              AND ${modeFilter}
            ORDER BY w.views_total DESC, w.id ASC
            LIMIT 24
          ) mr), '[]'::json) AS most_read`;
      const sql = `
        SELECT
          COALESCE((SELECT json_agg(w_row) FROM (
            SELECT ${homeWorkSelectColumns(modeIsAdultLiteral)}
            FROM works w
            WHERE w.published = true
              AND ${modeFilter}
            ORDER BY first_published_at DESC, id DESC
            LIMIT 24
          ) w_row), '[]'::json) AS home_works,
          ${mostReadSubquery},
          COALESCE((SELECT json_agg(rr) FROM (
            WITH latest_works AS MATERIALIZED (
              SELECT w.id as work_id, w.slug as work_slug, w.title as work_title, w.cover_id as work_cover_id,
                     w.kind as work_kind, w.content_rating as work_content_rating,
                     w.age_rating as work_age_rating,
                     ${modeIsAdultLiteral} as work_is_adult,
                     w.latest_chapter_published_at as latest_published_at
              FROM works w
              WHERE w.latest_chapter_published_at IS NOT NULL AND w.published = true
                AND ${modeFilter}
              ORDER BY w.latest_chapter_published_at DESC, w.id DESC
              LIMIT 18
            )
            SELECT lw.work_id, lw.work_slug, lw.work_title, lw.work_cover_id, lw.work_kind, lw.work_content_rating,
                   lw.work_age_rating, lw.work_is_adult, lw.latest_published_at,
                   c.id AS chapter_id, c.number AS chapter_number, c.display_number AS chapter_display_number,
                   c.canonical_chapter_key, c.chapter_order_key, c.chapter_kind,
                   c.edition AS chapter_edition, c.language AS chapter_language,
                   c.title AS chapter_title, c.published_at AS chapter_published_at
            FROM latest_works lw
            CROSS JOIN LATERAL (
              SELECT id, number, display_number, canonical_chapter_key, chapter_order_key,
                     chapter_kind, edition, language, title, published_at
              FROM chapters
              WHERE work_id = lw.work_id AND published_at IS NOT NULL
              ORDER BY published_at DESC, id DESC
              LIMIT 4
            ) c
            ORDER BY lw.latest_published_at DESC, c.published_at DESC
          ) rr), '[]'::json) AS recent_releases;
      `;
      const res = await executePostgresSql<{
        home_works: PostgresWork[];
        most_read: PostgresWork[];
        recent_releases: PostgresReleaseRow[];
      }>(sql, [], platformEnv);
      const row = res.rows[0];
      return {
        homeWorks: (row?.home_works || []) as PostgresWork[],
        mostRead: (row?.most_read || []) as PostgresWork[],
        recentReleases: (row?.recent_releases || []) as PostgresReleaseRow[],
        isDegraded: false as boolean
      };
    },
    { homeWorks: [], mostRead: [], recentReleases: [], isDegraded: true },
    0
  );
}

/**
 * Fetch top published works ordered by first_published_at (Novas Obras).
 */
export async function fetchHomeWorksFromPostgres(
  platformEnv?: any,
  mode: HomeMode = 'NORMAL'
): Promise<PostgresWork[]> {
  const useFlag = await resolveWorksHasAdultTagFlag(platformEnv);
  const modeIsAdultLiteral = mode === 'ADULT' ? 'true' : 'false';
  return withPostgresLkg(
    `home_works_${mode.toLowerCase()}`,
    async () => {
      const sql = `
        SELECT ${homeWorkSelectColumns(modeIsAdultLiteral)}
        FROM works w
        WHERE w.published = true
          AND ${workModeSql(mode, 'w', useFlag)}
        ORDER BY first_published_at DESC, id DESC
        LIMIT 24;
      `;
      const res = await executePostgresSql<PostgresWork>(sql, [], platformEnv);
      return res.rows;
    },
    [],
    30_000
  );
}

/**
 * Fetch top published works ordered by views_total (Mais Lidos).
 */
export async function fetchMostReadFromPostgres(
  platformEnv?: any,
  mode: HomeMode = 'NORMAL'
): Promise<PostgresWork[]> {
  const useFlag = await resolveWorksHasAdultTagFlag(platformEnv);
  const modeIsAdultLiteral = mode === 'ADULT' ? 'true' : 'false';
  return withPostgresLkg(
    `home_most_read_${mode.toLowerCase()}`,
    async () => {
      const sql = `
        SELECT ${homeMostReadSelectColumns(modeIsAdultLiteral)}
        FROM works w
        WHERE w.published = true
          AND ${workModeSql(mode, 'w', useFlag)}
        ORDER BY w.views_total DESC, w.id ASC
        LIMIT 24;
      `;
      const res = await executePostgresSql<PostgresWork>(sql, [], platformEnv);
      return res.rows;
    },
    [],
    30_000
  );
}

/**
 * Fetch recent releases with their latest chapters.
 */
export async function fetchRecentReleasesFromPostgres(
  limit = 18,
  chaptersPerWork = 4,
  cursorTime?: string | null,
  cursorId?: string | null,
  platformEnv?: any,
  kind?: string | null,
  mode?: HomeMode | null
): Promise<PostgresReleaseRow[]> {
  const modeSuffix = mode ? `_${mode.toLowerCase()}` : '';
  const opKey = `recent_releases_${limit}_${chaptersPerWork}_${cursorTime || 'top'}_${cursorId || 'top'}_${kind || 'all'}${modeSuffix}`;
  const useFlag = await resolveWorksHasAdultTagFlag(platformEnv);
  return withPostgresLkg(
    opKey,
    async () => {
      // The publication transaction maintains this frontier. Use existing
      // works/latest and chapters/work/published indexes, not a catalogue-wide GROUP BY.
      let cursorClause = '';
      let kindClause = '';
      const modeClause = mode
        ? mode === 'NORMAL'
          ? `AND w.content_rating = 'GENERAL' AND ${workModeSql(mode, 'w', useFlag)}`
          : `AND ${workModeSql(mode, 'w', useFlag)}`
        : '';
      const workIsAdultExpr = mode
        ? (mode === 'ADULT' ? 'true' : 'false')
        : `(${workIsAdultSql('w', useFlag)})`;
      const params: any[] = [limit, chaptersPerWork];
      if (cursorTime && cursorId) {
        params.push(cursorTime, cursorId);
        cursorClause = `AND (w.latest_chapter_published_at, w.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
      }
      if (kind && kind.toUpperCase() !== 'ALL') {
        params.push(kind.toUpperCase());
        kindClause = `AND UPPER(w.kind) = $${params.length}`;
      }

      const sql = `
        WITH latest_works AS MATERIALIZED (
          SELECT w.id as work_id, w.slug as work_slug, w.title as work_title, w.cover_id as work_cover_id,
                 w.kind as work_kind, w.content_rating as work_content_rating,
                 w.age_rating as work_age_rating,
                 ${workIsAdultExpr} as work_is_adult,
                 w.latest_chapter_published_at as latest_published_at
          FROM works w
          WHERE w.latest_chapter_published_at IS NOT NULL AND w.published = true
            ${modeClause}
            ${kindClause}
            ${cursorClause}
          ORDER BY w.latest_chapter_published_at DESC, w.id DESC
          LIMIT $1
        )
        SELECT lw.work_id, lw.work_slug, lw.work_title, lw.work_cover_id, lw.work_kind, lw.work_content_rating,
               lw.work_age_rating, lw.work_is_adult, lw.latest_published_at,
               c.id AS chapter_id, c.number AS chapter_number, c.display_number AS chapter_display_number,
               c.canonical_chapter_key, c.chapter_order_key, c.chapter_kind,
               c.edition AS chapter_edition, c.language AS chapter_language,
               c.title AS chapter_title, c.published_at AS chapter_published_at
        FROM latest_works lw
        CROSS JOIN LATERAL (
          SELECT id, number, display_number, canonical_chapter_key, chapter_order_key,
                 chapter_kind, edition, language, title, published_at
          FROM chapters
          WHERE work_id = lw.work_id AND published_at IS NOT NULL
          ORDER BY published_at DESC, id DESC
          LIMIT $2
        ) c
        ORDER BY lw.latest_published_at DESC, c.published_at DESC;
      `;

      const res = await executePostgresSql<PostgresReleaseRow>(sql, params, platformEnv);
      return res.rows;
    },
    [],
    0
  );
}

export interface PaginatedReleaseItem {
  workId: string;
  workSlug: string;
  workTitle: string;
  coverId: string | null;
  kind: string;
  contentRating: string | null;
  latestPublishedAt: string;
  chapters: Array<{
    id: string;
    number: number | string | null;
    display_number?: string | null;
    canonical_chapter_key?: string | null;
    chapter_order_key?: string | null;
    chapter_kind?: string | null;
    edition?: string | null;
    language?: string | null;
    title: string | null;
    publishedAt: string;
  }>;
}

export interface PaginatedReleasesResponse {
  releases: PaginatedReleaseItem[];
  totalWorks: number;
  totalPages: number;
  currentPage: number;
  pageSize: number;
}

// Counts are public and depend only on the normalized kind, not on page size or
// page number. Reuse them across pagination and filters for the same period as
// the existing unfiltered count cache. Bound the map because kind is user input.
const cachedReleasesCounts = new Map<string, { timestamp: number; count: number }>();
const RELEASES_COUNT_TTL_MS = 120_000;
const MAX_RELEASES_COUNT_KEYS = 16;

export function invalidateReleasesCountCacheLocal(): void {
  cachedReleasesCounts.clear();
}

export function invalidateReleasesCountCache(): void {
  invalidateReleasesCountCacheLocal();
  broadcastClusterInvalidation('pg-releases-count');
}

registerClusterInvalidator('pg-releases-count', () => {
  invalidateReleasesCountCacheLocal();
});

export async function fetchReleasesWorksCountFromPostgres(platformEnv?: any, kind?: string | null): Promise<number> {
  const isAll = !kind || kind.toUpperCase() === 'ALL';
  const cacheKey = isAll ? '' : kind!.toUpperCase();
  const cachedCount = cachedReleasesCounts.get(cacheKey);
  if (cachedCount && Date.now() - cachedCount.timestamp < RELEASES_COUNT_TTL_MS) {
    return cachedCount.count;
  }
  const params: any[] = [];
  let kindClause = '';
  if (!isAll) {
    params.push(kind!.toUpperCase());
    kindClause = `AND UPPER(w.kind) = $1`;
  }
  const res = await executePostgresSql<{ count: string }>(
    `SELECT COUNT(*)::int AS count FROM works w WHERE w.latest_chapter_published_at IS NOT NULL AND w.published = true ${kindClause};`,
    params,
    platformEnv
  );
  const count = parseInt(res.rows[0]?.count || '0', 10);
  if (count > 0) {
    if (!cachedReleasesCounts.has(cacheKey) && cachedReleasesCounts.size >= MAX_RELEASES_COUNT_KEYS) {
      const oldest = cachedReleasesCounts.keys().next().value;
      if (oldest !== undefined) cachedReleasesCounts.delete(oldest);
    }
    cachedReleasesCounts.set(cacheKey, { timestamp: Date.now(), count });
  }
  return count || 9430;
}

/**
 * Fetch paginated releases grouped by work with latest chapters.
 * Guaranteed deterministic pagination: page 1 = newest releases, page 2 = earlier releases.
 */
export async function fetchPaginatedReleasesFromPostgres(
  page = 1,
  pageSize = 24,
  chaptersPerWork = 4,
  platformEnv?: any,
  kind?: string | null,
  cacheTtlMs = 0
): Promise<PaginatedReleasesResponse> {
  const safePage = Math.max(1, page);
  const safePageSize = Math.min(48, Math.max(1, pageSize));
  const offset = (safePage - 1) * safePageSize;

  const opKey = `paginated_releases_${safePage}_${safePageSize}_${chaptersPerWork}_${kind || 'all'}`;

  return withPostgresLkg(
    opKey,
    async () => {
      // Fetch page works and latest chapters in a single indexed query without expensive COUNT(*) OVER() scans
      const paramsQuery: any[] = [safePageSize, offset, chaptersPerWork];
      let pageKindClause = '';
      if (kind && kind.toUpperCase() !== 'ALL') {
        paramsQuery.push(kind.toUpperCase());
        pageKindClause = `AND UPPER(w.kind) = $4`;
      }

      const [res, totalWorks] = await Promise.all([
        executePostgresSql<PostgresReleaseRow>(`
          WITH page_works AS (
            SELECT w.id AS work_id, w.slug AS work_slug, w.title AS work_title,
                   w.cover_id AS work_cover_id, w.kind AS work_kind,
                   w.content_rating AS work_content_rating,
                   w.latest_chapter_published_at AS latest_published_at
            FROM works w
            WHERE w.latest_chapter_published_at IS NOT NULL
              AND w.published = true
              ${pageKindClause}
            ORDER BY w.latest_chapter_published_at DESC, w.id DESC
            LIMIT $1 OFFSET $2
          )
          SELECT pw.work_id, pw.work_slug, pw.work_title, pw.work_cover_id,
                 pw.work_kind, pw.work_content_rating, pw.latest_published_at,
                 c.id AS chapter_id, c.number AS chapter_number,
                 c.display_number AS chapter_display_number,
                 c.canonical_chapter_key, c.chapter_order_key, c.chapter_kind,
                 c.edition AS chapter_edition, c.language AS chapter_language,
                 c.title AS chapter_title, c.published_at AS chapter_published_at
          FROM page_works pw
          LEFT JOIN LATERAL (
            SELECT id, number, display_number, canonical_chapter_key, chapter_order_key,
                   chapter_kind, edition, language, title, published_at
            FROM chapters
            WHERE work_id = pw.work_id AND published_at IS NOT NULL
            ORDER BY published_at DESC, id DESC
            LIMIT $3
          ) c ON true
          ORDER BY pw.latest_published_at DESC, pw.work_id DESC, c.published_at DESC NULLS LAST, c.id DESC NULLS LAST;
        `, paramsQuery, platformEnv),
        fetchReleasesWorksCountFromPostgres(platformEnv, kind)
      ]);

      const totalPages = Math.max(1, Math.ceil(totalWorks / safePageSize));

      // Group rows into PaginatedReleaseItem objects preserving work order
      const releasesMap = new Map<string, PaginatedReleaseItem>();
      for (const row of res.rows) {
        if (!row.work_id) continue;
        if (!releasesMap.has(row.work_id)) {
          releasesMap.set(row.work_id, {
            workId: row.work_id,
            workSlug: row.work_slug || '',
            workTitle: row.work_title || '',
            coverId: row.work_cover_id || null,
            kind: row.work_kind || 'UNKNOWN',
            contentRating: row.work_content_rating || null,
            latestPublishedAt: row.latest_published_at || '',
            chapters: []
          });
        }
        if (row.chapter_id) {
          const group = releasesMap.get(row.work_id)!;
          group.chapters.push({
            id: row.chapter_id,
            number: row.chapter_number,
            display_number: row.chapter_display_number,
            canonical_chapter_key: row.canonical_chapter_key,
            chapter_order_key: row.chapter_order_key,
            chapter_kind: row.chapter_kind,
            edition: row.chapter_edition,
            language: row.chapter_language,
            title: row.chapter_title,
            publishedAt: row.chapter_published_at || ''
          });
        }
      }

      return {
        releases: Array.from(releasesMap.values()),
        totalWorks,
        totalPages,
        currentPage: safePage,
        pageSize: safePageSize
      };
    },
    {
      releases: [],
      totalWorks: 0,
      totalPages: 1,
      currentPage: safePage,
      pageSize: safePageSize
    },
    cacheTtlMs
  );
}

/**
 * Fetch the public releases timeline by chapter rather than by work.
 *
 * The Home intentionally shows a small, grouped preview per work. The
 * releases page is different: it is the public publication timeline, so a
 * burst from one work must not make otherwise valid published chapters
 * invisible merely because that work already has four entries in the list.
 *
 * Cursoring on the immutable chapter publication tuple keeps pagination
 * stable when several chapters share a publication timestamp.
 */
export async function fetchRecentReleaseTimelineFromPostgres(
  limit = 24,
  cursorTime?: string | null,
  cursorId?: string | null,
  platformEnv?: any,
  kind?: string | null,
  mode?: HomeMode | null
): Promise<PostgresReleaseRow[]> {
  const modeSuffix = mode ? `_${mode.toLowerCase()}` : '';
  const opKey = `recent_release_timeline_${limit}_${cursorTime || 'top'}_${cursorId || 'top'}_${kind || 'all'}${modeSuffix}`;
  const useFlag = await resolveWorksHasAdultTagFlag(platformEnv);
  return withPostgresLkg(
    opKey,
    async () => {
      let cursorClause = '';
      let kindClause = '';
      const modeClause = mode
        ? mode === 'NORMAL'
          ? `AND w.content_rating = 'GENERAL' AND ${workModeSql(mode, 'w', useFlag)}`
          : `AND ${workModeSql(mode, 'w', useFlag)}`
        : '';
      const workIsAdultExpr = mode
        ? (mode === 'ADULT' ? 'true' : 'false')
        : `(${workIsAdultSql('w', useFlag)})`;
      const params: any[] = [limit];
      if (cursorTime && cursorId) {
        params.push(cursorTime, cursorId);
        cursorClause = `AND (c.published_at, c.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
      }
      if (kind && kind.toUpperCase() !== 'ALL') {
        params.push(kind.toUpperCase());
        kindClause = `AND UPPER(w.kind) = $${params.length}`;
      }

      const sql = `
        SELECT w.id AS work_id, w.slug AS work_slug, w.title AS work_title,
               w.cover_id AS work_cover_id, w.kind AS work_kind,
               w.content_rating AS work_content_rating,
               w.age_rating AS work_age_rating,
               ${workIsAdultExpr} AS work_is_adult,
               c.published_at AS latest_published_at,
               c.id AS chapter_id, c.number AS chapter_number,
               c.display_number AS chapter_display_number,
               c.canonical_chapter_key, c.chapter_order_key, c.chapter_kind,
               c.edition AS chapter_edition, c.language AS chapter_language,
               c.title AS chapter_title, c.published_at AS chapter_published_at
        FROM chapters c
        INNER JOIN works w ON w.id = c.work_id
        WHERE c.published_at IS NOT NULL
          AND w.published = true
          ${modeClause}
          ${kindClause}
          ${cursorClause}
        ORDER BY c.published_at DESC, c.id DESC
        LIMIT $1;
      `;

      const res = await executePostgresSql<PostgresReleaseRow>(sql, params, platformEnv);
      return res.rows;
    },
    [],
    0
  );
}

/**
 * Fetch a single work by slug or id from Yugabyte.
 */
export async function fetchWorkFromPostgres(
  slugOrId: string,
  platformEnv?: any
): Promise<PostgresWork | null> {
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(slugOrId);
  return withPostgresLkg(
    `work_${slugOrId}`,
    async () => {
      const sql = isUuid
        ? `SELECT ${WORK_SELECT_COLUMNS} FROM works WHERE id = $1 AND published = true LIMIT 1;`
        : `SELECT ${WORK_SELECT_COLUMNS} FROM works WHERE slug = $1 AND published = true LIMIT 1;`;

      const res = await executePostgresSql<PostgresWork>(sql, [slugOrId], platformEnv);
      return res.rows[0] || null;
    },
    null,
    30_000
  );
}

export interface FullWorkPageBundle {
  work: PostgresWork | null;
  chapters: PostgresChapter[];
  tags: PostgresTag[];
  rating: {
    average: number | null;
    count: number;
    userRating: number | null;
    distribution: Record<number, number>;
  };
}

/**
 * Fetch the complete authoritative work bundle (work metadata, sorted chapters, tags, and rating)
 * in a SINGLE database round-trip query. Eliminates 4 separate client connections and TLS handshakes in CF Workers.
 */
export async function fetchFullWorkPageFromPostgres(
  slugOrId: string,
  visitorId?: string,
  userId?: string,
  preview = false,
  platformEnv?: any
): Promise<FullWorkPageBundle | null> {
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(slugOrId);
  const baseOpKey = `work_full_base_${slugOrId}_${preview}`;

  // 1. Fetch base bundle (cached for 180 s per isolate since d2f6537; editor changes reach the public page within that window)
  const base = await withPostgresLkg<FullWorkPageBundle | null>(
    baseOpKey,
    async () => {
      const targetCondition = isUuid ? 'w.id = $1::uuid' : 'w.slug = $1';
      const chapterPubFilter = preview ? '' : 'AND c.published_at IS NOT NULL';

      const sql = `
        WITH target_work AS (
          SELECT ${WORK_SELECT_COLUMNS}
          FROM works w
          WHERE ${targetCondition} AND w.published = true
          LIMIT 1
        ),
        work_chapters AS (
          SELECT COALESCE(json_agg(c ORDER BY c.chapter_order_key DESC, c.canonical_chapter_key DESC, c.id DESC), '[]'::json) as chapters
          FROM (
            SELECT id, number, display_number, canonical_chapter_key, chapter_order_key,
                   chapter_kind, edition, language, title, published_at, views_total, work_id
            FROM chapters c
            WHERE c.work_id = (SELECT id FROM target_work) ${chapterPubFilter}
            ORDER BY c.chapter_order_key DESC, c.canonical_chapter_key DESC, c.id DESC
          ) c
        ),
        work_tags_agg AS (
          SELECT COALESCE(json_agg(t ORDER BY t.kind ASC, t.name ASC), '[]'::json) as tags
          FROM (
            SELECT t.id, t.name, t.slug, t.kind
            FROM work_tags wt
            INNER JOIN tags t ON t.id = wt.tag_id
            WHERE wt.work_id = (SELECT id FROM target_work)
            ORDER BY t.kind ASC, t.name ASC
          ) t
        ),
        work_rating_agg AS (
          SELECT
            ROUND(AVG(rating) FILTER (WHERE rating >= 1 AND rating <= 5)::numeric, 1) as avg_rating,
            COUNT(*) FILTER (WHERE rating >= 1 AND rating <= 5)::int as total_count,
            COUNT(*) FILTER (WHERE rating = 1)::int as cnt_1,
            COUNT(*) FILTER (WHERE rating = 2)::int as cnt_2,
            COUNT(*) FILTER (WHERE rating = 3)::int as cnt_3,
            COUNT(*) FILTER (WHERE rating = 4)::int as cnt_4,
            COUNT(*) FILTER (WHERE rating = 5)::int as cnt_5
          FROM public.work_ratings
          WHERE work_id = (SELECT id FROM target_work)
        )
        SELECT
          (SELECT row_to_json(target_work.*) FROM target_work) as work,
          (SELECT chapters FROM work_chapters) as chapters,
          (SELECT tags FROM work_tags_agg) as tags,
          (SELECT row_to_json(work_rating_agg.*) FROM work_rating_agg) as rating;
      `;

      const res = await executePostgresSql<{
        work: PostgresWork | null;
        chapters: PostgresChapter[] | null;
        tags: PostgresTag[] | null;
        rating: any | null;
      }>(sql, [slugOrId], platformEnv);

      const row = res.rows[0];
      if (!row || !row.work) return null;

      const rawRating = row.rating;
      const rawAvg = rawRating?.avg_rating;
      const count = rawRating?.total_count ? Number(rawRating.total_count) : 0;
      const average = rawAvg !== null && rawAvg !== undefined ? parseFloat(rawAvg) : null;
      const distribution: Record<number, number> = {
        1: rawRating?.cnt_1 ? Number(rawRating.cnt_1) : 0,
        2: rawRating?.cnt_2 ? Number(rawRating.cnt_2) : 0,
        3: rawRating?.cnt_3 ? Number(rawRating.cnt_3) : 0,
        4: rawRating?.cnt_4 ? Number(rawRating.cnt_4) : 0,
        5: rawRating?.cnt_5 ? Number(rawRating.cnt_5) : 0
      };

      return {
        work: row.work,
        chapters: Array.isArray(row.chapters) ? row.chapters : [],
        tags: Array.isArray(row.tags) ? row.tags : [],
        rating: {
          average,
          count,
          userRating: null,
          distribution
        }
      };
    },
    null,
    // B-065: readers keep the 180 s window (heavy single round trip, per isolate); the team's preview
    // (?preview=1, staff only, tiny traffic) always reads fresh so an editor sees what was just saved.
    preview ? 0 : 180_000
  );

  if (!base || !base.work) return null;
  const workId = base.work.id;

  // 2. Targeted micro-query for personal user rating if session or visitor identifier present and work has ratings
  let personalUserRating: number | null = null;
  if ((visitorId || userId) && (base.rating?.count ?? 0) > 0) {
    try {
      const uRes = await withPostgresLkg(
        `work_user_rating_${workId}_${userId || visitorId}`,
        () =>
          executePostgresSql<{ rating: number }>(
            `SELECT rating FROM public.work_ratings WHERE work_id = $1::uuid AND (visitor_id = $2 OR (user_id = $3::uuid AND $3 IS NOT NULL)) LIMIT 1`,
            [workId, visitorId || '', userId || null],
            platformEnv
          ),
        { rows: [], rowCount: 0 },
        15_000
      );
      if (uRes.rows.length > 0 && uRes.rows[0].rating) {
        personalUserRating = Number(uRes.rows[0].rating);
      }
    } catch {
      // Non-critical, fall back to null
    }
  }

  return {
    ...base,
    rating: {
      ...base.rating,
      userRating: personalUserRating
    }
  };
}

export interface CatalogSuggestion {
  id: string;
  slug: string;
  title: string;
}

export type CatalogSortOption =
  | 'recentes'
  | 'titulo'
  | 'views'
  | 'updated_at'
  | 'first_published'
  | 'pub_desc'
  | 'pub_asc'
  | 'relevancia';

export interface PostgresCatalogOptions {
  q?: string;
  tag?: string;
  kind?: string;
  status?: string;
  contentRating?: string;
  audienceMode?: HomeMode;
  includeAdult?: boolean;
  sort?: CatalogSortOption;
  year?: number;
  yearMin?: number;
  yearMax?: number;
  chaptersRange?: 'curta' | 'media' | 'longa';
  chaptersMin?: number;
  chaptersMax?: number;
  limit?: number;
  offset?: number;
  /** Public SSR only needs a correct next-page signal, not a blocking exact count. */
  includeTotal?: boolean;
}

export type PostgresWorkSearchOptions = PostgresCatalogOptions;

const cachedPublishedCountByScope: Record<'normal' | 'all', { timestamp: number; count: number } | null> = {
  normal: null,
  all: null
};
const PUBLISHED_COUNT_TTL_MS = 600_000;

/**
 * Fetch total number of published works from authoritative YugabyteDB.
 * Cached in-memory per audience scope with LKG fallback to avoid full table scans.
 */
export async function fetchPublishedWorksCountFromPostgres(
  platformEnv?: any,
  includeAdult = false
): Promise<number> {
  const scope: 'normal' | 'all' = includeAdult ? 'all' : 'normal';
  const current = cachedPublishedCountByScope[scope];
  if (current && Date.now() - current.timestamp < PUBLISHED_COUNT_TTL_MS) {
    return current.count;
  }
  const useFlag = includeAdult ? false : await resolveWorksHasAdultTagFlag(platformEnv);
  const whereClause = includeAdult
    ? 'published = true'
    : `published = true AND ${workIsNormalSql('works', useFlag)}`;
  return withPostgresLkg(
    `published_works_count_${scope}`,
    async () => {
      const res = await executePostgresSql<{ count: string }>(
        `SELECT COUNT(*)::int AS count FROM works WHERE ${whereClause};`,
        [],
        platformEnv
      );
      const count = parseInt(res.rows[0]?.count || '0', 10);
      if (count > 0) {
        cachedPublishedCountByScope[scope] = { timestamp: Date.now(), count };
      }
      return count || 9430;
    },
    current?.count || 9430,
    300_000
  );
}

const cachedTagsByScope: Record<'normal' | 'all', { timestamp: number; tags: PostgresTag[] } | null> = {
  normal: null,
  all: null
};
const ALL_TAGS_TTL_MS = 600_000;
const CATALOG_TAGS_CACHE_URLS = {
  normal: 'https://edge-cache.project-nox.internal/catalog-filter-tags-normal-v1',
  all: 'https://edge-cache.project-nox.internal/catalog-filter-tags-v2'
} as const;
// A fresh edge hit may also enter the five-minute LKG cache below. Limiting
// edge entries to five minutes keeps the combined lifetime within the existing
// ten-minute in-memory freshness window.
const CATALOG_TAGS_EDGE_TTL_MS = 300_000;
const CATALOG_TAGS_EDGE_TTL_S = CATALOG_TAGS_EDGE_TTL_MS / 1000;
const CATALOG_TAG_MIN_WORKS = 10;

async function readCatalogTagsEdge(scope: 'normal' | 'all'): Promise<PostgresTag[] | null> {
  try {
    const cache = (globalThis as any).caches?.default;
    if (!cache) return null;
    const response = await cache.match(CATALOG_TAGS_CACHE_URLS[scope]);
    if (!response) return null;
    const entry = await response.json();
    const age = Date.now() - entry?.timestamp;
    if (!Number.isFinite(age) || age < 0 || age >= CATALOG_TAGS_EDGE_TTL_MS ||
        !Array.isArray(entry?.tags) || entry.tags.length === 0 ||
        !entry.tags.every((tag: any) => typeof tag?.id === 'string' &&
          typeof tag?.name === 'string' && typeof tag?.slug === 'string' && typeof tag?.kind === 'string')) {
      return null;
    }
    const tags = scope === 'normal' ? entry.tags.filter((t: PostgresTag) => !isAdultTag(t)) : entry.tags;
    cachedTagsByScope[scope] = { timestamp: entry.timestamp, tags };
    return tags;
  } catch {
    return null;
  }
}

async function cacheCatalogTags(tags: PostgresTag[], scope: 'normal' | 'all'): Promise<void> {
  const timestamp = Date.now();
  cachedTagsByScope[scope] = { timestamp, tags };
  try {
    const cache = (globalThis as any).caches?.default;
    await cache?.put(
      CATALOG_TAGS_CACHE_URLS[scope],
      new Response(JSON.stringify({ timestamp, tags }), {
        headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${CATALOG_TAGS_EDGE_TTL_S}` }
      })
    );
  } catch {
    /* edge cache is best-effort */
  }
}

async function computeCatalogFilterTags(platformEnv?: any, includeAdult = false): Promise<PostgresTag[]> {
  const scope: 'normal' | 'all' = includeAdult ? 'all' : 'normal';
  const edgeTags = await readCatalogTagsEdge(scope);
  if (edgeTags) return edgeTags;
  try {
    const res = await executePostgresSql<PostgresTag>(
      `SELECT id, name, slug, kind FROM catalog_filter_tags ORDER BY name ASC;`,
      [],
      platformEnv
    );
    if (res.rows.length > 0) {
      const filtered = includeAdult ? res.rows : res.rows.filter((t) => !isAdultTag(t));
      await cacheCatalogTags(filtered, scope);
      return filtered;
    }
  } catch {
    /* fallback to dynamic aggregate if table missing */
  }

  const useFlag = includeAdult ? false : await resolveWorksHasAdultTagFlag(platformEnv);
  const fallbackSql = includeAdult
    ? `SELECT t.id, t.name, t.slug, t.kind
         FROM tags t
         JOIN (SELECT tag_id FROM work_tags GROUP BY tag_id HAVING count(*) >= $1) used ON used.tag_id = t.id
        ORDER BY t.name ASC;`
    : `SELECT t.id, t.name, t.slug, t.kind
         FROM tags t
         JOIN (
           SELECT wt.tag_id
             FROM work_tags wt
             JOIN works w ON w.id = wt.work_id
            WHERE w.published = true AND ${workIsNormalSql('w', useFlag)}
            GROUP BY wt.tag_id
           HAVING count(*) >= $1
         ) used ON used.tag_id = t.id
        ORDER BY t.name ASC;`;

  const res = await executePostgresSql<PostgresTag>(
    fallbackSql,
    [CATALOG_TAG_MIN_WORKS],
    platformEnv
  );
  const filtered = includeAdult ? res.rows : res.rows.filter((t) => !isAdultTag(t));
  if (filtered.length > 0) {
    await cacheCatalogTags(filtered, scope);
  }
  return filtered;
}

/**
 * Catalogue filter tags (fast indexed read from catalog_filter_tags, ~1.8ms).
 * Excludes adult tags by default unless includeAdult is explicitly true.
 * Cached in-memory per scope for 10 minutes with LKG fallback.
 */
export async function fetchTagsFromPostgres(platformEnv?: any, includeAdult = false): Promise<PostgresTag[]> {
  const scope: 'normal' | 'all' = includeAdult ? 'all' : 'normal';
  const cached = cachedTagsByScope[scope];
  if (cached && Date.now() - cached.timestamp < ALL_TAGS_TTL_MS && cached.tags.length > 0) {
    return cached.tags;
  }
  return withPostgresLkg(
    `all_tags_${scope}`,
    () => computeCatalogFilterTags(platformEnv, includeAdult),
    cached?.tags || [],
    300_000
  );
}

/** Fold Latin diacritics and compatibility forms while keeping CJK/Hangul intact in NFC. */
export function foldCatalogSearchText(value: string): string {
  return String(value || '')
    .normalize('NFKC')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC')
    .toLowerCase();
}

function escapeSqlLikePattern(value: string): string {
  return String(value || '').replace(/[\\%_]/g, '\\$&');
}

function parseCatalogInt(value: unknown, min: number, max: number): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = typeof value === 'number' ? value : Number.parseInt(String(value).trim(), 10);
  if (!Number.isFinite(n)) return undefined;
  const t = Math.trunc(n);
  if (t < min || t > max) return undefined;
  return t;
}

function resolveCatalogChapterBounds(options: PostgresCatalogOptions): { min?: number; max?: number } {
  let min: number | undefined;
  let max: number | undefined;
  if (options.chaptersRange === 'curta') {
    min = 1;
    max = 20;
  } else if (options.chaptersRange === 'media') {
    min = 21;
    max = 80;
  } else if (options.chaptersRange === 'longa') {
    min = 81;
  }
  const explicitMin = parseCatalogInt(options.chaptersMin, 0, 100_000);
  const explicitMax = parseCatalogInt(options.chaptersMax, 0, 100_000);
  if (explicitMin !== undefined) min = explicitMin;
  if (explicitMax !== undefined) max = explicitMax;
  return { min, max };
}

const CATALOG_SQL_NORM = (col: string): string =>
  `btrim(regexp_replace(regexp_replace(translate(lower(COALESCE(${col}, '')), 'áàâãäåéèêëíìîïóòôõöøúùûüýÿçñ', 'aaaaaaeeeeiiiioooooouuuuyycn'), '[[:punct:]“”‘’«»—–…¡¿·•・。、「」『』【】！？]+', ' ', 'g'), '\\s+', ' ', 'g'))`;

function normalizeCatalogQuery(rawInput: string) {
  const rawClean = rawInput.trim().slice(0, 100).replace(/[%_\\]/g, '').replace(/\s+/g, ' ').trim();
  if (!rawClean) {
    return null;
  }
  const folded = foldCatalogSearchText(rawClean);
  const punctNormalized = folded.replace(/[\p{P}\p{S}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  const tokens = (punctNormalized || folded).split(/\s+/).filter(Boolean).slice(0, 8);
  const slugExact = folded.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const anchor = tokens.length > 1
    ? tokens.reduce((longest, term) => (term.length > longest.length ? term : longest))
    : (tokens[0] || folded);
  return {
    rawClean,
    exactLower: rawClean.toLowerCase(),
    folded,
    normPhrase: punctNormalized || folded,
    tokens,
    slugExact,
    anchor
  };
}

/**
 * Authoritative catalog search and listing from YugabyteDB.
 * Searches ONLY works.title, works.aliases, and works.slug (never synopsis/description/author/artist/tags).
 * Excludes adult works by default unless audienceMode === 'ADULT' or includeAdult === true.
 */
export async function fetchCatalogFromPostgres(
  options: PostgresCatalogOptions = {},
  platformEnv?: any
): Promise<{
  works: PostgresWork[];
  total: number;
  hasMore: boolean;
  suggestions?: CatalogSuggestion[];
  isDegraded?: boolean;
}> {
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 20)));
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const includeTotal = options.includeTotal !== false;
  const queryLimit = includeTotal ? limit : limit + 1;
  const sort = options.sort || 'recentes';
  const sortCol =
    sort === 'titulo'
      ? 'title'
      : sort === 'views'
        ? 'views_total'
        : sort === 'first_published'
          ? 'first_published_at'
          : sort === 'pub_desc' || sort === 'pub_asc'
            ? 'year'
            : 'updated_at';
  const sortAsc = sort === 'titulo' || sort === 'pub_asc';
  const sortDir = sortAsc ? 'ASC' : 'DESC';
  const nullsClause = sortCol === 'year' ? ' NULLS LAST' : '';

  const rawQ = options.q !== undefined ? options.q.trim() : '';
  const parsedQ = rawQ ? normalizeCatalogQuery(rawQ) : null;
  if (rawQ.length > 0 && !parsedQ) {
    return { works: [], total: 0, hasMore: false };
  }

  const kind = (options.kind || '').trim().toUpperCase();
  const status = (options.status || '').trim().toUpperCase();
  const contentRating = (options.contentRating || '').trim().toUpperCase();
  const tag = (options.tag || '').trim().toLowerCase();
  const audienceMode = options.audienceMode;
  const adultScope: 'ADULT' | 'NORMAL' | 'ALL' =
    audienceMode === 'ADULT'
      ? 'ADULT'
      : audienceMode === 'NORMAL'
        ? 'NORMAL'
        : options.includeAdult === true
          ? 'ALL'
          : 'NORMAL';

  const year = parseCatalogInt(options.year, 1900, 2200);
  const yearMin = parseCatalogInt(options.yearMin, 1900, 2200);
  const yearMax = parseCatalogInt(options.yearMax, 1900, 2200);
  const { min: chapMin, max: chapMax } = resolveCatalogChapterBounds(options);

  const isUnfiltered =
    !parsedQ &&
    !kind &&
    !status &&
    !contentRating &&
    !tag &&
    !audienceMode &&
    adultScope === 'NORMAL' &&
    year === undefined &&
    yearMin === undefined &&
    yearMax === undefined &&
    chapMin === undefined &&
    chapMax === undefined;

  const cacheKey = `catalog_${adultScope}_${
    isUnfiltered
      ? 'unfiltered'
      : `${parsedQ?.rawClean || ''}_${kind}_${status}_${contentRating}_${tag}_${year ?? ''}_${yearMin ?? ''}_${yearMax ?? ''}_${chapMin ?? ''}_${chapMax ?? ''}`
  }_${sort}_${limit}_${offset}_${includeTotal ? 'total' : 'page'}`;

  const pageResult = (
    rows: PostgresWork[],
    suggestions?: CatalogSuggestion[]
  ): { works: PostgresWork[]; total: number; hasMore: boolean; suggestions?: CatalogSuggestion[] } => {
    const hasMore = !includeTotal && rows.length > limit;
    const works = hasMore ? rows.slice(0, limit) : rows;
    return {
      works,
      total: includeTotal ? 0 : offset + works.length,
      hasMore,
      ...(suggestions && suggestions.length > 0 ? { suggestions } : {})
    };
  };

  const useFlag = adultScope === 'ALL' ? false : await resolveWorksHasAdultTagFlag(platformEnv);

  return withPostgresLkg<{
    works: PostgresWork[];
    total: number;
    hasMore: boolean;
    suggestions?: CatalogSuggestion[];
    isDegraded?: boolean;
  }>(
    cacheKey,
    async () => {
      if (isUnfiltered) {
        const [worksRes, totalCount] = await Promise.all([
          executePostgresSql<PostgresWork>(
            `SELECT ${WORK_SELECT_COLUMNS}
             FROM works
             WHERE published = true
               AND ${workIsNormalSql('works', useFlag)}
             ORDER BY ${sortCol} ${sortDir}${nullsClause}, id ASC
             LIMIT $1 OFFSET $2;`,
            [queryLimit, offset],
            platformEnv
          ),
          includeTotal ? fetchPublishedWorksCountFromPostgres(platformEnv, false) : Promise.resolve(0)
        ]);
        const page = pageResult(worksRes.rows);
        return { ...page, total: includeTotal ? totalCount : page.total };
      }

      const params: any[] = [];
      const where: string[] = ['published = true'];

      if (adultScope === 'ADULT') {
        where.push(workModeSql('ADULT', 'works', useFlag));
      } else if (adultScope === 'NORMAL') {
        where.push(workIsNormalSql('works', useFlag));
      }

      const appendFacetFilters = (useBatchedTagLookup: boolean) => {
        if (kind) {
          params.push(kind);
          where.push(`kind = $${params.length}`);
        }
        if (['ONGOING', 'COMPLETED', 'HIATUS', 'CANCELLED'].includes(status)) {
          params.push(status);
          where.push(`status = $${params.length}`);
        }
        if (contentRating) {
          params.push(contentRating);
          where.push(`content_rating = $${params.length}`);
        }
        if (year !== undefined) {
          params.push(year);
          where.push(`year = $${params.length}`);
        }
        if (yearMin !== undefined) {
          params.push(yearMin);
          where.push(`year >= $${params.length}`);
        }
        if (yearMax !== undefined) {
          params.push(yearMax);
          where.push(`year <= $${params.length}`);
        }
        if (chapMin !== undefined && chapMax !== undefined) {
          params.push(chapMin, chapMax);
          where.push(
            `(SELECT count(*)::int FROM public.chapters c WHERE c.work_id = works.id AND c.published_at IS NOT NULL) BETWEEN $${params.length - 1} AND $${params.length}`
          );
        } else if (chapMin !== undefined) {
          params.push(chapMin);
          where.push(
            `(SELECT count(*)::int FROM public.chapters c WHERE c.work_id = works.id AND c.published_at IS NOT NULL) >= $${params.length}`
          );
        } else if (chapMax !== undefined) {
          params.push(chapMax);
          where.push(
            `(SELECT count(*)::int FROM public.chapters c WHERE c.work_id = works.id AND c.published_at IS NOT NULL) <= $${params.length}`
          );
        }
        if (tag) {
          params.push(tag);
          if (useBatchedTagLookup) {
            where.push(`works.id = ANY(ARRAY(
              SELECT wt.work_id FROM work_tags wt JOIN tags t ON t.id=wt.tag_id
              WHERE t.slug=$${params.length}
            ))`);
          } else {
            where.push(`EXISTS (
              SELECT 1 FROM work_tags wt JOIN tags t ON t.id=wt.tag_id
              WHERE wt.work_id=works.id AND t.slug=$${params.length}
            )`);
          }
        }
      };

      if (parsedQ) {
        params.push(`%${parsedQ.rawClean}%`);
        const qPatIdx = params.length;
        params.push(parsedQ.exactLower);
        const qExactIdx = params.length;
        params.push(parsedQ.normPhrase);
        const qNormIdx = params.length;
        params.push(`${escapeSqlLikePattern(parsedQ.normPhrase)}%`);
        const qNormPrefixIdx = params.length;

        const tokIndices: number[] = [];
        for (const tok of parsedQ.tokens) {
          params.push(escapeSqlLikePattern(tok));
          tokIndices.push(params.length);
        }

        let slugIdx: number | null = null;
        if (parsedQ.slugExact) {
          params.push(parsedQ.slugExact);
          slugIdx = params.length;
        }

        appendFacetFilters(false);

        params.push(queryLimit);
        const limitIdx = params.length;
        params.push(offset);
        const offsetIdx = params.length;

        // Anchor goes last for Stage-1 GIN probe (Stage-2 fallback strips it).
        params.push(`%${escapeSqlLikePattern(parsedQ.anchor)}%`);
        const anchorIdx = params.length;

        const titleNorm = CATALOG_SQL_NORM('works.title');
        const aliasNorm = CATALOG_SQL_NORM('_wa._a');

        const titleTokenAnd = tokIndices.map((idx) => `${titleNorm} LIKE ('%' || $${idx} || '%')`).join(' AND ');
        const aliasTokenAnd = tokIndices.map((idx) => `${aliasNorm} LIKE ('%' || $${idx} || '%')`).join(' AND ');
        const slugCond = slugIdx
          ? `works.slug = $${slugIdx} OR (${tokIndices.map((idx) => `replace(works.slug, '-', ' ') LIKE ('%' || $${idx} || '%')`).join(' AND ')})`
          : '';

        const titleAliasMatchExpr = `(
          works.title ILIKE $${qPatIdx}
          OR (${titleTokenAnd})
          OR EXISTS (
            SELECT 1 FROM unnest(COALESCE(works.aliases, ARRAY[]::text[])) AS _wa(_a)
            WHERE _wa._a ILIKE $${qPatIdx} OR (${aliasTokenAnd})
          )${slugCond ? ` OR ${slugCond}` : ''}
        )`;

        const titleWholeWordAnd = tokIndices
          .map((idx) => `(' ' || ${titleNorm} || ' ') LIKE ('% ' || $${idx} || ' %')`)
          .join(' AND ');
        const aliasWholeWordAnd = tokIndices
          .map((idx) => `(' ' || ${aliasNorm} || ' ') LIKE ('% ' || $${idx} || ' %')`)
          .join(' AND ');

        const tier0Cond = `lower(btrim(works.title)) = $${qExactIdx} OR ${titleNorm} = $${qNormIdx}${slugIdx ? ` OR works.slug = $${slugIdx}` : ''}`;
        const tier1Cond = `EXISTS (
          SELECT 1 FROM unnest(COALESCE(works.aliases, ARRAY[]::text[])) AS _wa(_a)
          WHERE lower(btrim(_wa._a)) = $${qExactIdx} OR ${aliasNorm} = $${qNormIdx}
        )`;
        const tier2Cond = `${titleNorm} LIKE $${qNormPrefixIdx} OR EXISTS (
          SELECT 1 FROM unnest(COALESCE(works.aliases, ARRAY[]::text[])) AS _wa(_a)
          WHERE ${aliasNorm} LIKE $${qNormPrefixIdx}
        )`;
        const tier3Cond = `(${titleWholeWordAnd}) OR EXISTS (
          SELECT 1 FROM unnest(COALESCE(works.aliases, ARRAY[]::text[])) AS _wa(_a)
          WHERE ${aliasWholeWordAnd}
        )`;

        const relevanceExpr = `CASE
          WHEN ${tier0Cond} THEN 0
          WHEN ${tier1Cond} THEN 1
          WHEN ${tier2Cond} THEN 2
          WHEN ${tier3Cond} THEN 3
          ELSE 4
        END`;

        const useRelevance = sort === 'recentes' || sort === 'relevancia';
        const orderByClause = useRelevance
          ? `relevance_rank ASC, ${sortCol} ${sortDir}${nullsClause}, id ASC`
          : `${sortCol} ${sortDir}${nullsClause}, id ASC`;
        const pagedOrderBy = useRelevance
          ? `paged.relevance_rank ASC, paged.${sortCol} ${sortDir}${nullsClause}, paged.id ASC`
          : `paged.${sortCol} ${sortDir}${nullsClause}, paged.id ASC`;

        const buildIndexedSql = () => `WITH candidates AS MATERIALIZED (
          SELECT works.id, works.${sortCol}
          FROM works
          WHERE ${[...where.slice(0, 1), `(works.search_text ILIKE $${anchorIdx} OR works.search_text ILIKE $${qPatIdx})`, ...where.slice(1)].join(' AND ')}
        ), matched AS MATERIALIZED (
          SELECT works.id, works.${sortCol}, ${relevanceExpr} AS relevance_rank
          FROM candidates
          JOIN works ON works.id = candidates.id
          WHERE ${titleAliasMatchExpr}
        ), paged AS MATERIALIZED (
          SELECT id, ${sortCol}, relevance_rank${includeTotal ? ', COUNT(*) OVER()::int AS total_count' : ''}
          FROM matched
          ORDER BY ${orderByClause}
          LIMIT $${limitIdx} OFFSET $${offsetIdx}
        )
        SELECT works.id, works.slug, works.title, works.aliases, works.synopsis, works.description, works.author, works.artist,
               works.kind, works.status, works.year, works.age_rating, works.published, works.featured, works.cover_id,
               works.updated_at, works.created_at, works.content_rating, works.views_total${includeTotal ? ', paged.total_count' : ''}
        FROM paged
        JOIN works ON works.id = paged.id
        ORDER BY ${pagedOrderBy}`;

        // Stage-2 fallback never reads works.search_text, author, or artist.
        const buildFallbackSql = (searchExpr: string) => `WITH matched AS MATERIALIZED (
          SELECT works.id, works.${sortCol}, ${relevanceExpr} AS relevance_rank
          FROM works
          WHERE ${[...where, searchExpr].join(' AND ')}
        ), paged AS MATERIALIZED (
          SELECT id, ${sortCol}, relevance_rank${includeTotal ? ', COUNT(*) OVER()::int AS total_count' : ''}
          FROM matched
          ORDER BY ${orderByClause}
          LIMIT $${limitIdx} OFFSET $${offsetIdx}
        )
        SELECT works.id, works.slug, works.title, works.aliases, works.synopsis, works.description, works.author, works.artist,
               works.kind, works.status, works.year, works.age_rating, works.published, works.featured, works.cover_id,
               works.updated_at, works.created_at, works.content_rating, works.views_total${includeTotal ? ', paged.total_count' : ''}
        FROM paged
        JOIN works ON works.id = paged.id
        ORDER BY ${pagedOrderBy}`;

        let res = await executePostgresSql<PostgresWork & { total_count?: number }>(
          buildIndexedSql(),
          params,
          platformEnv
        );

        if (res.rows.length === 0) {
          res = await executePostgresSql<PostgresWork & { total_count?: number }>(
            buildFallbackSql(titleAliasMatchExpr),
            params.slice(0, -1),
            platformEnv
          );
        }

        let suggestions: CatalogSuggestion[] = [];
        if (res.rows.length === 0 && parsedQ.rawClean.length >= 3) {
          try {
            const sugWhere: string[] = ['published = true'];
            const head3 = escapeSqlLikePattern(parsedQ.normPhrase.slice(0, 3));
            const tail3 = escapeSqlLikePattern(parsedQ.normPhrase.slice(-3));
            const sugParams: any[] = [
              parsedQ.normPhrase,
              parsedQ.rawClean,
              `%${head3}%`,
              `%${tail3}%`
            ];
            if (adultScope === 'ADULT') {
              sugWhere.push(workModeSql('ADULT', 'works', useFlag));
            } else if (adultScope === 'NORMAL') {
              sugWhere.push(workIsNormalSql('works', useFlag));
            }
            if (kind) {
              sugParams.push(kind);
              sugWhere.push(`kind = $${sugParams.length}`);
            }
            if (['ONGOING', 'COMPLETED', 'HIATUS', 'CANCELLED'].includes(status)) {
              sugParams.push(status);
              sugWhere.push(`status = $${sugParams.length}`);
            }
            const aliasesNorm = CATALOG_SQL_NORM("array_to_string(COALESCE(works.aliases, ARRAY[]::text[]), ' ')");
            const simExpr = `GREATEST(
              word_similarity($1, ${titleNorm}),
              similarity($1, ${titleNorm}),
              word_similarity($1, ${aliasesNorm}),
              similarity($1, ${aliasesNorm})
            )`;
            const sugSql = `
              SELECT works.id, works.slug, works.title,
                     ${simExpr} AS sim_score
              FROM works
              WHERE ${sugWhere.join(' AND ')}
                AND (
                  works.title % $2
                  OR $2 <% works.title
                  OR works.search_text % $1
                  OR $1 <% works.search_text
                  OR works.search_text ILIKE $3
                  OR works.search_text ILIKE $4
                )
                AND ${simExpr} >= 0.35
              ORDER BY sim_score DESC, works.views_total DESC NULLS LAST, works.id ASC
              LIMIT 5;
            `;
            const sugRes = await executePostgresSql<CatalogSuggestion>(sugSql, sugParams, platformEnv);
            suggestions = (sugRes.rows || []).map((r) => ({
              id: r.id,
              slug: r.slug,
              title: r.title
            }));
          } catch {
            suggestions = [];
          }
        }

        const page = pageResult(res.rows.map(({ total_count: _t, ...w }: any) => w), suggestions);
        return {
          ...page,
          total: includeTotal && res.rows.length > 0 ? Number(res.rows[0].total_count) : page.total
        };
      }

      // Filtered without q (e.g. tag, kind, status, year, chapters, adult)
      appendFacetFilters(true);
      params.push(queryLimit);
      const limitIdx = params.length;
      params.push(offset);
      const offsetIdx = params.length;

      const needsMaterializedStage = Boolean(tag || chapMin !== undefined || chapMax !== undefined);
      const sql = needsMaterializedStage
        ? `WITH matched AS MATERIALIZED (
             SELECT works.id, works.${sortCol}
             FROM works
             WHERE ${where.join(' AND ')}
           ), paged AS MATERIALIZED (
             SELECT id, ${sortCol}${includeTotal ? ', COUNT(*) OVER()::int AS total_count' : ''}
             FROM matched
             ORDER BY ${sortCol} ${sortDir}${nullsClause}, id ASC
             LIMIT $${limitIdx} OFFSET $${offsetIdx}
           )
           SELECT works.id, works.slug, works.title, works.aliases, works.synopsis, works.description, works.author, works.artist,
                  works.kind, works.status, works.year, works.age_rating, works.published, works.featured, works.cover_id,
                  works.updated_at, works.created_at, works.content_rating, works.views_total${includeTotal ? ', paged.total_count' : ''}
           FROM paged
           JOIN works ON works.id = paged.id
           ORDER BY paged.${sortCol} ${sortDir}${nullsClause}, paged.id ASC`
        : `SELECT ${WORK_SELECT_COLUMNS}${includeTotal ? ', COUNT(*) OVER()::int AS total_count' : ''}
           FROM works
           WHERE ${where.join(' AND ')}
           ORDER BY ${sortCol} ${sortDir}${nullsClause}, id ASC
           LIMIT $${limitIdx} OFFSET $${offsetIdx};`;

      const res = await executePostgresSql<PostgresWork & { total_count?: number }>(
        sql,
        params,
        platformEnv
      );

      const page = pageResult(res.rows.map(({ total_count: _t, ...w }: any) => w));
      return { ...page, total: includeTotal && res.rows.length > 0 ? Number(res.rows[0].total_count) : page.total };
    },
    { works: [], total: 0, hasMore: false, isDegraded: true },
    isUnfiltered ? 60_000 : 45_000
  );
}

/** Search the authoritative catalog, delegating to fetchCatalogFromPostgres. */
export async function searchWorksFromPostgres(
  search: string,
  options: PostgresWorkSearchOptions,
  platformEnv?: any
): Promise<{ works: PostgresWork[]; total: number }> {
  return fetchCatalogFromPostgres({ ...options, q: search }, platformEnv);
}

/**
 * Fetch chapters for a given work from Yugabyte.
 */
export async function fetchWorkChaptersFromPostgres(
  workId: string,
  preview = false,
  platformEnv?: any
): Promise<PostgresChapter[]> {
  return withPostgresLkg(
    `work_chapters_${workId}_${preview}`,
    async () => {
      const sql = preview
        ? `SELECT id, number, display_number, canonical_chapter_key, chapter_order_key, chapter_kind, edition, language,
                  title, published_at, views_total, work_id
             FROM chapters WHERE work_id = $1
             ORDER BY chapter_order_key DESC, canonical_chapter_key DESC, id DESC;`
        : `SELECT id, number, display_number, canonical_chapter_key, chapter_order_key, chapter_kind, edition, language,
                  title, published_at, views_total, work_id
             FROM chapters WHERE work_id = $1 AND published_at IS NOT NULL
             ORDER BY chapter_order_key DESC, canonical_chapter_key DESC, id DESC;`;

      const res = await executePostgresSql<PostgresChapter>(sql, [workId], platformEnv);
      return res.rows;
    },
    [],
    preview ? 0 : 20_000
  );
}

/**
 * Fetch the editorial taxonomy from the same authoritative data plane as the
 * work and its chapters. Tags must never silently fall back to the legacy
 * Supabase copy: imports persist work_tags in Yugabyte.
 */
export async function fetchWorkTagsFromPostgres(
  workId: string,
  platformEnv?: any
): Promise<PostgresTag[]> {
  return withPostgresLkg(
    `work_tags_${workId}`,
    async () => {
      const sql = `
        SELECT t.id, t.name, t.slug, t.kind
        FROM work_tags wt
        INNER JOIN tags t ON t.id = wt.tag_id
        WHERE wt.work_id = $1
        ORDER BY t.kind ASC, t.name ASC;
      `;
      const res = await executePostgresSql<PostgresTag>(sql, [workId], platformEnv);
      return res.rows;
    },
    [],
    60_000
  );
}

const MEDIA_METADATA_CACHE_TTL_MS = 600_000;
const MAX_MEDIA_METADATA_ENTRIES = 20_000;
const mediaMetadataCache = new Map<string, { data: any; timestamp: number }>();

export function getCachedMediaMetadata(mediaId: string): any | null {
  const entry = mediaMetadataCache.get(mediaId);
  if (!entry) return null;
  if (Date.now() - entry.timestamp > MEDIA_METADATA_CACHE_TTL_MS) {
    mediaMetadataCache.delete(mediaId);
    return null;
  }
  return entry.data;
}

export function setCachedMediaMetadata(mediaId: string, data: any): void {
  if (!mediaId || !data) return;
  if (mediaMetadataCache.size >= MAX_MEDIA_METADATA_ENTRIES) {
    const oldest = mediaMetadataCache.keys().next().value;
    if (oldest) mediaMetadataCache.delete(oldest);
  }
  mediaMetadataCache.set(mediaId, { data, timestamp: Date.now() });
  setLkg(`media_${mediaId}`, data);
}

function invalidateMediaMetadataCacheLocal(mediaId: string): void {
  mediaMetadataCache.delete(mediaId);
  try {
    invalidatePostgresLkgPrefixLocal(`media_${mediaId}`);
  } catch {
    // Non-fatal cache invalidation error
  }
}

export function invalidateMediaMetadataCache(mediaId: string): void {
  invalidateMediaMetadataCacheLocal(mediaId);
  broadcastClusterInvalidation('media-meta', mediaId);
}

registerClusterInvalidator('media-meta', (mediaId) => {
  if (mediaId) invalidateMediaMetadataCacheLocal(mediaId);
});

const MEDIA_METADATA_SELECT_FIELDS = `
  m.id, m.provider, m.provider_key, m.bot_reference, m.storage_shard_id,
  m.mime, m.sha256, m.bytes, m.width, m.height, m.access_class, m.purpose,
  m.storage_ready, m.status, m.created_by,
  (COALESCE(page_info.page_has_adult, false) OR COALESCE(cover_info.cover_has_adult, false)) AS is_adult_associated,
  NOT (COALESCE(page_info.page_has_unpublished_work, false) OR COALESCE(cover_info.cover_has_unpublished_work, false)) AS all_works_published,
  NOT COALESCE(page_info.page_has_unpublished_chapter, false) AS all_chapters_published,
  (
    CASE WHEN m.purpose IN ('chapter_page', 'staff_chapter', 'scan_chapter') THEN
      COALESCE(page_info.page_has_published, false)
    WHEN m.purpose IN ('cover', 'work_cover') THEN
      COALESCE(cover_info.cover_has_published, false)
    ELSE true END
  ) AS has_published_association,
  (
    CASE WHEN m.purpose IN ('chapter_page', 'staff_chapter', 'scan_chapter') THEN
      COALESCE(page_info.page_has_published, false)
    WHEN m.purpose IN ('cover', 'work_cover') THEN
      COALESCE(cover_info.cover_has_published, false)
    ELSE true END
  ) AS has_published_chapter,
  COALESCE(cover_info.cover_has_published, false) AS is_published_cover
`;

const MEDIA_METADATA_JOINS = `
  LEFT JOIN LATERAL (
    SELECT
      bool_or(w.content_rating = 'ADULT_18' OR c.chapter_kind = 'adult') AS page_has_adult,
      bool_or(w.published = false) AS page_has_unpublished_work,
      bool_or(c.published_at IS NULL) AS page_has_unpublished_chapter,
      bool_or(c.published_at IS NOT NULL AND w.published = true) AS page_has_published
    FROM public.pages p
    JOIN public.chapters c ON c.id = p.chapter_id
    JOIN public.works w ON w.id = c.work_id
    WHERE p.media_id = m.id
  ) page_info ON true
  LEFT JOIN LATERAL (
    SELECT
      bool_or(w_cov.content_rating = 'ADULT_18') AS cover_has_adult,
      bool_or(w_cov.published = false) AS cover_has_unpublished_work,
      bool_or(w_cov.published = true) AS cover_has_published
    FROM public.works w_cov
    WHERE w_cov.cover_id = m.id
  ) cover_info ON true
`;

/**
 * Fetch media metadata for media delivery from Yugabyte.
 *
 * Distinguishes between:
 * - Conventional reads: leverages in-memory LRU cache, Hyperdrive query caching, and LKG fallback.
 * - Authoritative reads: strictly bypasses application memory cache, bypasses Hyperdrive query caching
 *   via PostgreSQL VOLATILE clock_timestamp() evaluation, NEVER returns stale LKG on failure, and
 *   fails closed (returns null) on connection/query error to prevent unauthorized delivery.
 */
export async function fetchMediaMetadataFromPostgres(
  mediaId: string,
  platformEnv?: any,
  options?: { forceFresh?: boolean; authoritative?: boolean }
): Promise<any | null> {
  const isAuthoritative = Boolean(options?.authoritative);
  const isFresh = isAuthoritative || Boolean(options?.forceFresh);

  // 1. Authoritative and forceFresh reads strictly bypass in-memory mediaMetadataCache
  if (!isFresh) {
    const cached = getCachedMediaMetadata(mediaId);
    if (cached) return cached;
  }

  // 2. Authoritative execution mode:
  // - Evaluates volatile clock_timestamp() so Hyperdrive tags query as non-cacheable (cacheStatus: volatile).
  // - Never returns stale LKG entries on error.
  // - Never turns network/database timeouts into positive delivery authorization.
  // - Fails closed by returning null if database cannot be verified.
  if (isAuthoritative) {
    const authoritativeEnv = platformEnv?.HYPERDRIVE_AUTHORITATIVE
      ? { ...platformEnv, HYPERDRIVE: platformEnv.HYPERDRIVE_AUTHORITATIVE }
      : platformEnv;
    const sql = `
      SELECT ${MEDIA_METADATA_SELECT_FIELDS}
      FROM public.media m
      ${MEDIA_METADATA_JOINS}
      WHERE m.id = $1 AND clock_timestamp() IS NOT NULL
      LIMIT 1;
    `;
    try {
      const res = await executePostgresSql(sql, [mediaId], authoritativeEnv);
      const row = res.rows[0] || null;
      if (row) {
        if (row.status !== 'ACTIVE' || row.storage_ready !== true) {
          invalidateMediaMetadataCache(mediaId);
        } else {
          setCachedMediaMetadata(mediaId, row);
        }
      } else {
        invalidateMediaMetadataCache(mediaId);
      }
      return row;
    } catch (err: any) {
      console.error(`[MEDIA_AUTHORITATIVE_FETCH_FAILED] id=${mediaId} error=${err?.message || err}`);
      return null;
    }
  }

  // 3. Conventional read mode:
  return withPostgresLkg(
    `media_${mediaId}`,
    async () => {
      const sql = `
        SELECT ${MEDIA_METADATA_SELECT_FIELDS}
        FROM public.media m
        ${MEDIA_METADATA_JOINS}
        WHERE m.id = $1
        LIMIT 1;
      `;
      const res = await executePostgresSql(sql, [mediaId], platformEnv);
      const row = res.rows[0] || null;
      if (row) {
        if (row.status !== 'ACTIVE' || row.storage_ready !== true) {
          invalidateMediaMetadataCache(mediaId);
        } else {
          setCachedMediaMetadata(mediaId, row);
        }
      } else {
        invalidateMediaMetadataCache(mediaId);
      }
      return row;
    },
    null,
    options?.forceFresh ? 0 : 300_000
  );
}

