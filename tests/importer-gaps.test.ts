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

const call = (role = 'ADMIN') => GET({ locals: { user: { id: 'u1' }, role }, platform: { env: {} } } as any);

beforeEach(() => {
  executeYugabyteSql.mockReset();
  sqlFailure = null;
});

describe('importer gaps from lite tasks (B-007)', () => {
  it('denies roles outside the importer policy without touching the database', async () => {
    const res = await call('MODERATOR');
    expect(res.status).toBe(403);
    expect(executeYugabyteSql).not.toHaveBeenCalled();
  });

  it('reports a failure as 500 instead of "no gaps"', async () => {
    sqlFailure = new Error('canceling statement due to statement timeout');
    const res = await call();
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain('statement timeout');
  });

  it('excludes chapters already published and summarizes totals', async () => {
    executeYugabyteSql.mockResolvedValue({
      rows: [{ work_id: 'w1', title: 'Obra', slug: 'obra', total: 3, blocked: 1, recovering: 0, queued: 2,
        top_reason: 'PAGE_HTTP_404', first_missing: ['2', '3', '4'], works_with_gaps: 1, total_gaps: 3, total_blocked: 1 }],
    });
    const body = await (await call()).json();
    expect(body).toMatchObject({ worksWithGaps: 1, totalGaps: 3, totalBlocked: 1 });
    expect(body.works[0]).not.toHaveProperty('total_gaps');
    const [sql] = executeYugabyteSql.mock.calls[0];
    expect(sql).toContain("state <> 'DONE'");
    expect(sql).toMatch(/NOT EXISTS[^)]*canonical_chapter_key = t\.chapter_key/);
  });

  it('reports zero gaps honestly when nothing is missing', async () => {
    executeYugabyteSql.mockResolvedValue({ rows: [] });
    expect(await (await call()).json()).toMatchObject({ worksWithGaps: 0, totalGaps: 0, works: [] });
  });
});
