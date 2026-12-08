import { describe, expect, it, vi } from 'vitest';

const sql = vi.fn(async (_sql?: string, _params?: any[], _env?: any) => ({ rows: [], rowCount: 0 }));
vi.mock('$lib/server/postgres', async (orig) => ({ ...(await orig<any>()), executePostgresSql: sql }));
const { POST } = await import('../src/routes/api/v1/[...path]/+server');

const CH = '22222222-2222-4222-8222-222222222222';
const call = (user: any, body: any) =>
  POST({ locals: { user }, params: { path: 'events/read' }, request: new Request('http://x', { method: 'POST', body: JSON.stringify(body) }), platform: {} });

describe('POST /api/v1/events/read', () => {
  it('anonymous calls never touch chapter view counters', async () => {
    sql.mockClear();
    await call(null, { chapter_id: CH });
    expect(sql).not.toHaveBeenCalled();
  });
  it('signed-in offline sync (chapterId) records reading progress only', async () => {
    sql.mockClear();
    await call({ id: '11111111-1111-4111-8111-111111111111' }, { chapterId: CH, completed: true });
    expect(sql).toHaveBeenCalledTimes(1);
    expect(String(sql.mock.calls[0][0])).toContain('INSERT INTO public.reading');
  });
  it('rejects non-uuid chapter ids', async () => {
    await expect(call(null, { chapter_id: 'x' })).rejects.toMatchObject({ status: 400 });
  });
});
