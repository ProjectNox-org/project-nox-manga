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
import { POST as autoResetPost } from '../src/routes/api/internal/season-auto-reset/+server';
import { formatSaoPaulo, parseSeasonDate, validateSeasonInput } from '../src/lib/server/seasons-admin';

const admin = { user: { id: '10000000-0000-4000-8000-000000000001', email: 'a@x' }, role: 'ADMIN' };

describe('rankings without season tables (B-034)', () => {
  it('reports the seasons as not installed instead of a made-up "Temporada 1"', async () => {
    const data: any = await (load as any)({ locals: admin, platform: { env: {} }, url: new URL('https://nox.invalid/admin/rankings') });
    expect(data.seasonsInstalled).toBe(false);
    expect(data.season).toBeNull();
    expect(data.metrics.activeSeasonalMembers).toBe(3);
  });

  it('refuses the reset with 503 before touching members', async () => {
    calls.length = 0;
    const request = new Request('https://nox.invalid/api/admin/rankings/reset', {
      method: 'POST',
      body: JSON.stringify({ confirmation: 'RESETAR XP', season_id: 'season_1' }),
    });
    await expect((POST as any)({ request, locals: admin, platform: { env: { SEASON_RESET_ENABLED: 'true' } } })).rejects.toMatchObject({ status: 503 });
    expect(calls.some((q) => /UPDATE\s+public\.members/i.test(q))).toBe(false);
  });
});

describe('season input rules (M27)', () => {
  it('reads naive panel times as Brasília and rejects inverted dates', () => {
    expect(parseSeasonDate('2027-01-01T00:00')!.toISOString()).toBe('2027-01-01T03:00:00.000Z');
    expect(parseSeasonDate('amanhã')).toBeNull();
    expect(validateSeasonInput({ name: 'Teste', starts_at: '2027-02-01T00:00', ends_at: '2027-01-01T00:00' })).toMatchObject({ ok: false });
    expect(validateSeasonInput({ name: 'Teste', starts_at: '2027-01-01T00:00', ends_at: '2027-03-01T00:00' })).toMatchObject({ ok: true });
    expect(formatSaoPaulo('2027-01-01T03:00:00Z')).toBe('2027-01-01 00:00:00 -03:00');
  });
});

describe('season-auto-reset security & preflight', () => {
  it('rejects unauthenticated or wrong Bearer calls with 401', async () => {
    const reqNoAuth = new Request('https://nox.invalid/api/internal/season-auto-reset', { method: 'POST' });
    await expect(
      (autoResetPost as any)({
        request: reqNoAuth,
        locals: { user: null, role: null },
        platform: { env: { NOX_STORAGE_BRIDGE_TOKEN: 'secret-token' } },
        url: new URL('https://nox.invalid/api/internal/season-auto-reset')
      })
    ).rejects.toMatchObject({ status: 401 });

    const reqBadAuth = new Request('https://nox.invalid/api/internal/season-auto-reset', {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong' }
    });
    await expect(
      (autoResetPost as any)({
        request: reqBadAuth,
        locals: { user: null, role: null },
        platform: { env: { NOX_STORAGE_BRIDGE_TOKEN: 'secret-token' } },
        url: new URL('https://nox.invalid/api/internal/season-auto-reset')
      })
    ).rejects.toMatchObject({ status: 401 });
  });
});
