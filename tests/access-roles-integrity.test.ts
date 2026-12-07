import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateRoleChangePermission } from '../src/lib/server/admin-rbac';

describe('Structural integrity between public.members and public.access_roles', () => {
  it('enforces FK ON DELETE CASCADE and member insert trigger in migration 20261207150000', () => {
    const mig = readFileSync(
      resolve(process.cwd(), 'supabase/migrations/20261207150000_access_roles_integrity_and_trigger.sql'),
      'utf8'
    );
    expect(mig).toContain('FOREIGN KEY (user_id) REFERENCES public.members(id) ON DELETE CASCADE');
    expect(mig).toContain('access_roles_user_id_fkey');
    expect(mig).toContain('CREATE OR REPLACE FUNCTION public.ensure_member_access_role()');
    expect(mig).toContain('CREATE TRIGGER trg_members_ensure_access_role');
    expect(mig).toContain('REVOKE ALL ON FUNCTION public.ensure_member_access_role() FROM PUBLIC');
  });

  it('demotes staff roles to USER via upsert in admin-rbac.ts instead of deleting access_roles rows', () => {
    const rbacSrc = readFileSync(resolve(process.cwd(), 'src/lib/server/admin-rbac.ts'), 'utf8');
    expect(rbacSrc).not.toContain('DELETE FROM public.access_roles');
    expect(rbacSrc).toContain("VALUES ($1::uuid, 'USER', false)");
    expect(rbacSrc).toContain("ON CONFLICT (user_id) DO UPDATE SET role = 'USER'");
  });

  it('unifies global EDITOR into STAFF_SITE and rejects EDITOR assignment in admin-rbac', () => {
    const mig = readFileSync(
      resolve(process.cwd(), 'supabase/migrations/20261207180000_unify_editor_into_staff_site.sql'),
      'utf8'
    );
    expect(mig).toContain("UPDATE public.access_roles\nSET role = 'STAFF_SITE'\nWHERE role = 'EDITOR'");
    expect(mig).toContain("CHECK (role IN ('USER', 'STAFF_SITE', 'MODERATOR', 'ADMIN'))");

    const denied = evaluateRoleChangePermission({
      actorRole: 'ADMIN',
      actorId: 'admin-1',
      targetId: 'user-2',
      currentTargetRole: 'USER',
      requestedRole: 'EDITOR'
    });
    expect(denied.allowed).toBe(false);
    if (!denied.allowed) expect(denied.status).toBe(400);

    const granted = evaluateRoleChangePermission({
      actorRole: 'MODERATOR',
      actorId: 'mod-1',
      targetId: 'user-2',
      currentTargetRole: 'USER',
      requestedRole: 'STAFF_SITE'
    });
    expect(granted).toEqual({ allowed: true, normalizedNextRole: 'STAFF_SITE' });
  });
});
