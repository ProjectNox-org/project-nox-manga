import { error, fail, redirect } from '@sveltejs/kit';
import { adminStaffCache, adminStaffFlights, withSingleFlightCache } from '$lib/server/admin-cache';
import {
  canManageTeamRoles,
  loadRecentRoleAuditLogs,
  setMemberSiteRoleAndAudit
} from '$lib/server/admin-rbac';
import { executePostgresSql } from '$lib/server/postgres';
import type { PageServerLoad, Actions } from './$types';

interface StaffMemberRow {
  userId: string;
  role: 'ADMIN' | 'MODERATOR' | 'STAFF_SITE';
  suspended: boolean;
  updatedAt: string | null;
  username: string;
  displayName: string;
  avatarId: string | null;
  xp: number;
  createdAt: string | null;
}

export const load: PageServerLoad = async ({ locals, platform, depends }: any) => {
  depends?.('admin:staff');
  if (!locals.user) throw redirect(303, '/entrar?redirect=/admin/staff');
  // team list (ids, roles, XP) is member management: Líder/Moderador only, same as the sidebar link
  if (!canManageTeamRoles(locals.role)) throw error(403, 'Acesso restrito a Líder e Moderador.');

  const isAdmin = locals.role === 'ADMIN';
  const isModerator = locals.role === 'MODERATOR';
  const canManageTeam = canManageTeamRoles(locals.role);

  const [staffList, auditLogs]: [StaffMemberRow[], any[]] = await Promise.all([
    withSingleFlightCache(adminStaffCache, adminStaffFlights, 'staff_list', 0, async (): Promise<StaffMemberRow[]> => {
      try {
        const res = await executePostgresSql(
          `SELECT ar.user_id, ar.role, ar.suspended,
                  m.username, m.display_name, m.avatar_id, m.xp, m.created_at
           FROM public.access_roles ar
           LEFT JOIN public.members m ON m.id = ar.user_id
           WHERE ar.role IN ('ADMIN', 'MODERATOR', 'STAFF_SITE')
           ORDER BY CASE ar.role
             WHEN 'ADMIN' THEN 1
             WHEN 'MODERATOR' THEN 2
             ELSE 3
           END, m.created_at ASC;`,
          [],
          platform?.env
        );

        return (res.rows || []).map((sr: any) => ({
          userId: sr.user_id,
          role: sr.role as 'ADMIN' | 'MODERATOR' | 'STAFF_SITE',
          suspended: Boolean(sr.suspended),
          updatedAt: sr.created_at || null,
          username: sr.username || 'desconhecido',
          displayName: sr.display_name || sr.username || 'Membro',
          avatarId: sr.avatar_id || null,
          xp: sr.xp || 0,
          createdAt: sr.created_at || null
        }));
      } catch (err: any) {
        console.error('Falha inesperada ao carregar equipe:', err);
        return [];
      }
    }),
    canManageTeam ? loadRecentRoleAuditLogs(15, platform?.env) : Promise.resolve([])
  ]);

  const counts = {
    total: staffList.length,
    admins: staffList.filter((s) => s.role === 'ADMIN').length,
    moderators: staffList.filter((s) => s.role === 'MODERATOR').length,
    editors: staffList.filter((s) => s.role === 'STAFF_SITE').length,
    suspended: staffList.filter((s) => s.suspended).length
  };

  return {
    staff: staffList,
    counts,
    isAdmin,
    isModerator,
    canManageTeam,
    auditLogs,
    currentUserId: locals.user.id
  };
};

export const actions: Actions = {
  updateRole: async ({ request, locals, platform }: any) => {
    if (!locals.user || !canManageTeamRoles(locals.role)) {
      return fail(403, { error: 'Apenas Líderes e Moderadores podem gerenciar cargos da equipe.' });
    }

    const formData = await request.formData();
    const userId = String(formData.get('userId') || '').trim();
    const role = String(formData.get('role') || '').trim();

    if (!userId || !['ADMIN', 'MODERATOR', 'STAFF_SITE', 'USER'].includes(role)) {
      return fail(400, { error: 'Parâmetros inválidos para alteração de cargo.' });
    }

    const res = await setMemberSiteRoleAndAudit({
      actorId: locals.user.id,
      actorRole: locals.role,
      targetUserId: userId,
      requestedRole: role,
      platformEnv: platform?.env
    });

    if (!res.ok) {
      return fail(res.status, { error: res.error });
    }

    return {
      success: true,
      action: res.role === 'USER' ? 'removed' : 'updated',
      userId,
      role: res.role
    };
  },

  promoteUser: async ({ request, locals, platform }: any) => {
    if (!locals.user || !canManageTeamRoles(locals.role)) {
      return fail(403, { error: 'Apenas Líderes e Moderadores podem promover membros para a equipe.' });
    }

    const formData = await request.formData();
    const userId = String(formData.get('userId') || '').trim();
    const role = String(formData.get('role') || '').trim();

    if (!userId || !['ADMIN', 'MODERATOR', 'STAFF_SITE'].includes(role)) {
      return fail(400, { error: 'Selecione um usuário e um cargo válido.' });
    }

    const res = await setMemberSiteRoleAndAudit({
      actorId: locals.user.id,
      actorRole: locals.role,
      targetUserId: userId,
      requestedRole: role,
      platformEnv: platform?.env
    });

    if (!res.ok) {
      return fail(res.status, { error: res.error });
    }

    return { success: true, action: 'promoted', userId, role: res.role };
  }
};
