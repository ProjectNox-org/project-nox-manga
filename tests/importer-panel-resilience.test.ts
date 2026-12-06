import { describe, expect, it, vi } from 'vitest';

const sqlCalls: Array<{ sql: string; params: unknown[] }> = [];
let mockFailTaskCounts = false;

vi.mock('$lib/server/yugabyte', () => ({
  executeYugabyteSql: async (sql: string, params: unknown[] = []) => {
    sqlCalls.push({ sql, params });
    if (mockFailTaskCounts && /importer_lite_tasks/.test(sql) && /blocked_24h/.test(sql)) {
      throw new Error('simulated statement timeout');
    }
    if (/importer_heartbeat/.test(sql)) {
      if (/\bupdated_at\b/.test(sql)) {
        throw new Error('column "updated_at" does not exist');
      }
      return {
        rows: [
          {
            value: JSON.stringify({
              runtimeInstanceId: 'worker-1',
              chapterWorkers: 24,
              liveness: { at: new Date().toISOString() },
              site: { state: 'HEALTHY' },
            }),
          },
        ],
      };
    }
    if (/importer_gaps_summary_meta/.test(sql)) {
      return {
        rows: [
          {
            computed_at: new Date().toISOString(),
            works_with_gaps: 1588,
            total_gaps: 43503,
            total_blocked: 564,
            total_reconciling: 41605,
          },
        ],
      };
    }
    if (/importer_staff_requests/.test(sql)) {
      return {
        rows: [
          { id: 'req-1', work_id: 'w-1', status: 'ACTIVE', created_at: new Date().toISOString() },
        ],
      };
    }
    if (/recovery_in_flight/.test(sql)) {
      return {
        rows: [
          {
            computed_at: new Date().toISOString(),
            resolved: 3,
            recovery_in_flight: 142,
            totals: { total: 500, blocked: 420, retry: 80, limite: 10, unsafe: 5 },
            groups: [],
            sources: [],
            items: [],
          },
        ],
      };
    }
    return { rows: [] };
  },
  withYugabyteReadSession: async (env: any, fn: any) => fn(env),
  withYugabyteTransaction: async (env: any, fn: any) =>
    fn({
      query: async (sql: string, params: unknown[] = []) => {
        sqlCalls.push({ sql, params });
        if (/AS analyzed/.test(sql)) {
          return { rows: [{ analyzed: 50, human_review: 5, external_blocked: 10 }] };
        }
        return { rows: [] };
      },
    }),
}));

vi.mock('$lib/server/admin-cache', () => ({
  adminAuxPanelCache: new Map(),
  adminAuxPanelFlights: new Map(),
  withSingleFlightCache: async (_c: any, _f: any, _k: any, _ttl: any, fn: any) => fn(),
  invalidateAdminAuxPanelCache: () => {},
}));

import { loadSnapshot } from '../src/lib/server/importer-snapshot';
import { GET as errosGET } from '../src/routes/api/internal/importer/erros/+server';
import { POST as recuperarPOST } from '../src/routes/api/internal/importer/recuperar/+server';

describe('Importer Admin Panel Resilience & Honest Recovery Regression Suite', () => {
  it('hydrates gapsMeta, ACTIVE staff priority count, and server-side workerActive from settings JSON value without updated_at', async () => {
    mockFailTaskCounts = false;
    sqlCalls.length = 0;
    const snap: any = await loadSnapshot(
      { locals: { user: { id: 'admin-1' }, role: 'ADMIN' }, platform: { env: {} } },
      { forceRefresh: true },
    );
    const hbSql = sqlCalls.find((c) => /importer_heartbeat/.test(c.sql))?.sql || '';
    expect(hbSql).not.toMatch(/\bupdated_at\b/);
    expect(snap.gapsMeta).toMatchObject({
      worksWithGaps: 1588,
      totalGaps: 43503,
      totalBlocked: 564,
      totalReconciling: 41605,
    });
    expect(snap.activePrioritiesCount).toBe(1);
    expect(snap.workerActive).toBe(true);
    expect(snap.adaptiveCapacity?.siteHealth).toBe('HEALTHY');
    expect(typeof snap.heartbeatAgeSec).toBe('number');
  });

  it('honors `tipo` filter in POST /api/internal/importer/recuperar as MANUAL_CONTEXTUAL', async () => {
    sqlCalls.length = 0;
    const res = await recuperarPOST({
      locals: { user: { id: '00000000-0000-4000-8000-000000000001' }, role: 'ADMIN' },
      platform: { env: {} },
      request: new Request('http://localhost/api/internal/importer/recuperar', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tipo: 'permanente' }),
      }),
    } as any);
    expect([200, 202]).toContain(res.status);
    const insertRun = sqlCalls.find((c) => /INSERT INTO public\.importer_recovery_runs/.test(c.sql));
    expect(insertRun?.params?.[0]).toBe('MANUAL_CONTEXTUAL');
    expect(String(insertRun?.params?.[1] || '')).toContain('"tipo":"permanente"');
  });

  it('returns recovery_in_flight count from GET /api/internal/importer/erros', async () => {
    sqlCalls.length = 0;
    const res = await errosGET({
      locals: { user: { id: 'admin-1' }, role: 'ADMIN' },
      platform: { env: {} },
      url: new URL('http://localhost/api/internal/importer/erros'),
    } as any);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.recovery_in_flight).toBe(142);
    expect(body.resolved).toBe(3);
  });
});
