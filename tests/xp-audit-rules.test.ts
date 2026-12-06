import { describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

describe('XP Rules & Shop/Ranking/Audit Contracts', () => {
  it('enforces comment >= 15 chars, work rating 10/day cap, and ranking season_xp separation', () => {
    const actionTs = read('src/routes/api/action/+server.ts');
    expect(actionTs).toContain('cBody.length >= 15');
    expect(actionTs).toContain("min_length_15");
    expect(actionTs).toContain("Capítulo publicado não encontrado.");

    const ratingTs = read('src/routes/api/works/[id]/rating/+server.ts');
    expect(ratingTs).toContain(`award_xp($1::uuid, 'RATE_WORK', 50, $2::uuid, NULL, NULL, 0, 10)`);

    const rankingTs = read('src/routes/ranking/+page.server.ts');
    expect(rankingTs).toContain('COALESCE(season_xp, 0) AS season_xp');
    expect(rankingTs).not.toContain('GREATEST(COALESCE(season_xp, 0), COALESCE(xp, 0))');
    expect(rankingTs).not.toContain('xp AS season_xp');
  });

  it('returns both xp and total_xp from public.award_xp and syncs season_xp safely in migration SQL', async () => {
    const db = new PGlite();
    await db.exec(`
      CREATE TABLE public.members (
        id uuid PRIMARY KEY,
        username text,
        xp integer NOT NULL DEFAULT 0,
        season_xp integer NOT NULL DEFAULT 0,
        lifetime_xp integer NOT NULL DEFAULT 0,
        admin_hide_scan_badges boolean NOT NULL DEFAULT false,
        privacy_show_scans boolean NOT NULL DEFAULT true,
        privacy_scan_mode text NOT NULL DEFAULT 'PRIMARY',
        equipped_site_title_id text,
        equipped_scan_title_id text
      );
      CREATE TABLE public.access_roles (user_id uuid PRIMARY KEY, role text NOT NULL, suspended boolean NOT NULL DEFAULT false);
      CREATE TABLE public.scan_members (scan_id uuid, user_id uuid, role text, is_public boolean, hidden_by_admin boolean, created_at timestamptz, PRIMARY KEY (scan_id, user_id));
      CREATE TABLE public.scans (id uuid PRIMARY KEY, status text);
      CREATE TABLE public.audit_log (id bigserial PRIMARY KEY, actor_id uuid, action text, target_id uuid, created_at timestamptz DEFAULT now(), metadata jsonb);
      CREATE TABLE public.season_resets (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), season_id text NOT NULL, executed_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE public.xp_awards (
        id uuid PRIMARY KEY,
        user_id uuid NOT NULL,
        chapter_id uuid,
        work_id uuid,
        ref_id uuid,
        amount integer NOT NULL,
        source text NOT NULL,
        meta jsonb,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX ux_xp_work_once ON public.xp_awards (user_id, source, work_id)
        WHERE source IN ('RATE_WORK', 'FAVORITE') AND work_id IS NOT NULL;
      CREATE OR REPLACE FUNCTION public.evaluate_achievements(p_user uuid, p_reason text DEFAULT 'ALL', p_changed_keys text[] DEFAULT NULL)
      RETURNS jsonb LANGUAGE plpgsql AS $$ BEGIN RETURN '[]'::jsonb; END $$;
    `);

    await db.exec(read('supabase/migrations/20261202020000_cosmetics_titles_hierarchy_xp_audit.sql'));

    const uid = '11111111-1111-4000-8000-111111111111';
    const wid = '22222222-2222-4000-8000-222222222222';
    await db.exec(`INSERT INTO public.members (id, username) VALUES ('${uid}', 'xp_tester');`);

    const awardRes = await db.query<{ res: any }>(
      `SELECT public.award_xp($1::uuid, 'RATE_WORK', 50, $2::uuid, NULL, NULL, 0, 10) AS res;`,
      [uid, wid]
    );
    expect(awardRes.rows[0].res).toMatchObject({
      awarded: true,
      amount: 50,
      xp: 50,
      total_xp: 50,
      source: 'RATE_WORK'
    });

    // Duplicate work rating returns awarded=false
    const dupRes = await db.query<{ res: any }>(
      `SELECT public.award_xp($1::uuid, 'RATE_WORK', 50, $2::uuid, NULL, NULL, 0, 10) AS res;`,
      [uid, wid]
    );
    expect(dupRes.rows[0].res).toMatchObject({ awarded: false, reason: 'duplicate' });
  });

  it('never inflates season_xp after a season reset and preserves shop-spent balances', async () => {
    const db = new PGlite();
    await db.exec(`
      CREATE TABLE public.members (
        id uuid PRIMARY KEY,
        username text,
        xp integer NOT NULL DEFAULT 0,
        season_xp integer NOT NULL DEFAULT 0,
        lifetime_xp integer NOT NULL DEFAULT 0,
        admin_hide_scan_badges boolean NOT NULL DEFAULT false,
        privacy_show_scans boolean NOT NULL DEFAULT true,
        privacy_scan_mode text NOT NULL DEFAULT 'PRIMARY',
        equipped_site_title_id text,
        equipped_scan_title_id text
      );
      CREATE TABLE public.access_roles (user_id uuid PRIMARY KEY, role text NOT NULL, suspended boolean NOT NULL DEFAULT false);
      CREATE TABLE public.scan_members (scan_id uuid, user_id uuid, role text, is_public boolean, hidden_by_admin boolean, created_at timestamptz, PRIMARY KEY (scan_id, user_id));
      CREATE TABLE public.scans (id uuid PRIMARY KEY, status text);
      CREATE TABLE public.audit_log (id bigserial PRIMARY KEY, actor_id uuid, action text, target_id uuid, created_at timestamptz DEFAULT now(), metadata jsonb);
      CREATE TABLE public.season_resets (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), season_id text NOT NULL, executed_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE public.xp_awards (id uuid PRIMARY KEY, user_id uuid NOT NULL, chapter_id uuid, work_id uuid, ref_id uuid, amount integer NOT NULL, source text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
      CREATE OR REPLACE FUNCTION public.evaluate_achievements(p_user uuid, p_reason text DEFAULT 'ALL', p_changed_keys text[] DEFAULT NULL)
      RETURNS jsonb LANGUAGE plpgsql AS $$ BEGIN RETURN '[]'::jsonb; END $$;

      INSERT INTO public.season_resets (season_id) VALUES ('season_1');
      INSERT INTO public.members (id, username, xp, season_xp, lifetime_xp) VALUES
        ('10000000-0000-4000-8000-000000000001', 'post_reset_edge', 5000, 200, 5200),
        ('10000000-0000-4000-8000-000000000002', 'shop_spender', 300, 1500, 1500);
    `);

    await db.exec(read('supabase/migrations/20261202020000_cosmetics_titles_hierarchy_xp_audit.sql'));

    const rows = await db.query<{ username: string; xp: number; season_xp: number; lifetime_xp: number }>(
      `SELECT username, xp, season_xp, lifetime_xp FROM public.members ORDER BY username;`
    );
    expect(rows.rows).toEqual([
      { username: 'post_reset_edge', xp: 5000, season_xp: 200, lifetime_xp: 5200 },
      { username: 'shop_spender', xp: 300, season_xp: 1500, lifetime_xp: 1500 }
    ]);
  });
});
