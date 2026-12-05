import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ execute: vi.fn(), del: vi.fn() }));
vi.mock('$lib/server/yugabyte', () => ({ executeYugabyteSql: mocks.execute }));
vi.mock('$lib/server/storage-router', () => ({ deleteTelegramObject: mocks.del }));
vi.mock('$env/dynamic/private', () => ({ env: {} }));

import { POST } from '../src/routes/api/upload/discard/+server';

const ID = '4e000000-0000-4000-8000-0000000000aa';
const call = (locals: Record<string, unknown>, body: string) =>
  POST({ locals, request: new Request('http://x/api/upload/discard', { method: 'POST', body }) } as any);
const status = async (p: Promise<unknown>) => p.then((r: any) => r.status, (e: any) => e.status);
const staff = { user: { id: 'u1' }, role: 'STAFF_SITE' };

beforeEach(() => {
  mocks.execute.mockReset();
  mocks.del.mockReset();
});

describe('POST /api/upload/discard (B-084)', () => {
  it('refuses anonymous and non-staff callers before touching the database', async () => {
    expect(await status(call({ user: null }, JSON.stringify({ ids: [ID] })))).toBe(401);
    expect(await status(call({ user: { id: 'u2' }, role: null }, JSON.stringify({ ids: [ID] })))).toBe(403);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('rejects malformed bodies and ids', async () => {
    for (const body of ['nope', JSON.stringify({ ids: ['x'] }), JSON.stringify({ ids: ID }), JSON.stringify({ ids: Array(301).fill(ID) })]) {
      expect(await status(call(staff, body))).toBe(400);
    }
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('scopes the delete to the caller and keeps media the guarded statement does not return', async () => {
    mocks.execute.mockResolvedValueOnce({ rows: [] });
    const res = await call(staff, JSON.stringify({ ids: [ID, ID] }));
    expect(await res.json()).toEqual({ discarded: 0 });
    expect(mocks.execute).toHaveBeenCalledTimes(1); // duplicates collapsed
    const [sql, params] = mocks.execute.mock.calls[0];
    expect(params).toEqual([ID, 'staff_chapter', 'u1', 24]);
    for (const guard of ['m.created_by = $3', 'm.purpose = $2', 'public.pages p', 'public.works w', 'public.shop_items si']) {
      expect(sql).toContain(guard);
    }
    expect(mocks.del).not.toHaveBeenCalled();
  });

  it('deletes the Telegram object and location rows of a discarded media', async () => {
    mocks.del.mockResolvedValue(true);
    mocks.execute.mockResolvedValueOnce({ rows: [{ bot_reference: 'b', channel_id: 'c', telegram_message_id: '9' }] }).mockResolvedValue({ rows: [] });
    const res = await call(staff, JSON.stringify({ ids: [ID] }));
    expect(await res.json()).toEqual({ discarded: 1 });
    expect(mocks.del).toHaveBeenCalledWith('b', 'c', '9');
    expect(mocks.execute.mock.calls.map((c) => c[0])).toEqual(expect.arrayContaining([expect.stringContaining('media_locations'), expect.stringContaining('media_records')]));
  });
});
