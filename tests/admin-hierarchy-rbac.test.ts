import { describe, expect, it, vi, beforeEach } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';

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

import {
  evaluateRoleChangePermission,
  evaluateSuspensionPermission,
  setMemberSiteRoleAndAudit,
  setMemberSuspensionAndAudit,
  loadRecentRoleAuditLogs
} from '$lib/server/admin-rbac';

describe('Admin Hierarchy (Líder > Moderador > Staff do Site) & Audit Log', () => {
  beforeEach(async () => {
    const db = new PGlite();
    await db.exec(`
      CREATE TABLE public.members (
        id uuid PRIMARY KEY,
        username text NOT NULL,
        display_name text NOT NULL,
        xp integer NOT NULL DEFAULT 0,
        season_xp integer NOT NULL DEFAULT 0,
        lifetime_xp integer NOT NULL DEFAULT 0,
        admin_hide_scan_badges boolean NOT NULL DEFAULT false,
        privacy_show_scans boolean NOT NULL DEFAULT true,
        privacy_scan_mode text NOT NULL DEFAULT 'PRIMARY',
        equipped_title_id text DEFAULT 'iniciado-nox',
        equipped_site_title_id text,
        equipped_scan_title_id text,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE public.access_roles (
        user_id uuid PRIMARY KEY,
        role text NOT NULL DEFAULT 'USER',
        suspended boolean NOT NULL DEFAULT false
      );
      CREATE TABLE public.scan_members (
        scan_id uuid NOT NULL,
        user_id uuid NOT NULL,
        role text NOT NULL,
        is_public boolean NOT NULL DEFAULT true,
        hidden_by_admin boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (scan_id, user_id)
      );
      CREATE TABLE public.scans (
        id uuid PRIMARY KEY,
        name text NOT NULL,
        slug text NOT NULL,
        status text NOT NULL DEFAULT 'ACTIVE'
      );
      CREATE TABLE public.audit_log (
        id bigserial PRIMARY KEY,
        actor_id uuid,
        action text NOT NULL,
        target_id uuid,
        created_at timestamptz NOT NULL DEFAULT now(),
        metadata jsonb
      );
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
      CREATE OR REPLACE FUNCTION public.evaluate_achievements(p_user uuid, p_reason text DEFAULT 'ALL', p_changed_keys text[] DEFAULT NULL)
      RETURNS jsonb LANGUAGE plpgsql AS $$ BEGIN RETURN '[]'::jsonb; END $$;
    `);

    const migSql = readFileSync(
      new URL('../supabase/migrations/20261202020000_cosmetics_titles_hierarchy_xp_audit.sql', import.meta.url),
      'utf8'
    );
    await db.exec(migSql);
    pgliteHolder.db = db;
  });

  it('enforces pure hierarchy matrix cleanly', () => {
    expect(
      evaluateRoleChangePermission({
        actorRole: 'MODERATOR',
        actorId: 'm1',
        targetId: 'u1',
        currentTargetRole: 'USER',
        requestedRole: 'STAFF_SITE'
      })
    ).toEqual({ allowed: true, normalizedNextRole: 'STAFF_SITE' });

    expect(
      evaluateRoleChangePermission({
        actorRole: 'MODERATOR',
        actorId: 'm1',
        targetId: 'u1',
        currentTargetRole: 'STAFF_SITE',
        requestedRole: 'USER'
      })
    ).toEqual({ allowed: true, normalizedNextRole: 'USER' });

    // Moderator CANNOT grant MODERATOR or ADMIN
    expect(
      evaluateRoleChangePermission({
        actorRole: 'MODERATOR',
        actorId: 'm1',
        targetId: 'u1',
        currentTargetRole: 'USER',
        requestedRole: 'MODERATOR'
      }).allowed
    ).toBe(false);

    expect(
      evaluateRoleChangePermission({
        actorRole: 'MODERATOR',
        actorId: 'm1',
        targetId: 'u1',
        currentTargetRole: 'USER',
        requestedRole: 'ADMIN'
      }).allowed
    ).toBe(false);

    // Moderator CANNOT demote/remove another MODERATOR or ADMIN
    expect(
      evaluateRoleChangePermission({
        actorRole: 'MODERATOR',
        actorId: 'm1',
        targetId: 'm2',
        currentTargetRole: 'MODERATOR',
        requestedRole: 'USER'
      }).allowed
    ).toBe(false);

    expect(
      evaluateRoleChangePermission({
        actorRole: 'MODERATOR',
        actorId: 'm1',
        targetId: 'a1',
        currentTargetRole: 'ADMIN',
        requestedRole: 'STAFF_SITE'
      }).allowed
    ).toBe(false);

    // Staff cannot assign roles or suspend moderators/leaders
    expect(
      evaluateRoleChangePermission({
        actorRole: 'STAFF_SITE',
        actorId: 's1',
        targetId: 'u1',
        currentTargetRole: 'USER',
        requestedRole: 'STAFF_SITE'
      }).allowed
    ).toBe(false);

    // Exclusividade do Líder: even an ADMIN CANNOT assign ADMIN to another user or alter an existing ADMIN
    const adminGrantAdmin = evaluateRoleChangePermission({
      actorRole: 'ADMIN',
      actorId: 'a1',
      targetId: 'u1',
      currentTargetRole: 'USER',
      requestedRole: 'ADMIN'
    });
    expect(adminGrantAdmin.allowed).toBe(false);
    if (!adminGrantAdmin.allowed) expect(adminGrantAdmin.status).toBe(403);

    const adminDemoteAdmin = evaluateRoleChangePermission({
      actorRole: 'ADMIN',
      actorId: 'a1',
      targetId: 'a2',
      currentTargetRole: 'ADMIN',
      requestedRole: 'MODERATOR'
    });
    expect(adminDemoteAdmin.allowed).toBe(false);
    if (!adminDemoteAdmin.allowed) expect(adminDemoteAdmin.status).toBe(403);

    expect(
      evaluateSuspensionPermission({
        actorRole: 'MODERATOR',
        actorId: 'm1',
        targetId: 'a1',
        currentTargetRole: 'ADMIN'
      }).allowed
    ).toBe(false);
  });

  it('persists roles with ON CONFLICT (user_id), updates site titles, logs audit_log, and fails closed in PG', async () => {
    const db = pgliteHolder.db!;
    const leaderId = '00000000-0000-4000-8000-000000000001';
    const modId = '00000000-0000-4000-8000-000000000002';
    const userId = '00000000-0000-4000-8000-000000000003';

    await db.exec(`
      INSERT INTO public.members (id, username, display_name) VALUES
        ('${leaderId}', 'lider', 'Líder'),
        ('${modId}', 'moderador', 'Moderador'),
        ('${userId}', 'leitor', 'Leitor');
      INSERT INTO public.access_roles (user_id, role, suspended) VALUES
        ('${leaderId}', 'ADMIN', false);
    `);

    // 1. Leader promotes user to MODERATOR
    const r1 = await setMemberSiteRoleAndAudit({
      actorId: leaderId,
      actorRole: 'ADMIN',
      targetUserId: modId,
      requestedRole: 'MODERATOR'
    });
    expect(r1).toEqual({ ok: true, role: 'MODERATOR' });

    const modSiteTitle = await db.query<{ equipped_site_title_id: string }>(`SELECT equipped_site_title_id FROM public.members WHERE id = $1`, [modId]);
    expect(modSiteTitle.rows[0].equipped_site_title_id).toBe('site_moderator');

    // 2. Moderator promotes reader to STAFF_SITE
    const r2 = await setMemberSiteRoleAndAudit({
      actorId: modId,
      actorRole: 'MODERATOR',
      targetUserId: userId,
      requestedRole: 'STAFF_SITE'
    });
    expect(r2).toEqual({ ok: true, role: 'STAFF_SITE' });

    const staffRoleRow = await db.query<{ role: string }>(`SELECT role FROM public.access_roles WHERE user_id = $1`, [userId]);
    expect(staffRoleRow.rows[0].role).toBe('STAFF_SITE');

    // 3. Moderator blocked from promoting someone to MODERATOR or ADMIN
    const rBlocked = await setMemberSiteRoleAndAudit({
      actorId: modId,
      actorRole: 'MODERATOR',
      targetUserId: userId,
      requestedRole: 'MODERATOR'
    });
    expect(rBlocked.ok).toBe(false);
    if (!rBlocked.ok) expect(rBlocked.status).toBe(403);

    // 4. Moderator revokes STAFF_SITE back to USER -> clears site title & logs audit_log
    const rRevoke = await setMemberSiteRoleAndAudit({
      actorId: modId,
      actorRole: 'MODERATOR',
      targetUserId: userId,
      requestedRole: 'USER'
    });
    expect(rRevoke).toEqual({ ok: true, role: 'USER' });

    const clearedTitle = await db.query<{ equipped_site_title_id: string | null }>(`SELECT equipped_site_title_id FROM public.members WHERE id = $1`, [userId]);
    expect(clearedTitle.rows[0].equipped_site_title_id).toBeNull();

    // 5. Suspensions by Moderator are forbidden against Leader
    const rSuspLeader = await setMemberSuspensionAndAudit({
      actorId: modId,
      actorRole: 'MODERATOR',
      targetUserId: leaderId,
      suspended: true
    });
    expect(rSuspLeader.ok).toBe(false);
    if (!rSuspLeader.ok) expect(rSuspLeader.status).toBe(403);

    // 5b. Leader exclusivity in DB transaction: even ADMIN cannot promote another user to ADMIN
    const rSecondLeader = await setMemberSiteRoleAndAudit({
      actorId: leaderId,
      actorRole: 'ADMIN',
      targetUserId: modId,
      requestedRole: 'ADMIN'
    });
    expect(rSecondLeader.ok).toBe(false);
    if (!rSecondLeader.ok) expect(rSecondLeader.status).toBe(403);
    const adminCount = await db.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM public.access_roles WHERE role = 'ADMIN'`);
    expect(adminCount.rows[0].cnt).toBe(1);

    // 6. Audit logs persisted
    const logs = await loadRecentRoleAuditLogs(10);
    expect(logs.length).toBeGreaterThanOrEqual(3);
  });
});
