import { describe, expect, it, vi, beforeEach } from 'vitest';
import fsp from 'node:fs/promises';
import path from 'node:path';

interface MockMember {
  id: string;
  username: string;
  display_name: string;
  season_xp: number;
  lifetime_xp: number;
  xp: number; // spendable shop balance
  created_at: string;
  is_test: boolean;
  suspended: boolean;
  avatar_id: string | null;
  avatar_crop: Record<string, unknown>;
  avatar_frame_id: string | null;
  name_color: string | null;
  equipped_title_id: string | null;
}

interface MockSeason {
  id: string;
  name: string;
  number: number;
  starts_at: string;
  ends_at: string;
  is_active: boolean;
  rules_text: string;
}

const mockState = vi.hoisted(() => ({
  seasons: [] as MockSeason[],
  members: [] as MockMember[],
  seasonWinners: [] as any[],
  shopItems: [] as any[],
  memberInventory: [] as any[],
  seasonResets: [] as any[],
  auditLog: [] as any[],
  nowIso: '2027-06-06T00:12:00.000Z'
}));

vi.mock('$lib/server/ranking-cache', () => ({
  invalidateRankingCache: vi.fn()
}));

vi.mock('$lib/server/admin-cache', () => ({
  adminAuxPanelCache: { clear: vi.fn() }
}));

vi.mock('$lib/server/postgres', () => {
  const executeMockQuery = async (sql: string, params: any[] = []) => {
    const q = sql.replace(/\s+/g, ' ').trim();

    if (q.startsWith('SELECT pg_advisory_xact_lock')) {
      return { rows: [{ pg_advisory_xact_lock: '' }] };
    }

    if (q.includes('FROM public.seasons WHERE is_active = true')) {
      const active = mockState.seasons
        .filter((s) => s.is_active)
        .sort((a, b) => b.number - a.number)[0];
      return { rows: active ? [{ ...active }] : [] };
    }

    if (q.includes('AS due')) {
      const endsAtMs = new Date(params[0]).getTime();
      const nowMs = new Date(mockState.nowIso).getTime();
      return { rows: [{ due: endsAtMs <= nowMs }] };
    }

    if (q.includes('FROM public.season_resets WHERE season_id = $1')) {
      const found = mockState.seasonResets.find((r) => r.season_id === params[0]);
      return { rows: found ? [{ '?column?': 1 }] : [] };
    }

    if (q.includes('FROM public.members m') && q.includes('LIMIT 3')) {
      const rows = mockState.members
        .filter((m) => (m.season_xp || 0) > 0 && !m.is_test && !m.suspended)
        .sort((a, b) => {
          if (b.season_xp !== a.season_xp) return b.season_xp - a.season_xp;
          if (a.created_at !== b.created_at) return a.created_at.localeCompare(b.created_at);
          return a.id.localeCompare(b.id);
        })
        .slice(0, 3)
        .map((m) => ({ ...m }));
      return { rows };
    }

    if (q.startsWith('INSERT INTO public.season_winners')) {
      const [season_id, place, user_id, username, display_name, avatar_id, avatar_crop, avatar_frame_id, name_color, season_xp, final_level, equipped_title] = params;
      if (!mockState.seasonWinners.some((w) => w.season_id === season_id && w.place === place)) {
        mockState.seasonWinners.push({
          season_id, place, user_id, username, display_name, avatar_id, avatar_crop, avatar_frame_id, name_color, season_xp, final_level, equipped_title
        });
      }
      return { rows: [] };
    }

    if (q.startsWith('INSERT INTO public.shop_items')) {
      const [id, name, description, rarity, badge_color] = params;
      if (!mockState.shopItems.some((item) => item.id === id)) {
        mockState.shopItems.push({ id, name, description, kind: 'TITLE', rarity, status: 'ARCHIVED', badge_color });
      }
      return { rows: [] };
    }

    if (q.startsWith('INSERT INTO public.member_inventory')) {
      const [user_id, item_id] = params;
      if (!mockState.memberInventory.some((inv) => inv.user_id === user_id && inv.item_id === item_id)) {
        mockState.memberInventory.push({ user_id, item_id, origin: 'EVENT' });
      }
      return { rows: [] };
    }

    if (q.startsWith('UPDATE public.members SET equipped_title_id = $1 WHERE id = $2')) {
      const target = mockState.members.find((m) => m.id === params[1]);
      if (target) target.equipped_title_id = params[0];
      return { rows: [] };
    }

    if (q.includes('AS cnt') && q.includes('AS total_xp')) {
      const affected = mockState.members.filter((m) => (m.season_xp || 0) > 0 && !m.is_test);
      return {
        rows: [
          {
            cnt: affected.length,
            total_xp: affected.reduce((sum, m) => sum + (m.season_xp || 0), 0)
          }
        ]
      };
    }

    if (q.startsWith('INSERT INTO public.season_resets')) {
      mockState.seasonResets.push({
        season_id: params[0],
        admin_user_id: params[1],
        admin_email: params[2],
        total_members_reset: params[3],
        total_season_xp_reset: params[4],
        notes: params[5]
      });
      return { rows: [] };
    }

    if (q.includes("equipped_title_id LIKE 'titulo-nv%'")) {
      for (const m of mockState.members) {
        if (m.equipped_title_id?.startsWith('titulo-nv')) {
          m.equipped_title_id = null;
        }
      }
      return { rows: [] };
    }

    if (q.startsWith('UPDATE public.members SET season_xp = 0')) {
      for (const m of mockState.members) {
        if ((m.season_xp || 0) > 0) m.season_xp = 0;
      }
      return { rows: [] };
    }

    if (q.startsWith('UPDATE public.seasons SET is_active = false')) {
      const target = mockState.seasons.find((s) => s.id === params[0]);
      if (target) target.is_active = false;
      return { rows: [] };
    }

    if (q.includes("= 'agendada'")) {
      return { rows: [] };
    }

    if (q.includes('COALESCE(max(number), 0) + 1 AS n')) {
      const maxNum = mockState.seasons.reduce((acc, s) => Math.max(acc, s.number), 0);
      return { rows: [{ n: maxNum + 1 }] };
    }

    if (q.startsWith('INSERT INTO public.seasons')) {
      const [id, name, number, rules_text] = params;
      const start = new Date(mockState.nowIso);
      const end = new Date(start);
      end.setUTCMonth(end.getUTCMonth() + 6);
      mockState.seasons.push({
        id,
        name,
        number,
        starts_at: start.toISOString(),
        ends_at: end.toISOString(),
        is_active: true,
        rules_text
      });
      return { rows: [] };
    }

    if (q.startsWith('INSERT INTO public.audit_log')) {
      mockState.auditLog.push({ actor_id: params[0], metadata: JSON.parse(params[1]) });
      return { rows: [] };
    }

    return { rows: [] };
  };

  return {
    executePostgresSql: vi.fn(executeMockQuery),
    withPostgresTransaction: vi.fn(async (_env: any, fn: (client: any) => Promise<any>) => {
      return fn({ query: executeMockQuery });
    })
  };
});

import { executeSeasonReset, SEASON_CYCLE_MONTHS } from '$lib/server/seasons-admin';
import { formatReadableChapterLabel } from '$lib/server/importer-snapshot';

describe('Onda 5D: Season 1 6-Month Window, Reset & Hall of Fame Isolation', () => {
  beforeEach(() => {
    mockState.nowIso = '2027-06-06T00:12:00.000Z';
    mockState.seasons = [
      {
        id: 'season_1',
        name: 'Temporada 1',
        number: 1,
        starts_at: '2026-12-06T00:11:59.453Z',
        ends_at: '2027-06-06T00:11:59.453Z',
        is_active: true,
        rules_text: 'Ciclo semestral (6 meses)'
      }
    ];
    mockState.members = [
      {
        id: 'u-top1',
        username: 'akira',
        display_name: 'Akira',
        season_xp: 4800,
        lifetime_xp: 9200,
        xp: 1250,
        created_at: '2026-01-10T10:00:00Z',
        is_test: false,
        suspended: false,
        avatar_id: 'av1',
        avatar_crop: { scale: 1 },
        avatar_frame_id: null,
        name_color: '#dfc28d',
        equipped_title_id: 'titulo-nv5'
      },
      {
        id: 'u-suspended',
        username: 'cheater',
        display_name: 'Suspended User',
        season_xp: 99999,
        lifetime_xp: 99999,
        xp: 500,
        created_at: '2026-01-01T10:00:00Z',
        is_test: false,
        suspended: true,
        avatar_id: null,
        avatar_crop: {},
        avatar_frame_id: null,
        name_color: null,
        equipped_title_id: null
      },
      {
        id: 'u-top2',
        username: 'yuna',
        display_name: 'Yuna',
        season_xp: 3100,
        lifetime_xp: 5100,
        xp: 770,
        created_at: '2026-02-15T10:00:00Z',
        is_test: false,
        suspended: false,
        avatar_id: null,
        avatar_crop: {},
        avatar_frame_id: null,
        name_color: null,
        equipped_title_id: null
      }
    ];
    mockState.seasonWinners = [];
    mockState.shopItems = [];
    mockState.memberInventory = [];
    mockState.seasonResets = [];
    mockState.auditLog = [];
  });

  it('skips auto-reset before the 6-month season end date and keeps all XP intact', async () => {
    expect(SEASON_CYCLE_MONTHS).toBe(6);
    mockState.nowIso = '2027-03-01T12:00:00.000Z';

    const res = await executeSeasonReset({
      expectedSeasonId: 'season_1',
      onlyIfDue: true,
      trigger: 'auto'
    });

    expect(res.status).toBe(200);
    expect(res.body.skipped).toBe(true);
    expect(res.body.reason).toBe('not_due_yet');
    expect(mockState.members[0].season_xp).toBe(4800);
    expect(mockState.seasonWinners).toHaveLength(0);
  });

  it('closes season_1 at due date, records Hall of Fame, resets season_xp while preserving lifetime_xp & shop xp, and opens 6-month season_2', async () => {
    const res = await executeSeasonReset({
      expectedSeasonId: 'season_1',
      onlyIfDue: true,
      trigger: 'auto'
    });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.season_reset).toBe('season_1');
    expect(res.body.next_season).toBe('season_2');
    expect(res.body.winners).toEqual(['u-top1', 'u-top2']); // excludes suspended user

    // Podium recorded + Hall of Fame titles granted
    expect(mockState.seasonWinners).toHaveLength(2);
    expect(mockState.seasonWinners[0].place).toBe(1);
    expect(mockState.seasonWinners[0].user_id).toBe('u-top1');
    expect(mockState.shopItems.length).toBe(2);
    expect(mockState.memberInventory.length).toBe(2);

    // season_xp zeroed, lifetime_xp & shop balance xp untouched
    expect(mockState.members[0].season_xp).toBe(0);
    expect(mockState.members[0].lifetime_xp).toBe(9200);
    expect(mockState.members[0].xp).toBe(1250);
    expect(mockState.members[2].season_xp).toBe(0);
    expect(mockState.members[2].lifetime_xp).toBe(5100);
    expect(mockState.members[2].xp).toBe(770);

    // Next season is active & exactly 6 months
    const season2 = mockState.seasons.find((s) => s.id === 'season_2');
    expect(season2?.is_active).toBe(true);
    const monthsDiff =
      (new Date(season2!.ends_at).getUTCFullYear() - new Date(season2!.starts_at).getUTCFullYear()) * 12 +
      (new Date(season2!.ends_at).getUTCMonth() - new Date(season2!.starts_at).getUTCMonth());
    expect(monthsDiff).toBe(6);

    // Repeating reset for season_1 fails safely with 409
    const duplicate = await executeSeasonReset({ expectedSeasonId: 'season_1', trigger: 'auto' });
    expect(duplicate.status).toBe(409);
  });

  it('aligns migration SQL and public ranking fallback dates to the 6-month Season 1 BRT-midnight window', async () => {
    const repoRoot = process.cwd();
    const migrationSql = await fsp.readFile(
      path.join(repoRoot, 'supabase/migrations/20261206080000_align_season1_brt_midnight.sql'),
      'utf8'
    );
    const rankingServer = await fsp.readFile(
      path.join(repoRoot, 'src/routes/ranking/+page.server.ts'),
      'utf8'
    );
    const rankingSvelte = await fsp.readFile(
      path.join(repoRoot, 'src/routes/ranking/+page.svelte'),
      'utf8'
    );
    const hallServer = await fsp.readFile(
      path.join(repoRoot, 'src/routes/ranking/hall-da-fama/+page.server.ts'),
      'utf8'
    );

    expect(migrationSql).toContain("'2026-12-06 03:00:00+00'");
    expect(migrationSql).toContain("'2027-06-06 03:00:00+00'");
    expect(rankingServer).toContain('2026-12-06T03:00:00.000Z');
    expect(rankingServer).toContain('2027-06-06T03:00:00.000Z');
    expect(hallServer).toContain('2026-12-06T03:00:00.000Z');
    expect(hallServer).toContain('2027-06-06T03:00:00.000Z');
    expect(rankingSvelte).not.toContain('01/10/2026');
    expect(rankingSvelte).not.toContain('31/12/2026');
    expect(rankingSvelte).toContain('formatSeasonDateBrt');
  });
});

describe('Onda 5D: Importer Label Sanitization & Mobile Responsiveness Guards', () => {
  it('never leaks raw n|0000000... sort keys via formatReadableChapterLabel', () => {
    expect(formatReadableChapterLabel('n|000000000007|000000000000|||cap%C3%ADtulo%207')).toBe('7');
    expect(formatReadableChapterLabel('n|000000000116|000000000000|||cap%C3%ADtulo%20116')).toBe('116');
    expect(formatReadableChapterLabel('n|000000000010|500000000000|||')).toBe('10.5');
    expect(formatReadableChapterLabel('s|000000000000|extra||')).toBe('extra');
  });

  it('includes mobile card responsiveness, CSS cascade ordering, health hero & staff fallback guards, and ScrollableTabsRow integration', async () => {
    const repoRoot = process.cwd();
    const [batchModal, workEditor, importerPage, lojaPage, ticketsPage, adminLayout, healthPage, staffPage] = await Promise.all([
      fsp.readFile(path.join(repoRoot, 'src/lib/components/BatchChapterModal.svelte'), 'utf8'),
      fsp.readFile(path.join(repoRoot, 'src/routes/admin/obras/[id]/+page.svelte'), 'utf8'),
      fsp.readFile(path.join(repoRoot, 'src/routes/admin/importer/+page.svelte'), 'utf8'),
      fsp.readFile(path.join(repoRoot, 'src/routes/admin/loja/+page.svelte'), 'utf8'),
      fsp.readFile(path.join(repoRoot, 'src/routes/admin/tickets/+page.svelte'), 'utf8'),
      fsp.readFile(path.join(repoRoot, 'src/routes/admin/+layout.svelte'), 'utf8'),
      fsp.readFile(path.join(repoRoot, 'src/routes/admin/health/+page.svelte'), 'utf8'),
      fsp.readFile(path.join(repoRoot, 'src/routes/admin/staff/+page.svelte'), 'utf8')
    ]);

    expect(batchModal).toContain('@media (max-width: 640px)');
    expect(batchModal).toContain('grid-template-columns: auto minmax(0, 1fr)');
    expect(workEditor).toContain('data-testid="chapters-mobile-cards"');
    expect(workEditor.indexOf('manual-upload-job-banner')).toBeLessThan(workEditor.indexOf('id="capitulos"'));
    const hideIdx = workEditor.lastIndexOf('.chapters-mobile-list {\n    display: none;');
    const mobMediaIdx = workEditor.indexOf('@media (max-width: 768px)');
    expect(hideIdx).toBeGreaterThan(-1);
    expect(hideIdx).toBeLessThan(mobMediaIdx);
    expect(healthPage).toContain('.header-main > div:not(.header-icon-wrap)');
    expect(staffPage).toContain('failedAvatars');
    expect(importerPage).toContain('<ScrollableTabsRow');
    expect(lojaPage).toContain('<ScrollableTabsRow');
    expect(ticketsPage).toContain('<ScrollableTabsRow');
    expect(adminLayout).toContain('.hscroll-viewport');
    expect(adminLayout).toContain('edgeComfortZone');
  });
});
