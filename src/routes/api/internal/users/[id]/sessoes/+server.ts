import { json } from '@sveltejs/kit';
import { withYugabyteTransaction } from '$lib/server/yugabyte';
import { evaluateSuspensionPermission } from '$lib/server/admin-rbac';
import { createNotification } from '$lib/server/notifications';
import { invalidateUserSession } from '$lib/server/session-cache';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// M26 B26-013: end every active session of a member. Same hierarchy as suspension (Líder untouchable,
// Moderador not over Moderador, never yourself — use "Minha conta"). Revocation + audit in one transaction.
export const POST = async ({ locals, params, platform }: any) => {
  if (!locals.user) return json({ error: 'Faça login.' }, { status: 401 });
  if (!UUID_RE.test(params.id || '')) return json({ error: 'ID de membro inválido.' }, { status: 400 });
  try {
    const out = await withYugabyteTransaction(platform?.env, async (client) => {
      const target = await client.query(
        `SELECT ar.role FROM public.members m LEFT JOIN public.access_roles ar ON ar.user_id = m.id WHERE m.id = $1::uuid FOR UPDATE OF m`,
        [params.id]
      );
      if (!target.rows[0]) return { status: 404, body: { error: 'Membro não encontrado.' } };
      const check = evaluateSuspensionPermission({ actorRole: locals.role, actorId: locals.user.id, targetId: params.id, currentTargetRole: target.rows[0].role });
      if (!check.allowed) {
        const error = check.status === 400 ? 'Para encerrar as suas sessões use Minha conta.' : check.message.replace(/suspender( ou reativar)?/, 'encerrar sessões de');
        return { status: check.status, body: { error } };
      }
      const res = await client.query(
        `UPDATE public.member_sessions SET revoked_at = now() WHERE user_id = $1::uuid AND revoked_at IS NULL AND expires_at > now()`,
        [params.id]
      );
      await client.query(
        `INSERT INTO public.audit_log (actor_id, action, target_id, metadata) VALUES ($1::uuid, 'member_sessions_revoked', $2::uuid, $3::jsonb)`,
        [locals.user.id, params.id, JSON.stringify({ revoked: res.rowCount ?? 0, actor_role: locals.role })]
      );
      return { status: 200, body: { ok: true, revoked: res.rowCount ?? 0 } };
    });
    if (out.status === 200) {
      invalidateUserSession(params.id);
      const revokedCount = Number((out.body as any)?.revoked ?? 0);
      await createNotification({
        recipientUserId: params.id,
        actorUserId: locals.user.id,
        type: 'SECURITY_SESSIONS_REVOKED',
        title: 'Sessões da sua conta foram encerradas pela administração',
        body: `Todas as sessões ativas (${revokedCount}) da sua conta no Project Nox foram encerradas por um administrador de segurança.\n\nCaso não esperasse esta ação, faça login novamente e revise sua senha e 2FA.`,
        deepLink: '/me?tab=settings',
        context: 'Segurança da Conta',
        meta: {
          Origem: 'Administração do Site',
          'Sessões encerradas': String(revokedCount)
        },
        priority: 'URGENT',
        platform
      }).catch(() => {});
    }
    return json(out.body, { status: out.status });
  } catch (e: any) {
    console.error('[MEMBER_SESSIONS_REVOKE_FAIL]', e?.message || e);
    return json({ error: 'Não foi possível encerrar as sessões agora. Nada foi alterado.' }, { status: 503 });
  }
};
