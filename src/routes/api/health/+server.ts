import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { withTimeout } from '$lib/server/resilience';
import { executePostgresSql, getPgPoolMetrics } from '$lib/server/postgres';

const startTime = Date.now();
let loopMonitor: { percentile: (p: number) => number; mean: number } | null = null;

function getEventLoopMetrics() {
  try {
    if (!loopMonitor && typeof globalThis !== 'undefined' && typeof process !== 'undefined' && process.versions?.node) {
      // Load node:perf_hooks lazily only when running on Node runtime so Cloudflare Worker bundle stays zero-Node.
      const perfHooks = (globalThis as any).process?.getBuiltinModule?.('node:perf_hooks');
      if (perfHooks?.monitorEventLoopDelay) {
        const h = perfHooks.monitorEventLoopDelay({ resolution: 10 });
        h.enable();
        loopMonitor = h;
      }
    }
    if (!loopMonitor) return null;
    return {
      meanMs: Math.round((loopMonitor.mean / 1e6) * 100) / 100,
      p95Ms: Math.round((loopMonitor.percentile(95) / 1e6) * 100) / 100,
      p99Ms: Math.round((loopMonitor.percentile(99) / 1e6) * 100) / 100
    };
  } catch {
    return null;
  }
}

function getProcessMetrics() {
  try {
    const proc = typeof globalThis !== 'undefined' ? (globalThis as any).process : null;
    if (!proc?.memoryUsage) return null;
    const mem = proc.memoryUsage();
    return {
      pid: proc.pid ?? null,
      rssMb: Math.round((mem.rss / 1048576) * 10) / 10,
      heapUsedMb: Math.round((mem.heapUsed / 1048576) * 10) / 10,
      heapTotalMb: Math.round((mem.heapTotal / 1048576) * 10) / 10
    };
  } catch {
    return null;
  }
}

export const GET: RequestHandler = async ({ url, platform }: any) => {
  const checkDb = url.searchParams.has('db');
  const includeMetrics = url.searchParams.has('metrics');

  const baseResponse: Record<string, any> = {
    status: 'ok',
    worker: true,
    uptime_seconds: Math.floor((Date.now() - startTime) / 1000),
    timestamp: new Date().toISOString()
  };
  if (includeMetrics) {
    baseResponse.runtime = {
      process: getProcessMetrics(),
      eventLoop: getEventLoopMetrics(),
      pgPool: getPgPoolMetrics()
    };
  }

  if (!checkDb) {
    return json(baseResponse, {
      headers: {
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        'X-Project-Nox-Edge': 'healthy'
      }
    });
  }

  // Bounded DB probe with 1000ms strict timeout against authoritative PostgreSQL 18
  try {
    const probeRes = await withTimeout(
      executePostgresSql('SELECT id FROM works LIMIT 1;', [], platform?.env),
      1000,
      null,
      'health_db_probe'
    );

    if (!probeRes || !probeRes.rows) {
      throw new Error('PostgreSQL probe timeout or unavailable');
    }

    return json(
      {
        ...baseResponse,
        db: {
          status: 'ok'
        }
      },
      {
        headers: {
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'X-Project-Nox-Edge': 'healthy',
          'X-Project-Nox-DB': 'ok'
        }
      }
    );
  } catch (err: any) {
    return json(
      {
        ...baseResponse,
        status: 'degraded',
        db: {
          status: 'error',
          error: err?.message || String(err)
        }
      },
      {
        status: 200,
        headers: {
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'X-Project-Nox-Edge': 'healthy',
          'X-Project-Nox-DB': 'error'
        }
      }
    );
  }
};
