import { executePostgresSql } from '$lib/server/postgres';
import { GAPS_SUMMARY_META_SQL, GAPS_SUMMARY_REFRESH_SQL } from '$lib/server/importer-gaps-sql';
import { loadSnapshot } from '$lib/server/importer-snapshot';

const WARMER_SYMBOL = Symbol.for('nox.importerPanelWarmerBooted');
const SNAPSHOT_WARM_INTERVAL_MS = 18_000;
const GAPS_CHECK_INTERVAL_MS = 180_000;
const GAPS_STALE_MS = 6 * 60_000;

function isTestRuntime(): boolean {
  return (
    typeof process !== 'undefined' &&
    (process.env?.VITEST === 'true' || process.env?.NODE_ENV === 'test')
  );
}

/**
 * Keeps the Importer admin snapshot and `importer_gaps_summary` warm on Node VPS
 * using the detached shared connection pool, avoiding slow cold-start hits.
 */
export function ensureImporterPanelWarmerBooted(): void {
  if (isTestRuntime() || typeof process === 'undefined' || !process.versions?.node) return;
  if (!process.env?.DATABASE_URL) return;
  if ((globalThis as any)[WARMER_SYMBOL]) return;
  (globalThis as any)[WARMER_SYMBOL] = true;

  const detachedPlatform = {
    env: {
      HYPERDRIVE: { connectionString: process.env.DATABASE_URL },
    },
  };

  let snapshotRunning = false;
  const warmSnapshot = async () => {
    if (snapshotRunning) return;
    snapshotRunning = true;
    try {
      await loadSnapshot({ locals: {}, platform: detachedPlatform }, { forceRefresh: false });
    } catch {
      // Background warm must never crash the server
    } finally {
      snapshotRunning = false;
    }
  };

  let gapsRunning = false;
  const warmGapsSummary = async () => {
    if (gapsRunning) return;
    gapsRunning = true;
    try {
      const { rows } = await executePostgresSql(GAPS_SUMMARY_META_SQL, [], detachedPlatform.env);
      const computedAt = rows?.[0]?.computed_at ? Date.parse(String(rows[0].computed_at)) : 0;
      if (!computedAt || Date.now() - computedAt > GAPS_STALE_MS) {
        await executePostgresSql(GAPS_SUMMARY_REFRESH_SQL, [], detachedPlatform.env, undefined, {
          queryTimeoutMs: 40_000,
        });
      }
    } catch {
      // Non-fatal; next tick retries cleanly
    } finally {
      gapsRunning = false;
    }
  };

  const bootTimer = setTimeout(() => {
    void warmSnapshot();
    void warmGapsSummary();
  }, 1500);
  bootTimer.unref?.();

  const snapshotTimer = setInterval(() => {
    void warmSnapshot();
  }, SNAPSHOT_WARM_INTERVAL_MS);
  snapshotTimer.unref?.();

  const gapsTimer = setInterval(() => {
    void warmGapsSummary();
  }, GAPS_CHECK_INTERVAL_MS);
  gapsTimer.unref?.();
}
