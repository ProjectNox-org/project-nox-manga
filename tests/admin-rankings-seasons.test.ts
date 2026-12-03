import { describe, expect, it, vi } from 'vitest';

// Production PG18 on 2026-12-03: no season tables (B-034).
const calls: string[] = [];
vi.mock('$lib/server/yugabyte', () => ({
  executeYugabyteSql: async (sql: string) => {
    calls.push(sql);
    if (sql.includes('to_regclass')) return { rows: [{ ok: false }] };
    if (/public\.season/.test(sql)) throw new Error('relation "public.seasons" does not exist');
    if (sql.includes('active_count')) return { rows: [{ active_count: 3, total_xp: 900 }] };
    return { rows: [] };
  },
}));

import { load } from '../src/routes/admin/rankings/+page.server';
import { POST } from '../src/routes/api/admin/rankings/reset/+server';

const admin = { user: { id: '10000000-0000-4000-8000-000000000001', email: 'a@x' }, role: 'ADMIN' };

describe('rankings without season tables (B-034)', () => {
  it('reports the seasons as not installed instead of a made-up "Temporada 1"', async () => {
    const data: any = await (load as any)({ locals: admin, platform: { env: {} } });
    expect(data.seasonsInstalled).toBe(false);
    expect(data.season).toBeNull();
    expect(data.metrics.activeSeasonalMembers).toBe(3);
  });

  it('refuses the reset with 503 before touching members', async () => {
    calls.length = 0;
    const request = new Request('https://nox.invalid/api/admin/rankings/reset', {
      method: 'POST',
      body: JSON.stringify({ confirmation: 'RESETAR XP' }),
    });
    await expect((POST as any)({ request, locals: admin, platform: { env: { SEASON_RESET_ENABLED: 'true' } } })).rejects.toMatchObject({ status: 503 });
    expect(calls.some((q) => /UPDATE\s+public\.members/i.test(q))).toBe(false);
  });
});
