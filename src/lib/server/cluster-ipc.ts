/**
 * Lightweight zero-dependency cross-worker cache invalidation bus.
 * Safe in Cloudflare Workers, single-process Node, Vitest, and Node `cluster` workers.
 */

type InvalidatorFn = (key?: string) => void;

const GLOBAL_BUS_KEY = '__noxClusterInvalidators';
const GLOBAL_BROADCAST_KEY = '__noxClusterBroadcast';
const GLOBAL_HANDLER_KEY = '__noxHandleClusterInvalidation';
const GLOBAL_APPLYING_KEY = '__noxApplyingClusterInvalidation';

function getRegistry(): Map<string, Set<InvalidatorFn>> {
  const g = globalThis as Record<string, any>;
  if (!(g[GLOBAL_BUS_KEY] instanceof Map)) {
    g[GLOBAL_BUS_KEY] = new Map<string, Set<InvalidatorFn>>();
  }
  return g[GLOBAL_BUS_KEY];
}

function ensureGlobalHandler(): void {
  const g = globalThis as Record<string, any>;
  if (typeof g[GLOBAL_HANDLER_KEY] !== 'function') {
    g[GLOBAL_HANDLER_KEY] = (channel: string, key?: string) => {
      applyLocalClusterInvalidation(channel, key);
    };
  }
}

export function registerClusterInvalidator(channel: string, fn: InvalidatorFn): () => void {
  ensureGlobalHandler();
  const reg = getRegistry();
  let set = reg.get(channel);
  if (!set) {
    set = new Set();
    reg.set(channel, set);
  }
  set.add(fn);
  return () => {
    set?.delete(fn);
    if (set && set.size === 0) {
      reg.delete(channel);
    }
  };
}

export function applyLocalClusterInvalidation(channel: string, key?: string): number {
  const g = globalThis as Record<string, any>;
  const prev = Boolean(g[GLOBAL_APPLYING_KEY]);
  g[GLOBAL_APPLYING_KEY] = true;
  let invoked = 0;
  try {
    const handlers = getRegistry().get(channel);
    if (handlers) {
      for (const fn of handlers) {
        try {
          fn(key);
          invoked += 1;
        } catch {
          // Isolate cache invalidator callbacks
        }
      }
    }
  } finally {
    g[GLOBAL_APPLYING_KEY] = prev;
  }
  return invoked;
}

export function broadcastClusterInvalidation(channel: string, key?: string): void {
  const g = globalThis as Record<string, any>;
  if (g[GLOBAL_APPLYING_KEY]) return;
  const sender = g[GLOBAL_BROADCAST_KEY];
  if (typeof sender === 'function') {
    try {
      sender(channel, key);
    } catch {
      // Ignore closed IPC channel during shutdown
    }
  }
}
