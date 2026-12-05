import { json } from '@sveltejs/kit';
import { isSiteAdminRole, isSiteStaffRole } from '$lib/role-labels';
import { canModerateCommunity } from '$lib/server/admin-rbac';
import { UUID_RE, loadReportDetail, listAssignableStaff } from '$lib/server/report-tickets';

// M20: one content report with conversation, attachments and audit history (staff only).
export const GET = async ({ locals, params, platform }: any) => {
  if (!locals.user || !isSiteStaffRole(locals.role)) {
    return json({ error: 'Seu cargo não tem acesso aos tickets.' }, { status: 403 });
  }
  if (!UUID_RE.test(params.id)) return json({ error: 'ID de ticket inválido.' }, { status: 400 });
  try {
    const detail = await loadReportDetail(platform?.env, params.id, canModerateCommunity(locals.role));
    if (!detail) return json({ error: 'Ticket não encontrado (pode ter sido removido).' }, { status: 404 });
    const staff = isSiteAdminRole(locals.role) ? await listAssignableStaff(platform?.env).catch(() => []) : [];
    return json({ ...detail, staff, me: locals.user.id }, { headers: { 'cache-control': 'no-store' } });
  } catch (e: any) {
    console.error('[REPORT_DETAIL_FAIL]', e?.message || e);
    return json({ error: 'Não foi possível carregar o ticket agora. Tente de novo.' }, { status: 503 });
  }
};
