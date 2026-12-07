import { error } from '@sveltejs/kit';
import * as notificationsModule from './notifications';
import { executePostgresSql } from './postgres';

export async function inviteEditor(locals: App.Locals, email: string, platformEnv?: any) {
  if (locals.role !== 'ADMIN') error(403, 'Somente administradores');
  const targetEmail = String(email || '').trim().toLowerCase();
  if (!targetEmail) error(400, 'Informe um e-mail válido.');

  await executePostgresSql(
    `INSERT INTO public.editor_invites (created_by, email, created_at)
     VALUES ($1, $2, now())
     ON CONFLICT DO NOTHING;`,
    [locals.user?.id || null, targetEmail],
    platformEnv
  );

  // If the invited user already has a platform account, notify immediately via Sender
  try {
    const existing = await executePostgresSql<{ id: string }>(
      `SELECT id FROM auth.users WHERE LOWER(email) = LOWER($1) LIMIT 1;`,
      [targetEmail],
      platformEnv
    );
    const targetUserId = existing.rows?.[0]?.id;
    const createNotif = (notificationsModule as any).createNotification;
    if (targetUserId && typeof createNotif === 'function') {
      await createNotif({
        recipientUserId: targetUserId,
        actorUserId: locals.user?.id || null,
        type: 'STAFF_ROLE_UPDATED',
        title: 'Convite para integrar a Staff do Project Nox (Editor)',
        body: 'Você foi convidado pela administração para assumir o cargo de Editor no Project Nox. Ao fazer login, sua promoção será aplicada automaticamente.',
        deepLink: '/entrar',
        context: 'Convite de Editor',
        meta: {
          'Cargo convidado': 'Editor'
        },
        priority: 'HIGH',
        dedupeKey: `staff_invite:${targetUserId}:${new Date().toISOString().slice(0, 10)}`,
        platform: platformEnv ? { env: platformEnv } : undefined
      });
    }
  } catch {
    // Non-fatal if invite target lookup is unavailable in isolated fixtures
  }
}

export async function claimInvite(locals: App.Locals, platformEnv?: any) {
  if (!locals.user?.id || !locals.user?.email) return;

  try {
    const inviteRes = await executePostgresSql(
      `SELECT email FROM public.editor_invites WHERE LOWER(email) = LOWER($1) LIMIT 1;`,
      [locals.user.email],
      platformEnv
    );
    if (inviteRes.rows && inviteRes.rows.length > 0) {
      const updated = await executePostgresSql<{ user_id: string }>(
        `UPDATE public.access_roles SET role = 'STAFF_SITE' WHERE user_id = $1 AND role = 'USER' RETURNING user_id;`,
        [locals.user.id],
        platformEnv
      );
      await executePostgresSql(
        `DELETE FROM public.editor_invites WHERE LOWER(email) = LOWER($1);`,
        [locals.user.email],
        platformEnv
      );
      const createNotif = (notificationsModule as any).createNotification;
      if ((updated.rowCount ?? updated.rows?.length ?? 0) > 0 && typeof createNotif === 'function') {
        await createNotif({
          recipientUserId: locals.user.id,
          actorUserId: null,
          type: 'STAFF_ROLE_UPDATED',
          title: 'Promoção confirmada: Staff do Site no Project Nox',
          body: 'Seu convite para a equipe do site foi ativado com sucesso. Você já pode acessar as ferramentas editoriais.',
          deepLink: '/admin',
          context: 'Staff do Site',
          meta: {
            'Cargo anterior': 'Leitor',
            'Novo cargo': 'Staff do Site'
          },
          priority: 'HIGH',
          platform: platformEnv ? { env: platformEnv } : undefined
        }).catch(() => {});
      }
    }
  } catch (err: any) {
    console.error('[CLAIM_INVITE_ERROR]', err?.message || err);
  }
}
