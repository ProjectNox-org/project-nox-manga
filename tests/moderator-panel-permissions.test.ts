import { beforeEach, describe, expect, it, vi } from 'vitest';

// OBS-007 (owner decision 2026-12-03): the Moderador is a global administrator just below the Líder.
const { runEditorAction, runOwnerAction } = vi.hoisted(() => ({
  runEditorAction: vi.fn(async (..._args: unknown[]) => ({ ok: true, id: 'w1' })),
  runOwnerAction: vi.fn(async (..._args: unknown[]) => ({ ok: true })),
}));
vi.mock('$lib/server/editor-actions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/server/editor-actions')>()),
  runEditorAction,
  runOwnerAction,
}));
vi.mock('$lib/server/yugabyte', () => ({
  executeYugabyteSql: vi.fn(async () => ({ rows: [{ result: { ok: true, id: 'c1' } }], rowCount: 1 })),
}));

import { POST } from '../src/routes/api/action/+server';
import { editor } from '../src/lib/server/db';

const call = (role: string, scope: string, action: string, data: Record<string, unknown> = {}) =>
  POST({
    request: new Request('https://nox.test/api/action', { method: 'POST', body: JSON.stringify({ scope, action, data }) }),
    locals: { user: { id: `${role}-1` }, role },
    platform: { env: {} },
  } as any);

beforeEach(() => {
  runEditorAction.mockClear();
  runOwnerAction.mockClear();
});

describe('Moderador panel permissions (OBS-007)', () => {
  it('lets the Moderador save works and tags and publish through the editorial API', async () => {
    for (const action of ['work', 'tag', 'publish']) {
      const res = await call('MODERATOR', 'editor', action, { title: 'T', slug: 't' });
      expect(res.status).toBe(200);
    }
    expect(runEditorAction).toHaveBeenCalledTimes(3);
    expect(runEditorAction.mock.calls[0][2]).toBe('MODERATOR-1');
  });

  it('lets the Moderador save a chapter (canonical chapter write)', async () => {
    const res = await call('MODERATOR', 'editor', 'chapter', { work_id: 'w1', number: 1 });
    expect(res.status).toBe(200);
  });

  it('lets the Moderador moderate comments but keeps settings, hard deletes and test flags Líder-only', async () => {
    expect((await call('MODERATOR', 'owner', 'moderate', { id: 'c1', removed: true })).status).toBe(200);
    for (const action of ['setting', 'delete_work', 'delete_chapter', 'toggle_test_account']) {
      await expect(call('MODERATOR', 'owner', action, { id: 'x', key: 'site_name' })).rejects.toMatchObject({ status: 403 });
    }
    expect(runOwnerAction).toHaveBeenCalledTimes(1);
  });

  it('keeps the Líder able to run every owner action', async () => {
    expect((await call('ADMIN', 'owner', 'setting', { key: 'site_name', value: 'Nox' })).status).toBe(200);
  });

  it('denies the editorial API to a Scan Gerente id and to readers', async () => {
    for (const role of ['GERENTE', 'USER']) {
      await expect(call(role, 'editor', 'work', { title: 'T', slug: 't' })).rejects.toMatchObject({ status: 403 });
    }
    expect(runEditorAction).not.toHaveBeenCalled();
  });

  it('opens the editor pages (editor()) to Líder, Moderador and Staff only', () => {
    for (const role of ['ADMIN', 'MODERATOR', 'STAFF_SITE', 'EDITOR']) expect(() => editor({ user: { id: 'u' }, role } as any)).not.toThrow();
    for (const role of ['GERENTE', 'USER']) expect(() => editor({ user: { id: 'u' }, role } as any)).toThrow();
  });
});
