import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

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
});
