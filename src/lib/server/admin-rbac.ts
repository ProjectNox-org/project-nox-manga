import { executePostgresSql, withPostgresTransaction } from '$lib/server/postgres';
import { invalidateUserSession } from '$lib/server/session-cache';
import { invalidateAdminStaffCache } from '$lib/server/admin-cache';
import * as notificationsModule from '$lib/server/notifications';
import {
  getDefaultSiteTitleForRole,
  getSiteRoleLabel,
  normalizeSiteRole,
  type CanonicalSiteRole
} from '$lib/role-labels';

export const ALLOWED_ADMIN_AREA_ROLES = ['ADMIN', 'MODERATOR', 'STAFF_SITE', 'EDITOR', 'GERENTE'] as const;

export function isStaffOrAdminRole(rawRole?: string | null): boolean {
  return normalizeSiteRole(rawRole) !== 'USER';
}

export function isLeaderRole(rawRole?: string | null): boolean {
  return normalizeSiteRole(rawRole) === 'ADMIN';
}

export function canModerateCommunity(rawRole?: string | null): boolean {
  const r = normalizeSiteRole(rawRole);
  return r === 'ADMIN' || r === 'MODERATOR';
}

export function canManageTeamRoles(rawRole?: string | null): boolean {
  const r = normalizeSiteRole(rawRole);
  return r === 'ADMIN' || r === 'MODERATOR';
}

export function evaluateRoleChangePermission(params: {
  actorRole?: string | null;
  actorId: string;
  targetId: string;
  currentTargetRole?: string | null;
  requestedRole: string;
}): { allowed: true; normalizedNextRole: CanonicalSiteRole } | { allowed: false; status: 400 | 403; message: string } {
  const actorCanonical = normalizeSiteRole(params.actorRole);
  const currentCanonical = normalizeSiteRole(params.currentTargetRole);
  const requestedUpper = String(params.requestedRole || '').trim().toUpperCase();

  if (!['ADMIN', 'MODERATOR', 'STAFF_SITE', 'EDITOR', 'USER'].includes(requestedUpper)) {
    return { allowed: false, status: 400, message: 'Cargo solicitado inválido.' };
  }

  const nextCanonical = normalizeSiteRole(requestedUpper);

  if (actorCanonical !== 'ADMIN' && actorCanonical !== 'MODERATOR') {
    return {
      allowed: false,
      status: 403,
      message: 'Apenas Líderes e Moderadores podem alterar cargos da equipe.'
    };
  }

  if (params.actorId === params.targetId) {
    return {
      allowed: false,
      status: 403,
      message: 'Você não pode alterar seu próprio cargo operacional por segurança.'
    };
  }

  // Exclusividade do Líder: ADMIN nunca pode ser atribuído a terceiros nem alterado via gestão de equipe.
  if (nextCanonical === 'ADMIN') {
    return {
      allowed: false,
      status: 403,
      message: 'O cargo de Líder é exclusivo e não pode ser atribuído a outros membros.'
    };
  }

  if (currentCanonical === 'ADMIN') {
    return {
      allowed: false,
      status: 403,
      message: 'O cargo de Líder exclusivo não pode ser alterado ou removido por esta rota.'
    };
  }

  if (actorCanonical === 'MODERATOR') {
    // Moderators can ONLY grant STAFF_SITE or revoke STAFF_SITE back to USER.
    if (currentCanonical === 'ADMIN' || currentCanonical === 'MODERATOR') {
      return {
        allowed: false,
        status: 403,
        message: 'Moderadores não podem alterar ou remover Líderes ou outros Moderadores.'
      };
    }
    if (nextCanonical !== 'STAFF_SITE' && nextCanonical !== 'USER') {
      return {
        allowed: false,
        status: 403,
        message: 'Moderadores podem atribuir ou remover apenas o cargo Staff do Site.'
      };
    }
  }

  return { allowed: true, normalizedNextRole: nextCanonical };
}

export function evaluateSuspensionPermission(params: {
  actorRole?: string | null;
  actorId: string;
  targetId: string;
  currentTargetRole?: string | null;
}): { allowed: true } | { allowed: false; status: 400 | 403; message: string } {
  const actorCanonical = normalizeSiteRole(params.actorRole);
  const targetCanonical = normalizeSiteRole(params.currentTargetRole);

  if (actorCanonical !== 'ADMIN' && actorCanonical !== 'MODERATOR') {
    return {
      allowed: false,
      status: 403,
      message: 'Apenas Líderes e Moderadores podem suspender ou reativar contas.'
    };
  }

  if (params.actorId === params.targetId) {
    return {
      allowed: false,
      status: 400,
      message: 'Você não pode suspender a própria conta.'
    };
  }

  if (targetCanonical === 'ADMIN') {
    return {
      allowed: false,
      status: 403,
      message: 'Não é permitido suspender uma conta com cargo de Líder.'
    };
  }

  if (actorCanonical === 'MODERATOR' && targetCanonical === 'MODERATOR') {
    return {
      allowed: false,
      status: 403,
      message: 'Moderadores não podem suspender outros Moderadores.'
    };
  }

  return { allowed: true };
}

export async function setMemberSiteRoleAndAudit(params: {
  actorId: string;
  actorRole?: string | null;
  targetUserId: string;
  requestedRole: string;
  reason?: string | null;
  platformEnv?: any;
}): Promise<{ ok: true; role: CanonicalSiteRole } | { ok: false; status: number; error: string }> {
  const { actorId, actorRole, targetUserId, requestedRole, reason, platformEnv } = params;

  try {
    const result = await withPostgresTransaction(platformEnv, async (client) => {
      const targetCheck = await client.query(
        `SELECT m.id, ar.role AS current_role, COALESCE(ar.suspended, false) AS suspended
         FROM public.members m
         LEFT JOIN public.access_roles ar ON ar.user_id = m.id
         WHERE m.id = $1::uuid
         LIMIT 1
         FOR UPDATE OF m;`, // serializes concurrent role changes: the role checked is the role changed
        [targetUserId]
      );

      const targetRow = targetCheck.rows?.[0];
      if (!targetRow) {
        return { ok: false, status: 404, error: 'Usuário não encontrado.' };
      }

      const currentRole = String(targetRow.current_role || 'USER');
      const verdict = evaluateRoleChangePermission({
        actorRole,
        actorId,
        targetId: targetUserId,
        currentTargetRole: currentRole,
        requestedRole
      });

      if (!verdict.allowed) {
        return { ok: false, status: verdict.status, error: verdict.message };
      }

      const nextRole = verdict.normalizedNextRole;

      // Guard against leaving zero active ADMINs
      if (normalizeSiteRole(currentRole) === 'ADMIN' && nextRole !== 'ADMIN') {
        const adminsRes = await client.query(
          `SELECT count(*)::int AS cnt FROM public.access_roles WHERE role = 'ADMIN' AND suspended = false;`
        );
        if (Number(adminsRes.rows?.[0]?.cnt || 0) <= 1) {
          return {
            ok: false as const,
            status: 400,
            error: 'Não é possível remover o único Líder ativo do site.'
          };
        }
      }

      if (nextRole === 'USER') {
        await client.query(
          `INSERT INTO public.access_roles (user_id, role, suspended)
           VALUES ($1::uuid, 'USER', false)
           ON CONFLICT (user_id) DO UPDATE SET role = 'USER';`,
          [targetUserId]
        );
        await client.query(`UPDATE public.members SET equipped_site_title_id = NULL WHERE id = $1::uuid;`, [
          targetUserId
        ]);
      } else {
        await client.query(
          `INSERT INTO public.access_roles (user_id, role, suspended)
           VALUES ($1::uuid, $2::text, false)
           ON CONFLICT (user_id) DO UPDATE SET role = EXCLUDED.role, suspended = false;`,
          [targetUserId, nextRole]
        );
        const siteTitle = getDefaultSiteTitleForRole(nextRole, false);
        await client.query(`UPDATE public.members SET equipped_site_title_id = $2::text WHERE id = $1::uuid;`, [
          targetUserId,
          siteTitle ? siteTitle.id : null
        ]);
      }

      await client.query(
        `INSERT INTO public.audit_log (actor_id, action, target_id, metadata)
         VALUES ($1::uuid, $2::text, $3::uuid, $4::jsonb);`,
        [
          actorId,
          nextRole === 'USER' ? 'staff_role_revoked' : 'staff_role_assigned',
          targetUserId,
          JSON.stringify({
            old_role: currentRole,
            new_role: nextRole,
            actor_role: normalizeSiteRole(actorRole),
            reason: reason ? String(reason).slice(0, 300) : null
          })
        ]
      );

      return { ok: true as const, role: nextRole, previousRole: normalizeSiteRole(currentRole) };
    });

    if (result.ok && result.role) {
      invalidateUserSession(targetUserId);
      invalidateAdminStaffCache();
      const createNotif = (notificationsModule as any).createNotification;
      if (typeof createNotif === 'function' && result.previousRole !== result.role) {
        const oldLabel = getSiteRoleLabel(result.previousRole);
        const newLabel = getSiteRoleLabel(result.role);
        const isRemoval = result.role === 'USER';
        const reasonText = reason ? String(reason).trim().slice(0, 300) : '';
        await createNotif({
          recipientUserId: targetUserId,
          actorUserId: actorId,
          type: 'STAFF_ROLE_UPDATED',
          title: isRemoval ? `Cargo da Staff removido (${oldLabel})` : `Novo cargo na Staff: ${newLabel}`,
          body: isRemoval
            ? `Seu cargo administrativo (${oldLabel}) no Project Nox foi removido.${reasonText ? `\n\nMotivo: ${reasonText}` : ''}`
            : `Você recebeu uma atualização oficial de cargo na Staff do Project Nox: agora você atua como ${newLabel} (anterior: ${oldLabel}).${reasonText ? `\n\nObservações: ${reasonText}` : ''}`,
          deepLink: isRemoval ? '/me' : '/admin',
          context: isRemoval ? 'Cargo Removido' : newLabel,
          meta: {
            'Cargo anterior': oldLabel,
            'Novo cargo': newLabel,
            ...(reasonText ? { Motivo: reasonText } : {})
          },
          priority: 'URGENT',
          platform: platformEnv ? { env: platformEnv } : undefined
        }).catch(() => {});
      }
      return { ok: true as const, role: result.role };
    }
    return {
      ok: false as const,
      status: result.status ?? 400,
      error: result.error ?? 'Falha ao atualizar cargo.'
    };
  } catch (err: any) {
    return {
      ok: false,
      status: 500,
      error: err?.message || 'Falha ao atualizar cargo no banco de dados.'
    };
  }
}

export async function setMemberSuspensionAndAudit(params: {
  actorId: string;
  actorRole?: string | null;
  targetUserId: string;
  suspended: boolean;
  reason?: string | null;
  platformEnv?: any;
}): Promise<{ ok: true; suspended: boolean } | { ok: false; status: number; error: string }> {
  try {
    const result = await withPostgresTransaction(params.platformEnv, (client) => applyMemberSuspension(client, params));
    if (result.ok) {
      invalidateMemberSuspension(params.targetUserId);
      const createNotif = (notificationsModule as any).createNotification;
      if (typeof createNotif === 'function') {
        const reasonText = params.reason ? String(params.reason).trim().slice(0, 300) : '';
        await createNotif({
          recipientUserId: params.targetUserId,
          actorUserId: params.actorId,
          type: 'ACCOUNT_STATUS_CHANGED',
          title: params.suspended ? 'Sua conta foi suspensa pela administração' : 'Sua conta foi reativada',
          body: params.suspended
            ? `A administração do Project Nox suspendeu temporariamente o acesso da sua conta.${reasonText ? `\n\nMotivo informado: ${reasonText}` : ''}`
            : `Sua conta no Project Nox foi reativada pela moderação e o acesso regular foi restabelecido.${reasonText ? `\n\nObservações: ${reasonText}` : ''}`,
          deepLink: '/me',
          context: params.suspended ? 'Conta Suspensa' : 'Conta Reativada',
          meta: {
            Situação: params.suspended ? 'Suspensa' : 'Ativa',
            ...(reasonText ? { Motivo: reasonText } : {})
          },
          priority: 'URGENT',
          platform: params.platformEnv ? { env: params.platformEnv } : undefined
        }).catch(() => {});
      }
    }
    return result;
  } catch (err: any) {
    return {
      ok: false,
      status: 500,
      error: err?.message || 'Falha ao atualizar situação da conta.'
    };
  }
}

export function invalidateMemberSuspension(targetUserId: string) {
  invalidateUserSession(targetUserId);
  invalidateAdminStaffCache();
}

/** Suspension inside a caller's transaction (moderation closes the report in the same commit). Caller invalidates caches after COMMIT. */
export async function applyMemberSuspension(
  client: { query: (sql: string, params?: any[]) => Promise<{ rows: any[] }> },
  params: { actorId: string; actorRole?: string | null; targetUserId: string; suspended: boolean; reason?: string | null }
): Promise<{ ok: true; suspended: boolean } | { ok: false; status: number; error: string }> {
  const { actorId, actorRole, targetUserId, suspended, reason } = params;
  const targetCheck = await client.query(
    `SELECT m.id, ar.role AS current_role
     FROM public.members m
     LEFT JOIN public.access_roles ar ON ar.user_id = m.id
     WHERE m.id = $1::uuid
     LIMIT 1
     FOR UPDATE OF m;`, // same lock as role changes, so suspension and role edits serialize
    [targetUserId]
  );

  const targetRow = targetCheck.rows?.[0];
  if (!targetRow) {
    return { ok: false, status: 404, error: 'Usuário não encontrado.' };
  }

  const currentRole = String(targetRow.current_role || 'USER');
  const verdict = evaluateSuspensionPermission({
    actorRole,
    actorId,
    targetId: targetUserId,
    currentTargetRole: currentRole
  });

  if (!verdict.allowed) {
    return { ok: false, status: verdict.status, error: verdict.message };
  }

  await client.query(
    `INSERT INTO public.access_roles (user_id, role, suspended)
     VALUES ($1::uuid, $2::text, $3::boolean)
     ON CONFLICT (user_id) DO UPDATE SET suspended = EXCLUDED.suspended;`,
    [targetUserId, currentRole, suspended]
  );

  if (suspended) {
    await client.query(`UPDATE public.members SET equipped_site_title_id = NULL WHERE id = $1::uuid;`, [
      targetUserId
    ]);
  }

  await client.query(
    `INSERT INTO public.audit_log (actor_id, action, target_id, metadata)
     VALUES ($1::uuid, $2::text, $3::uuid, $4::jsonb);`,
    [
      actorId,
      suspended ? 'member_suspended' : 'member_reactivated',
      targetUserId,
      JSON.stringify({
        target_role: currentRole,
        suspended,
        actor_role: normalizeSiteRole(actorRole),
        reason: reason ? String(reason).slice(0, 300) : null
      })
    ]
  );

  return { ok: true, suspended };
}

export async function loadRecentRoleAuditLogs(limit = 20, platformEnv?: any, memberId?: string) {
  try {
    const res = await executePostgresSql(
      `SELECT al.id, al.action, al.created_at, al.metadata,
              actor.username AS actor_username, actor.display_name AS actor_display_name,
              target.username AS target_username, target.display_name AS target_display_name
       FROM public.audit_log al
       LEFT JOIN public.members actor ON actor.id = al.actor_id
       LEFT JOIN public.members target ON target.id = al.target_id
       WHERE al.action IN ('staff_role_assigned', 'staff_role_revoked', 'member_suspended', 'member_reactivated', 'role', 'suspend', 'member_sessions_revoked')
         AND ($2::uuid IS NULL OR al.target_id = $2::uuid OR al.actor_id = $2::uuid)
       ORDER BY al.created_at DESC
       LIMIT $1;`,
      [limit, memberId ?? null],
      platformEnv
    );

    return res?.rows || [];
  } catch {
    return [];
  }
}
