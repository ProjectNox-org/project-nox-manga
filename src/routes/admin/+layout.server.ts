import { redirect } from '@sveltejs/kit';
import { adminLayoutCache, adminLayoutFlights, withSingleFlightCache } from '$lib/server/admin-cache';
import { executePostgresSql } from '$lib/server/postgres';
import { isSiteAdminRole, isSiteStaffRole } from '$lib/role-labels';

const ADMIN_LAYOUT_COUNTS_TTL_MS = 0;

export const load = async ({ locals, platform, depends }: any) => {
  depends?.('admin:layout');
  if (!locals.user || !['ADMIN', 'MODERATOR', 'STAFF_SITE', 'GERENTE'].includes(locals.role || '')) {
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
    const res = await executePostgresSql(
      `SELECT
         COUNT(*) FILTER (WHERE status IN ('NOVO', 'EM_ANALISE') AND (target_type IS NULL OR target_type NOT IN ('COMMENT', 'USER')))::int AS pending_reports,
         COUNT(*) FILTER (WHERE status IN ('NOVO', 'EM_ANALISE') AND target_type IN ('COMMENT', 'USER'))::int AS pending_moderation,
         CASE WHEN $1::boolean THEN COALESCE((SELECT count(*)::int FROM public.scan_partner_requests WHERE status = 'PENDING'), 0) ELSE 0 END AS pending_scans,
         CASE WHEN $2::boolean THEN COALESCE((SELECT count(*)::int FROM public.scan_project_requests WHERE status = 'PENDING'), 0) ELSE 0 END AS pending_work_requests
       FROM public.reports;`,
      [isAdmin, isSiteManager],
      platform?.env
    ).catch(() => ({ rows: [{ pending_reports: 0, pending_moderation: 0, pending_scans: 0, pending_work_requests: 0 }] }));

    const row = res?.rows?.[0] || {};
    const pendingReportsCount = Number(row.pending_reports) || 0;
    const pendingScansCount = isAdmin ? (Number(row.pending_scans) || 0) : 0;
    const pendingModerationCount = canModerate ? (Number(row.pending_moderation) || 0) : 0;
    const pendingWorkRequestsCount = isSiteManager ? (Number(row.pending_work_requests) || 0) : 0;
    const totalTicketsCount =
      pendingReportsCount +
      pendingScansCount +
      pendingModerationCount +
      pendingWorkRequestsCount;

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
