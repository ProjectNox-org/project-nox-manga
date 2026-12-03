import { redirect } from '@sveltejs/kit';
import { adminLayoutCache, adminLayoutFlights, withSingleFlightCache } from '$lib/server/admin-cache';
import { executeYugabyteSql } from '$lib/server/yugabyte';
import { isSiteAdminRole, isSiteStaffRole } from '$lib/role-labels';

const ADMIN_LAYOUT_COUNTS_TTL_MS = 30_000;

export const load = async ({ locals, platform }: any) => {
  if (!locals.user || !['ADMIN', 'MODERATOR', 'STAFF_SITE', 'EDITOR', 'GERENTE'].includes(locals.role || '')) {
    throw redirect(303, '/entrar?redirect=/admin');
  }

  const isAdmin = isSiteAdminRole(locals.role); // Líder or Moderador: global administration
  const isModerator = locals.role === 'MODERATOR';
  const canModerate = isAdmin || isModerator;
  const isSiteManager = isSiteAdminRole(locals.role) || locals.role === 'GERENTE';
  const cacheKey = locals.role === 'ADMIN' ? 'admin' : (isModerator ? 'moderator' : (isSiteManager ? 'manager' : 'editorial'));

  // Hides editorial shortcuts only; the server guards (editor(), /api/action) are what enforce it.
  const canEdit = isSiteStaffRole(locals.role);
  const counts = await withSingleFlightCache(adminLayoutCache, adminLayoutFlights, cacheKey, ADMIN_LAYOUT_COUNTS_TTL_MS, async () => {
    const [reportsRes, scansRes, modRes, workReqsRes] = await Promise.all([
      executeYugabyteSql(
        `SELECT count(*)::int AS cnt
         FROM public.reports
         WHERE status IN ('NOVO', 'EM_ANALISE')
           AND (target_type IS NULL OR target_type NOT IN ('COMMENT', 'USER'));`,
        [],
        platform?.env
      ).catch(() => ({ rows: [{ cnt: 0 }] })),

      isAdmin
        ? executeYugabyteSql(
            `SELECT count(*)::int AS cnt
             FROM public.scan_partner_requests
             WHERE status = 'PENDING';`,
            [],
            platform?.env
          ).catch(() => ({ rows: [{ cnt: 0 }] }))
        : Promise.resolve({ rows: [{ cnt: 0 }] }),

      canModerate
        ? executeYugabyteSql(
            `SELECT count(*)::int AS cnt
             FROM public.reports
             WHERE status IN ('NOVO', 'EM_ANALISE')
               AND target_type IN ('COMMENT', 'USER');`,
            [],
            platform?.env
          ).catch(() => ({ rows: [{ cnt: 0 }] }))
        : Promise.resolve({ rows: [{ cnt: 0 }] }),

      isSiteManager
        ? executeYugabyteSql(
            `SELECT count(*)::int AS cnt
             FROM public.scan_project_requests
             WHERE status = 'PENDING';`,
            [],
            platform?.env
          ).catch(() => ({ rows: [{ cnt: 0 }] }))
        : Promise.resolve({ rows: [{ cnt: 0 }] })
    ]);

    const pendingReportsCount = Number(reportsRes?.rows[0]?.cnt) || 0;
    const pendingScansCount = Number(scansRes?.rows[0]?.cnt) || 0;
    const pendingModerationCount = Number(modRes?.rows[0]?.cnt) || 0;
    const pendingWorkRequestsCount = Number(workReqsRes?.rows[0]?.cnt) || 0;
    const totalTicketsCount =
      pendingReportsCount +
      (isAdmin ? pendingScansCount : 0) +
      (canModerate ? pendingModerationCount : 0) +
      (isSiteManager ? pendingWorkRequestsCount : 0);

    return {
      isAdmin,
      isModerator,
      canModerate,
      isSiteManager,
      pendingReportsCount,
      pendingScansCount,
      pendingModerationCount,
      pendingWorkRequestsCount,
      totalTicketsCount
    };
  });
  return { ...counts, canEdit };
};
