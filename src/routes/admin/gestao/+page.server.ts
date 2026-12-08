import { error } from '@sveltejs/kit';
import { executePostgresSql } from '$lib/server/postgres';
import { adminAuxPanelCache, adminAuxPanelFlights, withSingleFlightCache } from '$lib/server/admin-cache';
import { listMembers, MEMBERS_PAGE_SIZE } from '$lib/server/members-admin';
import { isSiteAdminRole } from '$lib/role-labels';

export const load = async ({ platform, url, locals, depends }: any) => {
  depends?.('admin:gestao');
  // hooks already gate /admin/gestao; repeated here so the load never runs for other roles (M26 B26-010).
  if (!locals.user || !isSiteAdminRole(locals.role)) throw error(403, 'Acesso restrito a Líder e Moderador.');
  const isLeader = locals.role === 'ADMIN';
  const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
  const page = Math.max(1, Math.min(10_000, parseInt(url.searchParams.get('p') || '1', 10) || 1));
  const tab = (url.searchParams.get('tab') || '').trim().toLowerCase();
  const skipAux = tab === 'membros' || tab === 'suspensoes';
  return withSingleFlightCache(
    adminAuxPanelCache,
    adminAuxPanelFlights,
    `admin:gestao:${isLeader ? 'L' : 'M'}:${page}:${skipAux ? 'm' : 'all'}:${q}`,
    0,
    async () => {
      const [membersRes, commentsRes, invitesRes] = await Promise.all([
        listMembers(q, page, platform?.env),
        skipAux
          ? Promise.resolve({ rows: [] })
          : executePostgresSql(`
              SELECT c.id, c.body, c.removed, c.created_at,
                     json_build_object('display_name', m.display_name) AS members,
                     json_build_object('title', w.title) AS works
              FROM comments c
              LEFT JOIN members m ON m.id = c.user_id
              LEFT JOIN works w ON w.id = c.work_id
              ORDER BY c.created_at DESC
              LIMIT 100;
            `, [], platform?.env),
        // Invitations (e-mails) are Líder-only (OBS-007): never sent to a Moderador's browser.
        isLeader && !skipAux
          ? executePostgresSql(`
              SELECT email, created_at
              FROM editor_invites
              ORDER BY created_at DESC
              LIMIT 200;
            `, [], platform?.env).catch(() => ({ rows: [] }))
          : Promise.resolve({ rows: [] })
      ]);

      return {
        ...membersRes,
        q,
        page,
        pageSize: MEMBERS_PAGE_SIZE,
        comments: commentsRes.rows || [],
        invites: invitesRes.rows || []
      };
    }
  );
};
