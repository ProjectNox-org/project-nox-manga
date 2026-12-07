import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  executePostgresSql: vi.fn(),
  query: vi.fn(),
  connect: vi.fn().mockResolvedValue(undefined),
  end: vi.fn().mockResolvedValue(undefined)
}));
vi.mock('pg', () => ({
  Client: class {
    query = mocks.query;
    connect = mocks.connect;
    end = mocks.end;
  }
}));
vi.mock('$lib/server/postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/server/postgres')>();
  return {
    ...actual,
    executePostgresSql: mocks.executePostgresSql
  };
});
import { POST as shopPurchasePost } from '../src/routes/api/shop/purchase/+server';
import { POST as shopEquipPost } from '../src/routes/api/shop/equip/+server';

describe('YugabyteDB Native Actions Suite', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const purchaseRequest = () =>
    new Request('https://projectnox.org/api/shop/purchase', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ itemId: 'banner_aurora' })
    });
  const purchaseLocals = {
    user: { id: 'user-1' },
    role: 'USER',
    db: {}
  };
  const purchasePlatform = { env: { HYPERDRIVE: { connectionString: 'postgres://test' } } };

  it('purchases shop item directly through YSQL, deducting XP and updating member_inventory', async () => {
    mocks.executePostgresSql
      .mockResolvedValueOnce({
      rows: [{ id: 'banner_aurora', name: 'Aurora', price_xp: 500, min_level: 1, is_active: true }],
      rowCount: 1
      } as any)
      .mockResolvedValueOnce({ rows: [{ id: 'user-1', xp: 1000 }], rowCount: 1 } as any);
    mocks.query
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ rows: [{ item_id: 'banner_aurora' }] })
      .mockResolvedValueOnce({ rows: [{ xp: 500 }] })
      .mockResolvedValueOnce(undefined);

    const res = await shopPurchasePost({ request: purchaseRequest(), locals: purchaseLocals, platform: purchasePlatform } as any);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.item_id).toBe('banner_aurora');
    expect(body.remaining_xp).toBe(500);
    expect(mocks.query).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE members SET xp = xp - $1'),
      [500, 'user-1']
    );
  });

  it('returns an already-owned success without deducting XP', async () => {
    mocks.executePostgresSql
      .mockResolvedValueOnce({
        rows: [{ id: 'banner_aurora', name: 'Aurora', price_xp: 500, min_level: 1, is_active: true }],
        rowCount: 1
      } as any)
      .mockResolvedValueOnce({ rows: [{ id: 'user-1', xp: 1000 }], rowCount: 1 } as any);
    mocks.query
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ xp: 1000 }] })
      .mockResolvedValueOnce(undefined);

    const res = await shopPurchasePost({ request: purchaseRequest(), locals: purchaseLocals, platform: purchasePlatform } as any);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, already_owned: true, item_id: 'banner_aurora' });
    expect(mocks.query).not.toHaveBeenCalledWith(
      expect.stringContaining('UPDATE members SET xp = xp - $1'),
      expect.anything()
    );
  });

  it('rolls back the inventory insert when XP becomes insufficient', async () => {
    mocks.executePostgresSql
      .mockResolvedValueOnce({
        rows: [{ id: 'banner_aurora', name: 'Aurora', price_xp: 500, min_level: 1, is_active: true }],
        rowCount: 1
      } as any)
      .mockResolvedValueOnce({ rows: [{ id: 'user-1', xp: 1000 }], rowCount: 1 } as any);
    mocks.query
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ rows: [{ item_id: 'banner_aurora' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce(undefined);

    const response = shopPurchasePost({
      request: purchaseRequest(),
      locals: purchaseLocals,
      platform: purchasePlatform
    } as any);
    await expect(response).rejects.toMatchObject({ status: 400, body: { message: 'Saldo de XP insuficiente.' } });
    expect(mocks.query).toHaveBeenNthCalledWith(4, 'ROLLBACK');
  });

  it('equips cosmetic item directly through YSQL into members table', async () => {
    // 1. SELECT member_inventory (owned)
    mocks.executePostgresSql.mockResolvedValueOnce({ rows: [{ item_id: 'frame_cosmic' }], rowCount: 1 } as any);

    // 2. UPDATE members (avatar_frame_id)
    mocks.executePostgresSql.mockResolvedValueOnce({ rows: [], rowCount: 1 } as any);

    const req = new Request('https://projectnox.org/api/shop/equip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'AVATAR_FRAME', itemId: 'frame_cosmic' })
    });

    const locals = {
      user: { id: 'user-1' },
      role: 'USER',
      db: {}
    };

    const res = await shopEquipPost({ request: req, locals, platform: {} } as any);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.equipped).toBe(true);
    expect(body.item_id).toBe('frame_cosmic');

  });
});
