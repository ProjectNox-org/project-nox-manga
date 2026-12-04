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
    executeYugabyteSql.mockResolvedValue({
      rows: [
        { work_id: 'w1', title: 'Obra Árvore', slug: 'obra-arvore', gaps: 3, reconciling: 2, blocked: 1, specials: 1, first_missing: ['2', '3', '4'] },
        { work_id: 'w2', title: 'Saudável', slug: 'saudavel', gaps: 0, reconciling: 0, blocked: 0, specials: 0, first_missing: [] },
      ],
    });
    const body = await (await call()).json();
    expect(body).toMatchObject({ analyzed: 2, healthy: 1, worksWithGaps: 1, totalGaps: 3, totalBlocked: 1, totalReconciling: 2, specials: 1, filter: 'lacunas', matching: 1 });
    expect(body.works.map((w: any) => w.work_id)).toEqual(['w1']);
    const [sql, params] = executeYugabyteSql.mock.calls[0];
    expect(params).toEqual([null]);
    expect(sql).toContain('s.confirmed AND s.has_chapter');
    expect(sql).toMatch(/EXISTS \(SELECT 1 FROM public\.pages p WHERE p\.chapter_id = c\.id\)/);
  });

  it('reports zero gaps honestly when nothing is missing', async () => {
    executeYugabyteSql.mockResolvedValue({ rows: [] });
    expect(await (await call()).json()).toMatchObject({ analyzed: 0, worksWithGaps: 0, totalGaps: 0, works: [] });
  });

  it('rejects a malformed work id before querying', async () => {
    const res = await call('ADMIN', 'work=abc');
    expect(res.status).toBe(400);
    expect(executeYugabyteSql).not.toHaveBeenCalled();
  });
});
