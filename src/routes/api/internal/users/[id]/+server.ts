import { json } from '@sveltejs/kit';
import { isSiteAdminRole } from '$lib/role-labels';
import { executeYugabyteSql } from '$lib/server/yugabyte';
import { MEMBER_FIELDS_SQL } from '$lib/server/members-admin';
import { loadRecentRoleAuditLogs } from '$lib/server/admin-rbac';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// M26 member sheet (Líder/Moderador): public identity, role, active sessions (no IP, no token) and role history.
export const GET = async ({ locals, params, platform }: any) => {
  if (!locals.user || !isSiteAdminRole(locals.role)) return json({ error: 'Acesso restrito a Líder e Moderador.' }, { status: 403 });
  if (!UUID_RE.test(params.id || '')) return json({ error: 'ID de membro inválido.' }, { status: 400 });
  try {
    const [member, sessions, history] = await Promise.all([
      executeYugabyteSql(
        `SELECT ${MEMBER_FIELDS_SQL} FROM public.members m LEFT JOIN public.access_roles ar ON ar.user_id = m.id WHERE m.id = $1::uuid`,
        [params.id],
        platform?.env
      ),
      executeYugabyteSql(
        `SELECT created_at, last_seen_at, expires_at, left(COALESCE(user_agent, ''), 120) AS user_agent
           FROM public.member_sessions WHERE user_id = $1::uuid AND revoked_at IS NULL AND expires_at > now()
          ORDER BY last_seen_at DESC NULLS LAST LIMIT 20`,
        [params.id],
        platform?.env
      ),
      loadRecentRoleAuditLogs(50, platform?.env, params.id)
    ]);
    if (!member.rows?.[0]) return json({ error: 'Membro não encontrado.' }, { status: 404 });
    return json({ member: member.rows[0], sessions: sessions.rows || [], history }, { headers: { 'cache-control': 'no-store' } });
  } catch (e: any) {
    console.error('[MEMBER_DETAIL_FAIL]', e?.message || e);
    return json({ error: 'Não foi possível carregar o membro agora. Tente de novo.' }, { status: 503 });
  }
};
