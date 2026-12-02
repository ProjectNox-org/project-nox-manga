import { json, error } from '@sveltejs/kit';
import { executeYugabyteSql } from '$lib/server/yugabyte';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const POST = async ({ request, locals, platform }: any) => {
  if (!locals.user?.id) {
    error(401, 'Entre em uma conta confirmada para continuar.');
  }

  const currentUserId = String(locals.user.id);
  const body = await request.json().catch(() => ({}));
  const targetUserId = String(body.targetUserId || '').trim();
  const explicitAction =
    body.action === 'follow' || body.action === 'unfollow' ? body.action : null;

  if (!targetUserId || !UUID_RE.test(targetUserId)) {
    error(400, 'Usuário alvo inválido.');
  }

  if (targetUserId === currentUserId) {
    error(400, 'Você não pode seguir a si mesmo.');
  }

  try {
    const [targetRes, blockRes, existingRes] = await Promise.all([
      executeYugabyteSql<{ id: string }>(
        `SELECT id FROM public.members WHERE id = $1::uuid LIMIT 1;`,
        [targetUserId],
        platform?.env
      ),
      executeYugabyteSql<{ blocked: number }>(
        `SELECT 1 AS blocked FROM public.user_blocks
         WHERE (user_id = $1::uuid AND blocked_id = $2::uuid)
            OR (user_id = $2::uuid AND blocked_id = $1::uuid)
         LIMIT 1;`,
        [currentUserId, targetUserId],
        platform?.env
      ),
      executeYugabyteSql<{ present: number }>(
        `SELECT 1 AS present FROM public.user_follows
         WHERE follower_id = $1::uuid AND following_id = $2::uuid
         LIMIT 1;`,
        [currentUserId, targetUserId],
        platform?.env
      )
    ]);

    if (!targetRes.rows?.[0]?.id) {
      error(404, 'Usuário não encontrado.');
    }

    const isBlocked = Boolean(blockRes.rows && blockRes.rows.length > 0);
    const alreadyFollowing = Boolean(existingRes.rows && existingRes.rows.length > 0);
    const shouldFollow =
      explicitAction === 'follow'
        ? true
        : explicitAction === 'unfollow'
          ? false
          : !alreadyFollowing;

    if (shouldFollow && isBlocked) {
      error(403, 'Não é possível seguir este usuário devido a um bloqueio ativo.');
    }

    if (shouldFollow && !alreadyFollowing) {
      await executeYugabyteSql(
        `INSERT INTO public.user_follows (follower_id, following_id, created_at)
         VALUES ($1::uuid, $2::uuid, now())
         ON CONFLICT (follower_id, following_id) DO NOTHING;`,
        [currentUserId, targetUserId],
        platform?.env
      );
    } else if (!shouldFollow && alreadyFollowing) {
      await executeYugabyteSql(
        `DELETE FROM public.user_follows
         WHERE follower_id = $1::uuid AND following_id = $2::uuid;`,
        [currentUserId, targetUserId],
        platform?.env
      );
    }

    const countRes = await executeYugabyteSql<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM public.user_follows WHERE following_id = $1::uuid;`,
      [targetUserId],
      platform?.env
    );

    return json({
      following: shouldFollow,
      followersCount: Number(countRes.rows?.[0]?.cnt ?? 0)
    });
  } catch (err: any) {
    if (err?.status && err?.body) throw err;
    console.error('[FOLLOW_ERROR]', err);
    error(500, 'Erro ao atualizar seguidor.');
  }
};
