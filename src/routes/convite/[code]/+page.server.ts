import { fail, redirect } from '@sveltejs/kit';
import type { PageServerLoad, Actions } from './$types';
import { executeYugabyteSql, withYugabyteTransaction } from '$lib/server/yugabyte';

export const load: PageServerLoad = async ({ params, locals, platform }) => {
  const code = params.code?.trim();
  if (!code) {
    return { status: 'INVALID', invite: null, user: null };
  }

  const inviteRes = await executeYugabyteSql(
    `SELECT
      si.id,
      si.code,
      si.role,
      si.position_id,
      COALESCE(si.position_ids, '{}'::uuid[]) AS position_ids,
      si.expires_at,
      si.used_at,
      si.revoked,
      si.created_at,
      s.id AS scan_id,
      s.name AS scan_name,
      s.slug AS scan_slug,
      s.description AS scan_description,
      s.logo_id,
      s.banner_id,
      s.is_official
    FROM scan_invites si
    JOIN scans s ON s.id = si.scan_id
    WHERE si.code = $1
    LIMIT 1;`,
    [code],
    platform?.env
  );

  const inviteRow = inviteRes.rows[0];
  if (!inviteRow) {
    return { status: 'NOT_FOUND', invite: null, user: null };
  }

  const posIds: string[] = Array.from(
    new Set(
      [
        ...(Array.isArray(inviteRow.position_ids) ? inviteRow.position_ids : []),
        ...(inviteRow.position_id ? [inviteRow.position_id] : [])
      ].filter(Boolean)
    )
  );

  let positionNames: Array<{ id: string; name: string }> = [];
  if (posIds.length > 0) {
    const posRes = await executeYugabyteSql<{ id: string; name: string }>(
      `SELECT id, name FROM public.scan_positions WHERE scan_id = $1 AND id = ANY($2::uuid[]) ORDER BY display_order ASC`,
      [inviteRow.scan_id, posIds],
      platform?.env
    ).catch(() => ({ rows: [] }));
    positionNames = posRes.rows;
  }

  const isRevoked = Boolean(inviteRow.revoked);
  const isUsed = Boolean(inviteRow.used_at);
  const isExpired = new Date(inviteRow.expires_at).getTime() <= Date.now();

  let alreadyMember = false;
  if (locals.user) {
    const memberRes = await executeYugabyteSql(
      `SELECT role FROM scan_members
       WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false
       LIMIT 1;`,
      [inviteRow.scan_id, locals.user.id],
      platform?.env
    );
    if (memberRes.rows.length > 0) {
      alreadyMember = true;
    }
  }

  let status: 'VALID' | 'REVOKED' | 'ALREADY_USED' | 'EXPIRED' | 'ALREADY_MEMBER' = 'VALID';
  if (isRevoked) status = 'REVOKED';
  else if (isUsed) status = 'ALREADY_USED';
  else if (isExpired) status = 'EXPIRED';
  else if (alreadyMember) status = 'ALREADY_MEMBER';

  return {
    status,
    code,
    invite: {
      id: inviteRow.id,
      code: inviteRow.code,
      role: inviteRow.role,
      positionIds: posIds,
      positions: positionNames,
      expiresAt: inviteRow.expires_at,
      scan: {
        id: inviteRow.scan_id,
        name: inviteRow.scan_name,
        slug: inviteRow.scan_slug,
        description: inviteRow.scan_description,
        logo_id: inviteRow.logo_id,
        banner_id: inviteRow.banner_id,
        is_official: inviteRow.is_official
      }
    },
    user: locals.user ? { id: locals.user.id } : null
  };
};

export const actions: Actions = {
  claim: async ({ params, locals, platform }) => {
    if (!locals.user) {
      throw redirect(303, `/entrar?redirect=/convite/${params.code}`);
    }

    const code = params.code?.trim();
    if (!code) return fail(400, { message: 'Código de convite inválido.' });

    try {
      const claimOutcome = await withYugabyteTransaction(platform?.env, async (client) => {
        const inviteRes = await client.query(
          `SELECT si.*, s.status AS scan_status, s.slug AS scan_slug
           FROM public.scan_invites si
           JOIN public.scans s ON s.id = si.scan_id
           WHERE si.code = $1
           FOR UPDATE OF si`,
          [code]
        );
        const invite = inviteRes.rows[0];
        if (!invite) {
          return { ok: false as const, status: 404, message: 'Convite inválido ou não encontrado.' };
        }
        if (invite.revoked) {
          return { ok: false as const, status: 400, message: 'Este convite foi revogado pela scan.' };
        }
        if (invite.used_at || invite.status === 'USED') {
          return { ok: false as const, status: 409, message: 'Este convite já foi utilizado.' };
        }
        if (new Date(invite.expires_at).getTime() <= Date.now()) {
          return { ok: false as const, status: 410, message: 'Este convite expirou.' };
        }
        if (invite.scan_status !== 'ACTIVE') {
          return { ok: false as const, status: 400, message: 'A scan associada não está ativa.' };
        }
        if (invite.role === 'OWNER') {
          return { ok: false as const, status: 403, message: 'Convite não autorizado para papel de proprietário.' };
        }

        const existingMember = await client.query(
          `SELECT role FROM public.scan_members WHERE scan_id = $1 AND user_id = $2 LIMIT 1`,
          [invite.scan_id, locals.user!.id]
        );
        if (existingMember.rows.length > 0) {
          return { ok: false as const, status: 409, message: 'Você já é membro desta scan.' };
        }

        // Atomic conditional update guarantees single-use even under parallel requests
        const claimedRes = await client.query(
          `UPDATE public.scan_invites
           SET used_at = now(), used_by = $2, status = 'USED'
           WHERE id = $1 AND used_at IS NULL AND revoked = false AND expires_at > now()
           RETURNING *`,
          [invite.id, locals.user!.id]
        );
        const claimed = claimedRes.rows[0];
        if (!claimed) {
          return { ok: false as const, status: 409, message: 'Este convite já foi utilizado.' };
        }

        const grantedRole = claimed.role === 'ADMIN' ? 'ADMIN' : 'MEMBER';
        await client.query(
          `INSERT INTO public.scan_members (scan_id, user_id, role, hidden_by_admin, is_public)
           VALUES ($1, $2, $3, false, true)
           ON CONFLICT (scan_id, user_id) DO NOTHING`,
          [claimed.scan_id, locals.user!.id, grantedRole]
        );

        const posIds: string[] = Array.from(
          new Set(
            [
              ...(Array.isArray(claimed.position_ids) ? claimed.position_ids : []),
              ...(claimed.position_id ? [claimed.position_id] : [])
            ].filter((id: unknown): id is string => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id))
          )
        );

        for (let i = 0; i < posIds.length; i++) {
          await client.query(
            `INSERT INTO public.scan_member_positions (scan_id, user_id, position_id, is_primary, hidden_by_admin, is_public)
             VALUES ($1, $2, $3, $4, false, true)
             ON CONFLICT (scan_id, user_id, position_id) DO NOTHING`,
            [claimed.scan_id, locals.user!.id, posIds[i], i === 0]
          );
        }

        await client.query(
          `INSERT INTO public.scan_activity (scan_id, user_id, action, details)
           VALUES ($1, $2, 'INVITE_ACCEPTED', $3::jsonb)`,
          [
            claimed.scan_id,
            locals.user!.id,
            JSON.stringify({ invite_id: claimed.id, role: grantedRole, position_ids: posIds })
          ]
        );

        return { ok: true as const, scanId: claimed.scan_id, scanSlug: invite.scan_slug };
      });

      if (!claimOutcome.ok) {
        return fail(claimOutcome.status, { message: claimOutcome.message });
      }

      throw redirect(
        303,
        claimOutcome.scanSlug ? `/scan/${claimOutcome.scanSlug}` : `/scan?id=${claimOutcome.scanId}`
      );
    } catch (err: any) {
      if (err?.status === 303 || err?.location) throw err;
      return fail(400, { message: err?.message || 'Erro ao resgatar convite.' });
    }
  }
};
