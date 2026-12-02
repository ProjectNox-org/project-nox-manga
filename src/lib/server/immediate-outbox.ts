const MAX_IMMEDIATE_OUTBOX_DISPATCHES = 4;
let activeImmediateDispatches = 0;

/**
 * Immediate non-blocking dispatch is safe on Node.js runtime hosts (where hooks.server.ts
 * attaches `platform = { env }`), while Cloudflare Workers / Hyperdrive must remain purely
 * cron-driven (`HYPERDRIVE` or `context.waitUntil` present).
 */
export function canDispatchOutboxImmediately(platform?: any): boolean {
  if (!platform) return true;
  if (platform?.env?.HYPERDRIVE) return false;
  if (typeof platform?.context?.waitUntil === 'function') return false;
  return true;
}

/**
 * Schedules immediate outbox processing on the next microtask without blocking the HTTP response,
 * bounded by MAX_IMMEDIATE_OUTBOX_DISPATCHES so durable outbox + timer act as backpressure.
 */
export function scheduleImmediateOutboxTask(task: () => Promise<unknown>): boolean {
  if (activeImmediateDispatches >= MAX_IMMEDIATE_OUTBOX_DISPATCHES) {
    return false;
  }
  activeImmediateDispatches += 1;
  queueMicrotask(() => {
    Promise.resolve()
      .then(task)
      .catch((err) => {
        console.error('[OUTBOX_IMMEDIATE_DISPATCH_ERR]', {
          message: String((err as any)?.message || err).slice(0, 200)
        });
      })
      .finally(() => {
        activeImmediateDispatches = Math.max(0, activeImmediateDispatches - 1);
      });
  });
  return true;
}
