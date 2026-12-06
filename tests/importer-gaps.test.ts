import { beforeEach, describe, expect, it, vi } from 'vitest';

const executeYugabyteSql = vi.fn();
let sqlFailure: Error | null = null;
vi.mock('$lib/server/yugabyte', () => ({
  executeYugabyteSql: async (...args: any[]) => {
    if (sqlFailure) throw sqlFailure;
    return executeYugabyteSql(...args);
  },
}));

import { GET } from '../src/routes/api/internal/importer/gaps/+server';

const call = (role = 'ADMIN', qs = '') =>
  GET({ url: new URL(`http://x/api?${qs}`), locals: { user: { id: 'u1' }, role }, platform: { env: {} } } as any);

beforeEach(() => {
  executeYugabyteSql.mockReset();
  sqlFailure = null;
});

describe('importer gaps from lite tasks (B-007)', () => {
  it('denies roles outside the importer policy without touching the database', async () => {
    const res = await call('GERENTE');
    expect(res.status).toBe(403);
    expect(executeYugabyteSql).not.toHaveBeenCalled();
  });

  it('reports a failure as 500 instead of "no gaps"', async () => {
    sqlFailure = new Error('canceling statement due to statement timeout');
    const res = await call();
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain('statement timeout');
  });

  it('summarizes analyzed works, filters and keeps the Resumo totals', async () => {
    const workRows = [
      { work_id: 'w1', title: 'Obra Árvore', slug: 'obra-arvore', gaps: 3, reconciling: 2, blocked: 1, specials: 1, first_missing: ['2', '3', '4'] },
      { work_id: 'w2', title: 'Saudável', slug: 'saudavel', gaps: 0, reconciling: 0, blocked: 0, specials: 0, first_missing: [] },
    ];
    executeYugabyteSql
      .mockResolvedValueOnce({ rows: [{ computed_at: '2026-12-06T00:00:00Z' }] })
      .mockResolvedValueOnce({ rows: workRows });
    const body = await (await call()).json();
    expect(body).toMatchObject({ analyzed: 2, healthy: 1, worksWithGaps: 1, totalGaps: 3, totalBlocked: 1, totalReconciling: 2, specials: 1, filter: 'lacunas', matching: 1 });
    expect(body.works.map((w: any) => w.work_id)).toEqual(['w1']);
    expect(executeYugabyteSql.mock.calls[0][0]).toContain('importer_gaps_summary_meta');
    expect(executeYugabyteSql.mock.calls[1][0]).toContain('importer_gaps_summary');
  });

  it('falls back to GAPS_SUMMARY_SQL when summary cache table does not exist', async () => {
    const missingTableErr = Object.assign(new Error('relation "public.importer_gaps_summary" does not exist'), { code: '42P01' });
    executeYugabyteSql
      .mockRejectedValueOnce(missingTableErr)
      .mockRejectedValueOnce(missingTableErr)
      .mockRejectedValueOnce(missingTableErr)
      .mockResolvedValueOnce({
        rows: [
          { work_id: 'w1', title: 'Fallback', slug: 'fallback', gaps: 1, reconciling: 0, blocked: 0, specials: 0, first_missing: ['2'] },
        ],
      });
    const body = await (await call('ADMIN', 'fresh=1')).json();
    expect(body.analyzed).toBe(1);
    const fallbackCall = executeYugabyteSql.mock.calls.at(-1)!;
    expect(fallbackCall[1]).toEqual([null]);
    expect(fallbackCall[0]).toContain('s.confirmed AND s.has_chapter');
    expect(fallbackCall[0]).toMatch(/EXISTS \(SELECT 1 FROM public\.pages p WHERE p\.chapter_id = c\.id\)/);
  });

  it('reports zero gaps honestly when nothing is missing', async () => {
    executeYugabyteSql
      .mockResolvedValueOnce({ rows: [{ computed_at: new Date().toISOString() }] })
      .mockResolvedValueOnce({ rows: [] });
    expect(await (await call('ADMIN', 'fresh=1')).json()).toMatchObject({ analyzed: 0, worksWithGaps: 0, totalGaps: 0, works: [] });
  });

  it('rejects a malformed work id before querying', async () => {
    const res = await call('ADMIN', 'work=abc');
    expect(res.status).toBe(400);
    expect(executeYugabyteSql).not.toHaveBeenCalled();
  });
});
