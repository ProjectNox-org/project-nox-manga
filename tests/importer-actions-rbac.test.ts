import { describe, expect, it, vi } from 'vitest';

const executeYugabyteSql = vi.fn(async () => ({ rows: [] }));
vi.mock('$lib/server/yugabyte', () => ({ executeYugabyteSql: (...a: any[]) => (executeYugabyteSql as any)(...a) }));
vi.mock('$lib/server/importer-snapshot', () => ({ invalidateImporterSnapshotCache: vi.fn(), loadSnapshot: vi.fn() }));

import { actions } from '../src/routes/admin/importer/+page.server';

const event = (role: string) => ({
  request: new Request('https://nox.invalid/admin/importer?/retryAll', { method: 'POST', body: new FormData() }),
  locals: { user: { id: 'u1' }, role },
  platform: { env: {} },
});

describe('importer form actions enforce the importer role policy', () => {
  it.each(['MODERATOR', 'GERENTE'])('rejects %s on every action before any SQL runs', async (role) => {
    for (const [name, run] of Object.entries(actions)) {
      await expect((run as any)(event(role)), name).rejects.toMatchObject({ status: 403 });
    }
    expect(executeYugabyteSql).not.toHaveBeenCalled();
  });

  it('lets an allowed role reach the action', async () => {
    await (actions as any).retryAll(event('STAFF_SITE'));
    expect(executeYugabyteSql).toHaveBeenCalled();
  });

  it('reports a legacy-queue action that changed nothing as 409, not success', async () => {
    executeYugabyteSql.mockResolvedValueOnce({ rows: [], rowCount: 0 } as any);
    const res: any = await (actions as any).retryAll(event('ADMIN'));
    expect(res.status).toBe(409);
    expect(res.data.error).toContain('Importer V3');
  });
});

