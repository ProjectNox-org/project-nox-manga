import { describe, expect, it, vi, beforeEach } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

const pgliteHolder = vi.hoisted(() => ({ db: null as PGlite | null }));

vi.mock('$lib/server/yugabyte', () => ({
  executeYugabyteSql: async (sql: string, params: any[] = []) => {
    return pgliteHolder.db!.query(sql, params);
  },
  withYugabyteTransaction: async (_env: any, fn: (client: any) => Promise<any>) => {
    const db = pgliteHolder.db!;
    await db.exec('BEGIN;');
    try {
      const res = await fn({ query: (s: string, p?: any[]) => db.query(s, p) });
      await db.exec('COMMIT;');
      return res;
    } catch (e) {
      await db.exec('ROLLBACK;');
      throw e;
    }
  }
}));

vi.mock('$lib/server/session-cache', () => ({
  invalidateUserSession: vi.fn().mockResolvedValue(undefined)
}));

import { loadUnifiedCosmeticsAndTitles } from '$lib/server/cosmetics-inventory';
import { POST as equipPost } from '../src/routes/api/shop/equip/+server';
import { GET as pendingGet, POST as pendingPost } from '../src/routes/api/achievements/pending/+server';
import { load as lojaLoad } from '../src/routes/loja/+page.server';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = '22222222-2222-4222-8222-222222222222';
const SCAN_ID = '33333333-3333-4333-8333-333333333333';

async function setupDb() {
  const db = new PGlite();
  await db.exec(`
    CREATE TABLE public.members (
      id uuid PRIMARY KEY,
      username text NOT NULL,
      display_name text NOT NULL,
      avatar_id text,
      avatar_crop jsonb,
      banner_id text,
      xp integer NOT NULL DEFAULT 0,
      season_xp integer NOT NULL DEFAULT 0,
      lifetime_xp integer NOT NULL DEFAULT 0,
      avatar_frame_id text,
      name_color text,
      equipped_banner_id text,
      equipped_comment_banner_id text,
      equipped_title_id text DEFAULT 'iniciado-nox',
      equipped_site_title_id text,
      equipped_scan_title_id text,
      admin_hide_scan_badges boolean NOT NULL DEFAULT false,
      privacy_show_scans boolean NOT NULL DEFAULT true,
      privacy_scan_mode text NOT NULL DEFAULT 'PRIMARY',
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE public.access_roles (
      user_id uuid PRIMARY KEY REFERENCES public.members(id) ON DELETE CASCADE,
      role text NOT NULL,
      suspended boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE public.scans (
      id uuid PRIMARY KEY,
      name text NOT NULL,
      slug text NOT NULL,
      logo_id text,
      display_preposition text NOT NULL DEFAULT 'da',
      status text NOT NULL DEFAULT 'ACTIVE',
      is_public boolean NOT NULL DEFAULT true
    );
    CREATE TABLE public.scan_members (
      scan_id uuid NOT NULL REFERENCES public.scans(id) ON DELETE CASCADE,
      user_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
      role text NOT NULL DEFAULT 'MEMBER',
      availability_status text NOT NULL DEFAULT 'ACTIVE',
      is_public boolean NOT NULL DEFAULT true,
      hidden_by_admin boolean NOT NULL DEFAULT false,
      primary_position_id uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (scan_id, user_id)
    );
    CREATE TABLE public.scan_positions (
      id uuid PRIMARY KEY,
      name text NOT NULL
    );
    CREATE TABLE public.shop_items (
      id text PRIMARY KEY,
      name text NOT NULL,
      description text,
      kind text NOT NULL,
      rarity text DEFAULT 'COMUM',
      price_xp integer NOT NULL DEFAULT 0,
      min_level integer NOT NULL DEFAULT 1,
      is_active boolean NOT NULL DEFAULT true,
      is_animated boolean NOT NULL DEFAULT false,
      order_index integer NOT NULL DEFAULT 0,
      asset_url text,
      style_data jsonb DEFAULT '{}'::jsonb
    );
    CREATE TABLE public.member_inventory (
      user_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
      item_id text NOT NULL,
      origin text DEFAULT 'SHOP',
      acquired_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, item_id)
    );
    CREATE TABLE public.hall_of_fame_winners (
      user_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
      season_id text NOT NULL,
      rank integer NOT NULL,
      title_id text,
      PRIMARY KEY (user_id, season_id)
    );
    CREATE TABLE public.achievements (
      id text PRIMARY KEY,
      title text NOT NULL,
      description text,
      rarity text DEFAULT 'COMUM',
      icon text,
      xp integer NOT NULL DEFAULT 0,
      reward_title_id text,
      retired_at timestamptz
    );
    CREATE TABLE public.user_achievements (
      user_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
      achievement_id text NOT NULL,
      unlocked_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, achievement_id)
    );
    CREATE TABLE public.achievement_unlock_events (
      id serial PRIMARY KEY,
      user_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
      achievement_id text NOT NULL REFERENCES public.achievements(id) ON DELETE CASCADE,
      xp integer NOT NULL DEFAULT 0,
      seen_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now()
    );

    INSERT INTO public.members (id, username, display_name, xp, season_xp, lifetime_xp)
    VALUES
      ('${USER_ID}', 'awerkori', 'Awerkori', 25000, 25000, 25000),
      ('${OTHER_ID}', 'leitor_comum', 'Leitor Comum', 1200, 1200, 1200);

    INSERT INTO public.access_roles (user_id, role) VALUES ('${USER_ID}', 'ADMIN');
    INSERT INTO public.scans (id, name, slug, display_preposition, is_public)
    VALUES ('${SCAN_ID}', 'Project Nox', 'project-nox', 'da', true);
    INSERT INTO public.scan_members (scan_id, user_id, role, availability_status)
    VALUES ('${SCAN_ID}', '${USER_ID}', 'OWNER', 'ACTIVE');

    INSERT INTO public.achievements (id, title, description, rarity, icon, xp)
    VALUES ('ach_first_comment', 'Primeira Voz', 'Publicou seu primeiro comentário.', 'INCOMUM', 'message', 100);
    INSERT INTO public.achievement_unlock_events (user_id, achievement_id, xp)
    VALUES ('${USER_ID}', 'ach_first_comment', 100);
  `);
  pgliteHolder.db = db;
  return db;
}

function makeRequest(body: Record<string, unknown>) {
  return new Request('http://127.0.0.1/api/shop/equip', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
}

describe('Unified Cosmetics, 3-Slot Titles & Fail-Closed Provenance Integration', () => {
  beforeEach(async () => {
    await setupDb();
  }, 20000);

  it('loads Loja/Ranking + Site (Líder) + Scan (Dono · Project Nox) from real DB provenance and equips all 3 slots simultaneously', async () => {
    const db = pgliteHolder.db!;
    const initial = await loadUnifiedCosmeticsAndTitles(
      {
        id: USER_ID,
        username: 'awerkori',
        display_name: 'Awerkori',
        xp: 25000,
        season_xp: 25000,
        equipped_title_id: 'iniciado-nox',
        equipped_site_title_id: null,
        equipped_scan_title_id: null
      },
      { isSelf: true }
    );

    expect(initial.staffRole).toBe('ADMIN');
    expect(initial.items.some((i) => i.id === 'site_leader' && i.title_category === 'SITE' && i.name === 'Líder')).toBe(true);
    expect(initial.items.some((i) => i.id === `scan:${SCAN_ID}` && i.title_category === 'SCAN' && i.name === '👑 Dono · Project Nox')).toBe(true);

    // Equip Site Title + Scan Title independently while keeping Loja/Ranking title
    const resSite = await equipPost({
      request: makeRequest({ kind: 'TITLE', slot: 'SITE_TITLE', itemId: 'site_leader' }),
      locals: { user: { id: USER_ID }, role: 'ADMIN' },
      platform: {}
    });
    expect(resSite.status).toBe(200);

    const resScan = await equipPost({
      request: makeRequest({ kind: 'TITLE', slot: 'SCAN_TITLE', itemId: `scan:${SCAN_ID}` }),
      locals: { user: { id: USER_ID }, role: 'ADMIN' },
      platform: {}
    });
    expect(resScan.status).toBe(200);

    const rowRes = await db.query<{
      equipped_title_id: string;
      equipped_site_title_id: string;
      equipped_scan_title_id: string;
    }>(`SELECT equipped_title_id, equipped_site_title_id, equipped_scan_title_id FROM public.members WHERE id = $1`, [USER_ID]);
    expect(rowRes.rows[0]).toEqual({
      equipped_title_id: 'iniciado-nox',
      equipped_site_title_id: 'site_leader',
      equipped_scan_title_id: `scan:${SCAN_ID}`
    });

    const loadedAll3 = await loadUnifiedCosmeticsAndTitles(
      {
        id: USER_ID,
        username: 'awerkori',
        display_name: 'Awerkori',
        xp: 25000,
        season_xp: 25000,
        ...rowRes.rows[0]
      },
      { isSelf: true }
    );
    expect(loadedAll3.activeTitles.map((t) => `${t.category}:${t.name}`)).toEqual([
      'LOJA_RANKING:Iniciado da Nox',
      'SITE:Líder',
      'SCAN:👑 Dono · Project Nox'
    ]);

    // Hidden by moderation => fail-closed even before deletion
    await db.query(`UPDATE public.scan_members SET hidden_by_admin = true WHERE user_id = $1`, [USER_ID]);
    const afterHidden = await loadUnifiedCosmeticsAndTitles(
      {
        id: USER_ID,
        username: 'awerkori',
        display_name: 'Awerkori',
        xp: 25000,
        season_xp: 25000,
        ...rowRes.rows[0]
      },
      { isSelf: true }
    );
    expect(afterHidden.activeTitles.map((t) => t.category)).toEqual(['LOJA_RANKING', 'SITE']);
    expect(afterHidden.items.some((i) => i.id === `scan:${SCAN_ID}`)).toBe(false);
    await expect(
      equipPost({
        request: makeRequest({ kind: 'TITLE', slot: 'SCAN_TITLE', itemId: `scan:${SCAN_ID}` }),
        locals: { user: { id: USER_ID }, role: 'ADMIN' },
        platform: {}
      })
    ).rejects.toMatchObject({ status: 403 });

    // Revoke scan membership + access role => fail-closed immediately drops both titles
    await db.query(`DELETE FROM public.scan_members WHERE user_id = $1`, [USER_ID]);
    await db.query(`DELETE FROM public.access_roles WHERE user_id = $1`, [USER_ID]);

    const afterRevoke = await loadUnifiedCosmeticsAndTitles(
      {
        id: USER_ID,
        username: 'awerkori',
        display_name: 'Awerkori',
        xp: 25000,
        season_xp: 25000,
        ...rowRes.rows[0]
      },
      { isSelf: true }
    );
    expect(afterRevoke.staffRole).toBeNull();
    expect(afterRevoke.activeTitles.map((t) => t.category)).toEqual(['LOJA_RANKING']);
  });

  it('rejects unauthorized SITE_TITLE or SCAN_TITLE equipping (403 fail-closed)', async () => {
    await expect(
      equipPost({
        request: makeRequest({ kind: 'TITLE', slot: 'SITE_TITLE', itemId: 'site_leader' }),
        locals: { user: { id: OTHER_ID }, role: null },
        platform: {}
      })
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      equipPost({
        request: makeRequest({ kind: 'TITLE', slot: 'SCAN_TITLE', itemId: `scan:${SCAN_ID}` }),
        locals: { user: { id: OTHER_ID }, role: null },
        platform: {}
      })
    ).rejects.toMatchObject({ status: 403 });
  });

  it('returns achievement icon and acks pending unlock events cleanly', async () => {
    const res = await pendingGet({ locals: { user: { id: USER_ID } }, platform: {} });
    const data = await res.json();
    expect(data.events).toHaveLength(1);
    expect(data.events[0]).toMatchObject({
      achievement_id: 'ach_first_comment',
      title: 'Primeira Voz',
      icon: 'message',
      xp: 100
    });
    expect(data.summary).toEqual({ count: 1, xp: 100 });

    const ackRes = await pendingPost({
      request: new Request('http://127.0.0.1/api/achievements/pending', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ids: [data.events[0].id] })
      }),
      locals: { user: { id: USER_ID } },
      platform: {}
    });
    expect(ackRes.status).toBe(200);

    const afterAck = await (await pendingGet({ locals: { user: { id: USER_ID } }, platform: {} })).json();
    expect(afterAck.events).toHaveLength(0);
  });

  it('preserves equipped scan title and eligibility while hiding from public profile when privacy_show_scans=false or legacy NONE, and emits at most 1 scan title with multiple scans', async () => {
    const db = pgliteHolder.db!;
    const SCAN_2_ID = '44444444-4444-4444-8444-444444444444';
    await db.exec(`
      INSERT INTO public.scans (id, name, slug, display_preposition, is_public)
      VALUES ('${SCAN_2_ID}', 'Second Scan', 'second-scan', 'da', true);
      INSERT INTO public.scan_members (scan_id, user_id, role, availability_status)
      VALUES ('${SCAN_2_ID}', '${USER_ID}', 'ADMIN', 'ACTIVE');
      UPDATE public.members
      SET equipped_scan_title_id = 'scan:${SCAN_2_ID}',
          privacy_show_scans = false,
          privacy_scan_mode = 'ALL'
      WHERE id = '${USER_ID}';
    `);

    const baseMember = {
      id: USER_ID,
      username: 'awerkori',
      display_name: 'Awerkori',
      xp: 25000,
      season_xp: 25000,
      equipped_title_id: 'iniciado-nox',
      equipped_site_title_id: 'site_leader',
      equipped_scan_title_id: `scan:${SCAN_2_ID}`,
      privacy_show_scans: false,
      privacy_scan_mode: 'ALL'
    };

    // Public viewer: scan title hidden, Loja/Ranking + Site still visible
    const publicView = await loadUnifiedCosmeticsAndTitles(baseMember, {
      isSelf: false,
      respectScanPrivacy: true
    });
    expect(publicView.activeTitles.map((t) => t.category)).toEqual(['LOJA_RANKING', 'SITE']);

    // Self viewer: both scans eligible in inventory, and ONLY the 1 equipped scan title appears
    const selfView = await loadUnifiedCosmeticsAndTitles(baseMember, { isSelf: true });
    expect(selfView.scanMemberships).toHaveLength(2);
    expect(selfView.activeTitles.filter((t) => t.category === 'SCAN')).toHaveLength(1);
    expect(selfView.activeTitles.find((t) => t.category === 'SCAN')?.id).toBe(`scan:${SCAN_2_ID}`);

    // Legacy privacy_scan_mode='NONE' also stays hidden from public viewer
    const legacyNonePublic = await loadUnifiedCosmeticsAndTitles(
      { ...baseMember, privacy_show_scans: true, privacy_scan_mode: 'NONE' },
      { isSelf: false, respectScanPrivacy: true }
    );
    expect(legacyNonePublic.activeTitles.map((t) => t.category)).toEqual(['LOJA_RANKING', 'SITE']);
  });

  it('resolves all 3 equipped titles in /loja load without leaking raw slug titulo-nv1-centelha-veu', async () => {
    const db = pgliteHolder.db!;
    await db.exec(`
      UPDATE public.members
      SET equipped_title_id = 'titulo-nv1-centelha-veu',
          equipped_site_title_id = 'site_leader',
          equipped_scan_title_id = 'scan:${SCAN_ID}'
      WHERE id = '${USER_ID}';
    `);

    const lojaData = await lojaLoad({
      locals: { user: { id: USER_ID } },
      setHeaders: () => {},
      platform: {}
    });

    expect(lojaData.profile).not.toBeNull();
    expect(lojaData.profile.title_id).toBe('titulo-nv1-centelha-veu');
    expect(lojaData.profile.equipped_title_name).toBe('Primeiro Desperto');
    expect(lojaData.profile.equipped_title_name).not.toBe('titulo-nv1-centelha-veu');
    expect(lojaData.profile.active_titles.map((t: any) => `${t.category}:${t.name}`)).toEqual([
      'LOJA_RANKING:Primeiro Desperto',
      'SITE:Líder',
      'SCAN:👑 Dono · Project Nox'
    ]);

    // Hidden scan by admin must not appear in /loja preview either
    await db.query(`UPDATE public.scan_members SET hidden_by_admin = true WHERE user_id = $1`, [USER_ID]);
    const lojaAfterHidden = await lojaLoad({
      locals: { user: { id: USER_ID } },
      setHeaders: () => {},
      platform: {}
    });
    expect(lojaAfterHidden.profile.active_titles.map((t: any) => t.category)).toEqual([
      'LOJA_RANKING',
      'SITE'
    ]);
  });
});
