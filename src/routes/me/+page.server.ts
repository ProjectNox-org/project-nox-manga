import { redirect, fail } from '@sveltejs/kit';
import { normalizeAvatarCrop } from '$lib/avatar';
import { storeImage, RateLimitError } from '$lib/server/media';
import { invalidateUserSession } from '$lib/server/session-cache';
import { executePostgresSql, withPostgresTransaction } from '$lib/server/postgres';
import { claimHandleForChange, UsernameError } from '$lib/server/username-window';
import { enrichReadingRowsWithCatalog } from '$lib/server/reading-history';
import { decryptSecret, EMAIL_CHANGE_STATE_SQL, encryptSecret, generateRecoveryCodes, hashRecoveryCode, listActiveSessions, revokeAllSessions, revokeSession, signEmailChangeToken } from '$lib/server/account-security';
import { clearAllAuthCookies } from '$lib/server/postgres-auth';
import { createNotification } from '$lib/server/notifications';
import { maskEmail } from '$lib/server/account-email-outbox';
import { generateTotpSecret, totpUri, verifyTotp } from '$lib/server/totp';
import { sendTransactionalEmail } from '$lib/server/email-service';
import { generateEmailHtml } from '$lib/server/email-templates';
import { formatRecipientGreetingName, invalidateRecipientContactCache } from '$lib/server/recipient-identity';
import { loadUnifiedCosmeticsAndTitles } from '$lib/server/cosmetics-inventory';
import { detectHasAdultTagColumn, workIsAdultSql } from '$lib/server/adult-classification';
import * as authAbuse from '$lib/server/auth-abuse-limit';
import { validateUsername } from '$lib/usernames';
import QRCode from 'qrcode';
import type { PageServerLoad, Actions } from './$types';

const DEFAULT_SITE_ORIGIN = 'https://projectnox.org';

function authOrigin(url: URL): string {
  if (['localhost', '127.0.0.1', 'nox.invalid', 'nox.example'].includes(url.hostname)) return url.origin;
  return DEFAULT_SITE_ORIGIN;
}

const DEFAULT_NOTIFICATION_PREFS = {
  email_new_chapters: false,
  email_mentions: false,
  email_replies: false,
  email_activity: false,
  inapp_new_chapters: true,
  inapp_mentions: true,
  inapp_replies: true,
  inapp_activity: true
};

export const load: PageServerLoad = async ({ locals, platform, setHeaders }: any) => {
  if (!locals.user) {
    redirect(303, '/entrar');
  }

  if (typeof setHeaders === 'function') {
    setHeaders({ 'cache-control': 'private, no-cache, no-store, must-revalidate' });
  }

  let memberData: any = null;
  let libraryData: any[] = [];
  let historyData: any[] = [];
  let notificationsData: any[] = [];
  let allAchievementsData: any[] = [];
  let memberAchievementsData: any[] = [];
  let achievementMetrics: Record<string, number> = {};
  let resetBaseline: Record<string, number> | null = null;
  let inventoryData: any[] = [];
  let sessions: any[] = [];
  let sessionsLoadError = false;
  let totpEnabled = false;
  let recoveryCodesRemaining = 0;
  let currentEmail: string = locals.user.email || '';
  let pendingEmailChange: { newEmailMasked: string; expiresAt: string } | null = null;
  const usernameMeta: { nextChangeAt: string | null; revertibleHandle: string | null; revertUntil: string | null } = {
    nextChangeAt: null,
    revertibleHandle: null,
    revertUntil: null
  };
  let notificationPreferences = { ...DEFAULT_NOTIFICATION_PREFS };

  try {
    const useFlag = await detectHasAdultTagColumn(executePostgresSql, platform?.env);
    const [
      mSettled,
      libSettled,
      readSettled,
      notifSettled,
      achSettled,
      mAchSettled,
      invSettled,
      metricsSettled
    ] = await Promise.allSettled([
      executePostgresSql(`SELECT * FROM public.members WHERE id = $1 LIMIT 1;`, [locals.user.id], platform?.env),
      executePostgresSql(
        `SELECT l.*, row_to_json(w.*) AS works
         FROM public.library l
         JOIN public.works w ON w.id = l.work_id
         WHERE l.user_id = $1 AND w.published = true
         ORDER BY l.updated_at DESC;`,
        [locals.user.id],
        platform?.env
      ),
      executePostgresSql(
        `SELECT r.chapter_id, c.work_id, r.page, r.max_page, r.completed_at, r.updated_at,
                c.id AS chapter_catalog_id, c.number AS chapter_number, c.display_number AS chapter_display_number,
                c.canonical_chapter_key, c.chapter_order_key, c.title AS chapter_title,
                c.work_id AS chapter_work_id, c.published_at AS chapter_published_at,
                w.id AS work_catalog_id, w.slug AS work_slug, w.title AS work_title, w.cover_id AS work_cover_id,
                w.kind AS work_kind, w.status AS work_status, w.published AS work_published,
                w.content_rating AS work_content_rating, w.age_rating AS work_age_rating,
                (${workIsAdultSql('w', useFlag)}) AS work_is_adult
         FROM public.reading r
         JOIN public.chapters c ON c.id = r.chapter_id
         JOIN public.works w ON w.id = c.work_id AND (w.published = true OR w.published IS NULL)
         WHERE r.user_id = $1
         ORDER BY r.updated_at DESC
         LIMIT 60;`,
        [locals.user.id],
        platform?.env
      ),
      executePostgresSql(
        `SELECT * FROM public.notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50;`,
        [locals.user.id],
        platform?.env
      ),
      executePostgresSql(`SELECT * FROM public.achievements WHERE retired_at IS NULL ORDER BY order_index ASC;`, [], platform?.env),
      executePostgresSql(
        `SELECT ma.achievement_id, ma.unlocked_at
         FROM public.member_achievements ma
         JOIN public.achievements a ON a.id = ma.achievement_id
         WHERE ma.user_id = $1 AND a.retired_at IS NULL;`,
        [locals.user.id],
        platform?.env
      ),
      executePostgresSql(
        `SELECT mi.item_id, mi.origin, mi.acquired_at, row_to_json(si.*) AS shop_items
         FROM public.member_inventory mi
         LEFT JOIN public.shop_items si ON si.id = mi.item_id
         WHERE mi.user_id = $1
         ORDER BY mi.acquired_at DESC;`,
        [locals.user.id],
        platform?.env
      ),
      executePostgresSql<{ metrics: Record<string, number>; baseline: Record<string, number> | null }>(
        `SELECT public.achievement_metrics($1, r.reset_at) AS metrics,
                r.baseline
         FROM (SELECT 1) AS dummy
         LEFT JOIN public.achievement_user_resets r ON r.user_id = $1;`,
        [locals.user.id],
        platform?.env
      ).catch(() => ({ rows: [{ metrics: {}, baseline: null }] }))
    ]);

    if (mSettled.status === 'fulfilled') {
      memberData = mSettled.value.rows?.[0] || null;
    } else {
      console.warn('ME_LOAD_MEMBER_ERROR', mSettled.reason);
    }
    if (libSettled.status === 'fulfilled') {
      libraryData = libSettled.value.rows || [];
    } else {
      console.warn('ME_LOAD_LIBRARY_ERROR', libSettled.reason);
    }
    if (readSettled.status === 'fulfilled') {
      historyData = readSettled.value.rows || [];
    } else {
      console.warn('ME_LOAD_HISTORY_ERROR', readSettled.reason);
    }
    if (notifSettled.status === 'fulfilled') {
      notificationsData = notifSettled.value.rows || [];
    } else {
      console.warn('ME_LOAD_NOTIFICATIONS_ERROR', notifSettled.reason);
    }
    if (achSettled.status === 'fulfilled') {
      allAchievementsData = achSettled.value.rows || [];
    } else {
      console.warn('ME_LOAD_ACHIEVEMENTS_ERROR', achSettled.reason);
    }
    if (mAchSettled.status === 'fulfilled') {
      memberAchievementsData = mAchSettled.value.rows || [];
    } else {
      console.warn('ME_LOAD_MEMBER_ACHIEVEMENTS_ERROR', mAchSettled.reason);
    }
    if (invSettled.status === 'fulfilled') {
      inventoryData = invSettled.value.rows || [];
    } else {
      console.warn('ME_LOAD_INVENTORY_ERROR', invSettled.reason);
    }
    if (metricsSettled.status === 'fulfilled') {
      achievementMetrics = metricsSettled.value.rows?.[0]?.metrics || {};
      resetBaseline = metricsSettled.value.rows?.[0]?.baseline || null;
    } else {
      console.warn('ME_LOAD_METRICS_ERROR', metricsSettled.reason);
    }
  } catch (ybErr) {
    console.warn('ME_LOAD_POSTGRES_ERROR', ybErr);
  }

  const rawMember =
    memberData ||
    locals.sessionCache?.profile ||
    ({
      id: locals.user.id,
      username: locals.user.email ? locals.user.email.split('@')[0] : 'leitor',
      display_name: locals.user.email ? locals.user.email.split('@')[0] : 'Leitor',
      bio: '',
      avatar_id: null,
      banner_id: null,
      avatar_frame_id: null,
      name_color: null,
      equipped_title_id: null,
      equipped_site_title_id: null,
      equipped_scan_title_id: null,
      equipped_badge_id: null,
      equipped_banner_id: null,
      equipped_comment_banner_id: null,
      xp: 0,
      age_status: 'UNKNOWN',
      blur_nsfw: true,
      privacy_show_achievements: true,
      privacy_show_cosmetics: true,
      privacy_show_favorites: true,
      privacy_show_reading_history: true,
      privacy_show_scans: true,
      privacy_scan_mode: 'ALL',
      avatar_crop: null,
      banner_crop: null,
      created_at: new Date().toISOString()
    } as any);

  const member = {
    ...rawMember,
    frame_id: rawMember.avatar_frame_id
  };

  try {
    const [activeSessions, totpResult, codesCountRes, emailRes, pendingRes, lastChangeRes, revertRes, prefsRes] = await Promise.all([
      listActiveSessions(locals.user.id, platform?.env).catch((err) => {
        console.warn('ME_SESSIONS_LOAD_ERROR', err?.code || err?.name || 'err');
        sessionsLoadError = true;
        return [] as any[];
      }),
      executePostgresSql(`SELECT enabled_at FROM public.member_totp WHERE user_id = $1 LIMIT 1;`, [locals.user.id], platform?.env),
      executePostgresSql(`SELECT count(*)::int AS cnt FROM public.member_recovery_codes WHERE user_id = $1 AND used_at IS NULL;`, [locals.user.id], platform?.env).catch(() => ({ rows: [{ cnt: 0 }] })),
      executePostgresSql(`SELECT email FROM auth.users WHERE id = $1 LIMIT 1;`, [locals.user.id], platform?.env).catch(() => ({ rows: [] as any[] })),
      executePostgresSql(`SELECT new_email, expires_at FROM public.member_pending_email_changes WHERE user_id = $1 AND expires_at > now() LIMIT 1;`, [locals.user.id], platform?.env).catch(() => ({ rows: [] as any[] })),
      executePostgresSql(`SELECT max(changed_at) AS last_change FROM public.member_username_changes WHERE user_id = $1 AND recovery = false;`, [locals.user.id], platform?.env).catch(() => ({ rows: [] as any[] })),
      executePostgresSql(`SELECT old_username, reserved_until FROM public.member_username_history WHERE user_id = $1 AND reclaimed_at IS NULL AND superseded_at IS NULL AND reserved_until > clock_timestamp() ORDER BY reserved_until DESC LIMIT 1;`, [locals.user.id], platform?.env).catch(() => ({ rows: [] as any[] })),
      executePostgresSql(`SELECT email_new_chapters, email_mentions, email_replies, email_activity, inapp_new_chapters, inapp_mentions, inapp_replies, inapp_activity FROM public.member_notification_preferences WHERE user_id = $1 LIMIT 1;`, [locals.user.id], platform?.env).catch(() => ({ rows: [] as any[] }))
    ]);
    sessions = activeSessions || [];
    totpEnabled = Boolean(totpResult.rows?.[0]?.enabled_at);
    recoveryCodesRemaining = Number(codesCountRes.rows?.[0]?.cnt ?? 0);
    if (emailRes.rows?.[0]?.email) currentEmail = String(emailRes.rows[0].email);
    if (pendingRes.rows?.[0]?.new_email) {
      pendingEmailChange = {
        newEmailMasked: maskEmail(String(pendingRes.rows[0].new_email)),
        expiresAt: new Date(pendingRes.rows[0].expires_at).toISOString()
      };
    }
    const lastChange = lastChangeRes.rows?.[0]?.last_change;
    if (lastChange) {
      const nextMs = new Date(lastChange).getTime() + 30 * 24 * 60 * 60 * 1000;
      if (nextMs > Date.now()) {
        usernameMeta.nextChangeAt = new Date(nextMs).toISOString();
      }
    }
    const revRow = revertRes.rows?.[0];
    if (revRow?.old_username && revRow?.reserved_until) {
      usernameMeta.revertibleHandle = String(revRow.old_username);
      usernameMeta.revertUntil = new Date(revRow.reserved_until).toISOString();
    }
    const prefsRow = prefsRes.rows?.[0];
    if (prefsRow) {
      notificationPreferences = {
        email_new_chapters: false,
        email_mentions: false,
        email_replies: false,
        email_activity: false,
        inapp_new_chapters: prefsRow.inapp_new_chapters ?? true,
        inapp_mentions: prefsRow.inapp_mentions ?? true,
        inapp_replies: prefsRow.inapp_replies ?? true,
        inapp_activity: prefsRow.inapp_activity ?? true
      };
    }
  } catch (securityLoadError) {
    console.warn('ME_SECURITY_LOAD_ERROR', securityLoadError);
  }

  const unlockedMap = new Map(
    (memberAchievementsData || []).map((ma: any) => [ma.achievement_id, ma.unlocked_at])
  );

  const achievements = (allAchievementsData || []).map((ach: any) => {
    const unlocked = unlockedMap.has(ach.id);
    const ctKey = String(ach.condition_type || '').toUpperCase();
    let rawVal = achievementMetrics?.[ctKey] ?? achievementMetrics?.[ach.condition_type];
    if (resetBaseline && typeof rawVal === 'number') {
      if (ctKey === 'LIKES_RECEIVED') {
        rawVal = Math.max(0, rawVal - Number(resetBaseline.LIKES_RECEIVED || 0));
      } else if (ctKey === 'LEVEL_REACHED' && rawVal <= Number(resetBaseline.LEVEL_REACHED || 0)) {
        rawVal = 0;
      }
    }
    const target = Number(ach.condition_value || 1);
    const current = unlocked
      ? target
      : (typeof rawVal === 'number' ? Math.min(target, Math.max(0, rawVal)) : null);
    return {
      ...ach,
      rarity: String(ach.rarity || 'COMUM').toUpperCase() === 'COMMON' ? 'COMUM' : String(ach.rarity || 'COMUM').toUpperCase(),
      unlocked,
      unlocked_at: unlockedMap.get(ach.id) || null,
      progress_current: ach.is_secret && !unlocked ? null : current,
      progress_target: target
    };
  });

  let titleCtx: {
    items: any[];
    equippedTitleName: string | null;
    activeTitles: any[];
    staffRole: string | null;
    scanMemberships: any[];
  } = {
    items: [],
    equippedTitleName: null,
    activeTitles: [],
    staffRole: null,
    scanMemberships: []
  };
  try {
    titleCtx = await loadUnifiedCosmeticsAndTitles(
      member,
      {
        isSelf: true,
        viewerIsAdmin: locals.role === 'ADMIN',
        preloadedInventoryRows: inventoryData || []
      },
      platform?.env
    );
  } catch (cosErr) {
    console.warn('ME_COSMETICS_TITLES_ERROR', cosErr);
  }
  const inventory = titleCtx.items;
  const equipped_title_name = titleCtx.equippedTitleName;
  const activeTitles = titleCtx.activeTitles;

  const library = (libraryData || []).map((item: any) => {
    if (typeof item.works === 'string') {
      try {
        return { ...item, works: JSON.parse(item.works) };
      } catch {
        return item;
      }
    }
    return item;
  });

  let enrichedHistory: any[] = [];
  if (Array.isArray(historyData) && historyData.length > 0) {
    try {
      enrichedHistory = await enrichReadingRowsWithCatalog(historyData, null, platform?.env);
    } catch (histErr) {
      console.warn('ME_HISTORY_ENRICH_ERROR', histErr);
      enrichedHistory = [];
    }
  }

  return {
    member,
    library,
    history: enrichedHistory,
    notifications: notificationsData,
    achievements,
    inventory,
    equipped_title_name,
    activeTitles,
    staffRole: titleCtx.staffRole,
    scanMemberships: titleCtx.scanMemberships,
    sessions,
    sessionsLoadError,
    totpEnabled,
    recoveryCodesRemaining,
    currentEmail,
    pendingEmailChange,
    usernameMeta,
    notificationPreferences,
    currentSessionId: locals.sessionCache?.sessionId || null
  };
};

export const actions: Actions = {
  changeUsername: async ({ request, locals, platform }: any) => {
    if (!locals.user) return fail(401, { action: 'username', error: 'Não autenticado.' });
    const data = await request.formData();
    const currentPassword = String(data.get('currentPassword') || '');
    const validation = validateUsername(String(data.get('newUsername') || ''));

    const password = await executePostgresSql(
      `SELECT 1 FROM auth.users WHERE id=$1 AND encrypted_password=crypt($2,encrypted_password)`,
      [locals.user.id, currentPassword],
      platform?.env
    );
    if (!password.rows[0]) return fail(400, { action: 'username', error: 'Senha atual incorreta.' });
    if (!validation.ok) return fail(400, { action: 'username', error: validation.reason });

    const current = await executePostgresSql(
      `SELECT username FROM public.members WHERE id=$1 LIMIT 1`,
      [locals.user.id],
      platform?.env
    );
    if (String(current.rows[0]?.username || '').toLowerCase() === validation.username) {
      return fail(400, { action: 'username', error: 'Este já é o seu @usuário.' });
    }

    const formatDate = (value: string) =>
      new Intl.DateTimeFormat('pt-BR', { dateStyle: 'long' }).format(new Date(value));

    try {
      await withPostgresTransaction(platform?.env, (client) =>
        claimHandleForChange(client as any, { userId: locals.user.id, newHandle: validation.username })
      );
    } catch (err: any) {
      if (err instanceof UsernameError) {
        if (err.code === 'SAME') return fail(400, { action: 'username', error: 'Este já é o seu @usuário.' });
        if (err.code === 'RESERVED' && err.until) {
          return fail(400, { action: 'username', error: `Este @usuário fica reservado ao dono anterior até ${formatDate(err.until)}.` });
        }
        if (err.code === 'TAKEN') {
          return fail(400, { action: 'username', error: 'Este @usuário acabou de ser usado por outra conta. Escolha outro.' });
        }
        if (err.code === 'COOLDOWN' && err.until) {
          return fail(400, { action: 'username', error: `Você poderá alterar seu @usuário novamente em ${formatDate(err.until)}.` });
        }
      }
      if (err?.code === '55P03' || /lock timeout/i.test(String(err?.message || ''))) {
        return fail(503, { action: 'username', error: 'Não foi possível alterar agora. Tente novamente em instantes.' });
      }
      console.error('[USERNAME_CHANGE_ERROR]', err?.message || err);
      return fail(500, { action: 'username', error: 'Não foi possível alterar o @usuário agora. Tente novamente.' });
    }
    invalidateUserSession(locals.user.id);
    invalidateRecipientContactCache(locals.user.id);
    return { success: true, action: 'username', username: validation.username };
  },
  changePassword: async ({ request, locals, platform, cookies, getClientAddress }: any) => {
    if (!locals.user) return fail(401, { action: 'password', error: 'Não autenticado.' });
    const data = await request.formData(), current = String(data.get('currentPassword') || ''), password = String(data.get('newPassword') || ''), confirm = String(data.get('confirmPassword') || '');
    if (password.length < 10) return fail(400, { action: 'password', error: 'A nova senha deve ter pelo menos 10 caracteres.' });
    if (password.length > 128) return fail(400, { action: 'password', error: 'A nova senha pode ter até 128 caracteres.' });
    if (password !== confirm) return fail(400, { action: 'password', error: 'A confirmação não confere com a nova senha.' });
    if (password === current) return fail(400, { action: 'password', error: 'A nova senha deve ser diferente da atual.' });

    if (typeof authAbuse.checkAccountActionAbuse === 'function') {
      const abuse = await authAbuse.checkAccountActionAbuse({
        event: { request, getClientAddress },
        env: platform?.env,
        scopePrefix: 'password-change',
        userId: locals.user.id,
        accountLimit: 10,
        originLimit: 30
      });
      if (abuse === 'limited') return fail(429, { action: 'password', error: 'Muitas tentativas. Aguarde um pouco e tente novamente.' });
      if (abuse !== 'allowed') return fail(503, { action: 'password', error: 'Não foi possível verificar a solicitação. Tente novamente mais tarde.' });
    }

    let outcome: 'ok' | 'wrong_password';
    try {
      outcome = await withPostgresTransaction(platform?.env, async (client) => {
        const res = await client.query(
          `UPDATE auth.users
           SET encrypted_password = crypt($3, gen_salt('bf', 10)), updated_at = now()
           WHERE id = $1 AND encrypted_password IS NOT NULL AND encrypted_password = crypt($2, encrypted_password)`,
          [locals.user.id, current, password]
        );
        if (res.rowCount !== 1) return 'wrong_password';
        await client.query(
          `UPDATE public.member_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`,
          [locals.user.id]
        );
        return 'ok';
      });
    } catch (err: any) {
      console.error('[PASSWORD_CHANGE_ERROR]', err?.code || err?.name || 'db_err');
      return fail(503, { action: 'password', error: 'Não foi possível alterar a senha agora. Tente novamente em instantes.' });
    }
    if (outcome !== 'ok') return fail(400, { action: 'password', error: 'Senha atual incorreta.' });
    invalidateUserSession(locals.user.id);
    if (cookies) clearAllAuthCookies(cookies);
    await createNotification({
      recipientUserId: locals.user.id,
      type: 'SECURITY_PASSWORD_CHANGED',
      title: 'Senha alterada com sucesso',
      body: 'A senha da sua conta Project Nox foi alterada nas configurações. Por segurança, todas as sessões foram encerradas.',
      deepLink: '/me?tab=settings',
      priority: 'URGENT',
      platform
    }).catch(() => {});
    return { success: true, action: 'password', message: 'Senha alterada com sucesso. Entre novamente com sua nova senha.' };
  },
  requestEmailChange: async ({ request, locals, platform, url, getClientAddress }: any) => {
    if (!locals.user) return fail(401, { action: 'email', error: 'Não autenticado.' });
    const data = await request.formData(), email = String(data.get('newEmail') || '').trim().toLowerCase(), password = String(data.get('currentPassword') || '');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(400, { action: 'email', error: 'Informe um e-mail válido.' });
    // Persistent, shared counters: bounded password guessing, bounded e-mails.
    // Keyed on the account and the trusted client IP, never the target address.
    const abuse = await authAbuse.checkEmailChangeAbuse({
      event: { request, getClientAddress },
      env: platform?.env,
      userId: locals.user.id
    });
    if (abuse === 'limited') return fail(429, { action: 'email', error: 'Muitas tentativas. Aguarde um pouco e tente novamente.' });
    // Fail closed: anything that is not an explicit 'allowed' (unavailable, or an
    // unexpected value) must never let the e-mail change through.
    if (abuse !== 'allowed') return fail(503, { action: 'email', error: 'Não foi possível verificar a solicitação. Tente novamente mais tarde.' });
    const check = await executePostgresSql(
      `SELECT u.email AS current_email, ${EMAIL_CHANGE_STATE_SQL} AS fingerprint,
              EXISTS(SELECT 1 FROM auth.users WHERE lower(email)=lower($1)) AS exists,
              (u.encrypted_password IS NOT NULL AND u.encrypted_password=crypt($3, u.encrypted_password)) AS password_ok,
              NULLIF(BTRIM(m.display_name), '') AS display_name,
              NULLIF(LTRIM(BTRIM(m.username), '@'), '') AS username,
              NULLIF(BTRIM(u.raw_user_meta_data->>'display_name'), '') AS meta_display_name,
              NULLIF(LTRIM(BTRIM(u.raw_user_meta_data->>'username'), '@'), '') AS meta_username
       FROM auth.users u
       LEFT JOIN public.members m ON m.id = u.id
       WHERE u.id=$2`,
      [email, locals.user.id, password],
      platform?.env
    );
    const row = check.rows[0];
    if (!row || !row.password_ok || !row.current_email || !row.fingerprint) return fail(400, { action: 'email', error: 'E-mail indisponível ou senha atual incorreta.' });
    if (String(row.current_email).toLowerCase() === email) return fail(400, { action: 'email', error: 'Este já é o seu e-mail atual.' });
    if (row.exists) return fail(400, { action: 'email', error: 'E-mail indisponível ou senha atual incorreta.' });
    const token = await signEmailChangeToken({ userId: locals.user.id, newEmail: email, oldEmail: String(row.current_email), fingerprint: String(row.fingerprint) }, platform?.env);
    const recipientName = formatRecipientGreetingName({
      displayName: row.display_name,
      username: row.username,
      metaDisplayName: row.meta_display_name,
      metaUsername: row.meta_username
    });
    const { subject, html, text } = generateEmailHtml({
      type: 'AUTH_EMAIL_CHANGE',
      title: 'Confirme seu novo e-mail',
      body: 'Recebemos um pedido para alterar o e-mail da sua conta Project Nox para este endereço.',
      deepLink: `${authOrigin(url)}/auth/confirm-email?token=${encodeURIComponent(token)}`,
      recipientName,
      ctaLabel: 'Confirmar Novo E-mail',
      securityNotice: 'Se você não solicitou esta alteração, ignore esta mensagem e mantenha seu e-mail atual.'
    });
    const confirmation = await sendTransactionalEmail({
      eventType: 'AUTH_EMAIL_CHANGE',
      toEmail: email,
      toName: recipientName,
      subject,
      htmlContent: html,
      textContent: text,
      tags: ['email-change'],
      expiresAt: Date.now() + 3600_000,
      platformEnv: platform?.env
    });
    if (!confirmation.success) {
      // Provider status only: never the target address, the token or the provider message.
      console.error('[EMAIL_CHANGE_SEND_FAILED]', { status: confirmation.status, rateLimited: Boolean(confirmation.isRateLimit) });
      return fail(confirmation.isRateLimit ? 429 : 503, { action: 'email', error: 'Não foi possível enviar a confirmação agora. Tente novamente em instantes.' });
    }
    await executePostgresSql(
      `INSERT INTO public.member_pending_email_changes (user_id, new_email, requested_at, expires_at)
       VALUES ($1, $2, now(), now() + interval '1 hour')
       ON CONFLICT (user_id) DO UPDATE SET new_email = EXCLUDED.new_email, requested_at = now(), expires_at = now() + interval '1 hour'`,
      [locals.user.id, email],
      platform?.env
    ).catch(() => {});
    return { success: true, action: 'email', message: 'Enviamos uma confirmação para o novo e-mail.' };
  },
  resendEmailChange: async ({ request, locals, platform, url, getClientAddress }: any) => {
    if (!locals.user) return fail(401, { action: 'email', error: 'Não autenticado.' });
    const abuse = await authAbuse.checkEmailChangeAbuse({
      event: { request, getClientAddress },
      env: platform?.env,
      userId: locals.user.id
    });
    if (abuse === 'limited') return fail(429, { action: 'email', error: 'Muitas tentativas. Aguarde um pouco e tente novamente.' });
    if (abuse !== 'allowed') return fail(503, { action: 'email', error: 'Não foi possível verificar a solicitação. Tente novamente mais tarde.' });
    const pending = await executePostgresSql(
      `SELECT new_email FROM public.member_pending_email_changes WHERE user_id = $1 AND expires_at > now() LIMIT 1`,
      [locals.user.id],
      platform?.env
    ).catch(() => ({ rows: [] as any[] }));
    const newEmail = String(pending.rows?.[0]?.new_email || '').trim().toLowerCase();
    if (!newEmail) return fail(400, { action: 'email', error: 'Não há solicitação de troca de e-mail pendente.' });
    const check = await executePostgresSql(
      `SELECT u.email AS current_email, ${EMAIL_CHANGE_STATE_SQL} AS fingerprint,
              EXISTS(SELECT 1 FROM auth.users WHERE lower(email)=lower($1) AND id <> $2) AS exists,
              NULLIF(BTRIM(m.display_name), '') AS display_name,
              NULLIF(LTRIM(BTRIM(m.username), '@'), '') AS username,
              NULLIF(BTRIM(u.raw_user_meta_data->>'display_name'), '') AS meta_display_name,
              NULLIF(LTRIM(BTRIM(u.raw_user_meta_data->>'username'), '@'), '') AS meta_username
       FROM auth.users u
       LEFT JOIN public.members m ON m.id = u.id
       WHERE u.id = $2`,
      [newEmail, locals.user.id],
      platform?.env
    );
    const row = check.rows?.[0];
    if (!row || row.exists || !row.current_email || !row.fingerprint) {
      return fail(400, { action: 'email', error: 'Não foi possível reenviar para este endereço. Solicite novamente.' });
    }
    const token = await signEmailChangeToken({ userId: locals.user.id, newEmail, oldEmail: String(row.current_email), fingerprint: String(row.fingerprint) }, platform?.env);
    const recipientName = formatRecipientGreetingName({
      displayName: row.display_name,
      username: row.username,
      metaDisplayName: row.meta_display_name,
      metaUsername: row.meta_username
    });
    const { subject, html, text } = generateEmailHtml({
      type: 'AUTH_EMAIL_CHANGE',
      title: 'Confirme seu novo e-mail',
      body: 'Você solicitou o reenvio do link para confirmar a troca de e-mail da sua conta Project Nox.',
      deepLink: `${authOrigin(url)}/auth/confirm-email?token=${encodeURIComponent(token)}`,
      recipientName,
      ctaLabel: 'Confirmar Novo E-mail',
      securityNotice: 'Se você não solicitou esta alteração, cancele a solicitação pendente nas configurações da sua conta.'
    });
    const confirmation = await sendTransactionalEmail({
      eventType: 'AUTH_EMAIL_CHANGE',
      toEmail: newEmail,
      toName: recipientName,
      subject,
      htmlContent: html,
      textContent: text,
      tags: ['email-change'],
      expiresAt: Date.now() + 3600_000,
      platformEnv: platform?.env
    });
    if (!confirmation.success) {
      console.error('[EMAIL_CHANGE_RESEND_FAILED]', { status: confirmation.status, rateLimited: Boolean(confirmation.isRateLimit) });
      return fail(confirmation.isRateLimit ? 429 : 503, { action: 'email', error: 'Não foi possível reenviar a confirmação agora. Tente novamente em instantes.' });
    }
    await executePostgresSql(
      `UPDATE public.member_pending_email_changes SET requested_at = now(), expires_at = now() + interval '1 hour' WHERE user_id = $1`,
      [locals.user.id],
      platform?.env
    ).catch(() => {});
    return { success: true, action: 'email', message: 'Reenviamos a confirmação para o novo e-mail.' };
  },
  cancelEmailChange: async ({ locals, platform }: any) => {
    if (!locals.user) return fail(401, { action: 'email', error: 'Não autenticado.' });
    try {
      await withPostgresTransaction(platform?.env, async (client) => {
        const pendingTbl = await client.query(`SELECT to_regclass('public.member_pending_email_changes') AS tbl`).catch(() => ({ rows: [{ tbl: null }] }));
        if (pendingTbl.rows?.[0]?.tbl) {
          await client.query(`DELETE FROM public.member_pending_email_changes WHERE user_id = $1`, [locals.user.id]);
        }
        // Advancing updated_at invalidates the fingerprint of any outstanding email_change JWT.
        await client.query(`UPDATE auth.users SET updated_at = now() WHERE id = $1`, [locals.user.id]);
      });
    } catch (err: any) {
      console.error('[EMAIL_CHANGE_CANCEL_ERROR]', err?.code || err?.name || 'db_err');
      return fail(503, { action: 'email', error: 'Não foi possível cancelar a solicitação agora.' });
    }
    return { success: true, action: 'email', message: 'Solicitação de troca de e-mail cancelada e link anterior invalidado.' };
  },
  start2fa: async ({ locals, platform }: any) => {
    if (!locals.user) return fail(401, { error: 'Não autenticado.' });
    const existing = (await executePostgresSql(`SELECT enabled_at FROM public.member_totp WHERE user_id=$1 LIMIT 1`, [locals.user.id], platform?.env)).rows[0];
    if (existing?.enabled_at) return fail(400, { error: 'A autenticação em duas etapas já está ativa. Desative-a antes de reconfigurar.' });
    const secret = generateTotpSecret();
    await executePostgresSql(`INSERT INTO public.member_totp (user_id,secret,enabled_at,failed_attempts,locked_until) VALUES ($1,$2,NULL,0,NULL) ON CONFLICT (user_id) DO UPDATE SET secret=EXCLUDED.secret,enabled_at=NULL,failed_attempts=0,locked_until=NULL`, [locals.user.id, encryptSecret(secret, platform?.env)], platform?.env);
    const uri = totpUri({ secret, account: locals.user.email, issuer: 'Project Nox' });
    return { success: true, secret, uri, qrSvg: await QRCode.toString(uri, { type: 'svg', margin: 1, width: 220 }) };
  },
  enable2fa: async ({ request, locals, platform }: any) => {
    if (!locals.user) return fail(401, { action: 'enable2fa', error: 'Não autenticado.' });
    const code = String((await request.formData()).get('code') || '');
    const codes = generateRecoveryCodes();
    const hashedCodes = codes.map((c) => hashRecoveryCode(locals.user.id, c));
    let outcome: 'ok' | 'invalid';
    try {
      outcome = await withPostgresTransaction(platform?.env, async (client) => {
        const res = await client.query(
          `SELECT secret FROM public.member_totp WHERE user_id = $1 AND enabled_at IS NULL FOR UPDATE`,
          [locals.user.id]
        );
        const row = res.rows[0];
        let step: number | null = null;
        if (row?.secret) {
          try {
            step = verifyTotp(decryptSecret(row.secret, platform?.env), code);
          } catch {
            step = null;
          }
        }
        if (step === null || step === undefined) return 'invalid';
        await client.query(
          `UPDATE public.member_totp
           SET enabled_at = now(), last_used_step = $2, failed_attempts = 0, locked_until = NULL
           WHERE user_id = $1`,
          [locals.user.id, step]
        );
        await client.query(`DELETE FROM public.member_recovery_codes WHERE user_id = $1`, [locals.user.id]);
        await client.query(
          `INSERT INTO public.member_recovery_codes (user_id, code_hash)
           SELECT $1, unnest($2::text[])`,
          [locals.user.id, hashedCodes]
        );
        return 'ok';
      });
    } catch (err: any) {
      console.error('[ENABLE_2FA_ERROR]', err?.code || err?.name || 'db_err');
      return fail(503, { action: 'enable2fa', error: 'Não foi possível ativar o 2FA agora. Tente novamente.' });
    }
    if (outcome !== 'ok') return fail(400, { action: 'enable2fa', error: 'Código inválido.' });
    await createNotification({
      recipientUserId: locals.user.id,
      type: 'SECURITY_2FA_ENABLED',
      title: 'Autenticação em duas etapas ativada',
      body: 'O segundo fator (2FA/TOTP) foi ativado na sua conta Project Nox. Guarde seus códigos de recuperação em local seguro.',
      deepLink: '/me?tab=settings',
      priority: 'URGENT',
      platform
    }).catch(() => {});
    return { success: true, recoveryCodes: codes, recoveryCodesRemaining: codes.length };
  },
  disable2fa: async ({ request, locals, platform }: any) => {
    if (!locals.user) return fail(401, { action: 'disable2fa', error: 'Não autenticado.' });
    const data = await request.formData(), password = String(data.get('currentPassword') || ''), code = String(data.get('code') || '').trim();
    if (!password || !code) return fail(400, { action: 'disable2fa', error: 'Informe a senha atual e um código de verificação ou recuperação.' });
    let outcome: 'ok' | 'invalid';
    try {
      outcome = await withPostgresTransaction(platform?.env, async (client) => {
        const res = await client.query(
          `SELECT t.secret, t.last_used_step
           FROM public.member_totp t
           JOIN auth.users u ON u.id = t.user_id
           WHERE t.user_id = $1 AND t.enabled_at IS NOT NULL
             AND u.encrypted_password IS NOT NULL AND u.encrypted_password = crypt($2, u.encrypted_password)
           FOR UPDATE OF t`,
          [locals.user.id, password]
        );
        const row = res.rows[0];
        if (!row) return 'invalid';
        let validTotp: boolean;
        try {
          validTotp = verifyTotp(decryptSecret(row.secret, platform?.env), code, { lastUsedStep: row.last_used_step }) !== null;
        } catch {
          validTotp = false;
        }
        let validRecovery = false;
        if (!validTotp) {
          const recClaim = await client.query(
            `UPDATE public.member_recovery_codes SET used_at = now()
             WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL
             RETURNING code_hash`,
            [locals.user.id, hashRecoveryCode(locals.user.id, code)]
          );
          validRecovery = Boolean(recClaim.rows?.[0]);
        }
        if (!validTotp && !validRecovery) return 'invalid';
        await client.query(`DELETE FROM public.member_recovery_codes WHERE user_id = $1`, [locals.user.id]);
        await client.query(`DELETE FROM public.member_totp WHERE user_id = $1`, [locals.user.id]);
        return 'ok';
      });
    } catch (err: any) {
      console.error('[DISABLE_2FA_ERROR]', err?.code || err?.name || 'db_err');
      return fail(503, { action: 'disable2fa', error: 'Não foi possível desativar o 2FA agora. Tente novamente.' });
    }
    if (outcome !== 'ok') return fail(400, { action: 'disable2fa', error: 'Senha ou código inválido.' });
    await createNotification({
      recipientUserId: locals.user.id,
      type: 'SECURITY_2FA_DISABLED',
      title: 'Autenticação em duas etapas desativada',
      body: 'O segundo fator (2FA/TOTP) foi desativado na sua conta Project Nox. Se você não reconhece essa ação, altere sua senha imediatamente.',
      deepLink: '/me?tab=settings',
      priority: 'URGENT',
      platform
    }).catch(() => {});
    return { success: true, recoveryCodesRemaining: 0, message: 'Autenticação em duas etapas desativada.' };
  },
  regenerateRecoveryCodes: async ({ request, locals, platform }: any) => {
    if (!locals.user) return fail(401, { action: 'regenerate', error: 'Não autenticado.' });
    const password = String((await request.formData()).get('currentPassword') || '');
    const codes = generateRecoveryCodes();
    const hashedCodes = codes.map((c) => hashRecoveryCode(locals.user.id, c));
    let outcome: 'ok' | 'invalid' | 'not_enabled';
    try {
      outcome = await withPostgresTransaction(platform?.env, async (client) => {
        const res = await client.query(
          `SELECT t.enabled_at
           FROM auth.users u
           LEFT JOIN public.member_totp t ON t.user_id = u.id
           WHERE u.id = $1 AND u.encrypted_password IS NOT NULL AND u.encrypted_password = crypt($2, u.encrypted_password)`,
          [locals.user.id, password]
        );
        const row = res.rows[0];
        if (!row) return 'invalid';
        if (!row.enabled_at) return 'not_enabled';
        await client.query(`DELETE FROM public.member_recovery_codes WHERE user_id = $1`, [locals.user.id]);
        await client.query(
          `INSERT INTO public.member_recovery_codes (user_id, code_hash)
           SELECT $1, unnest($2::text[])`,
          [locals.user.id, hashedCodes]
        );
        return 'ok';
      });
    } catch (err: any) {
      console.error('[REGEN_2FA_CODES_ERROR]', err?.code || err?.name || 'db_err');
      return fail(503, { action: 'regenerate', error: 'Não foi possível regenerar os códigos agora.' });
    }
    if (outcome === 'not_enabled') return fail(400, { action: 'regenerate', error: 'Ative o 2FA antes de gerar códigos de recuperação.' });
    if (outcome !== 'ok') return fail(400, { action: 'regenerate', error: 'Senha atual incorreta.' });
    await createNotification({
      recipientUserId: locals.user.id,
      type: 'SECURITY_RECOVERY_CODES_REGENERATED',
      title: 'Códigos de recuperação do 2FA regenerados',
      body: 'Novos códigos de recuperação do 2FA foram gerados na sua conta Project Nox. Os códigos anteriores foram invalidados.',
      deepLink: '/me?tab=settings',
      priority: 'URGENT',
      platform
    }).catch(() => {});
    return { success: true, recoveryCodes: codes, recoveryCodesRemaining: codes.length };
  },
  revokeSession: async ({ request, locals, platform, cookies }: any) => {
    if (!locals.user) return fail(401, { error: 'Não autenticado.' });
    const id = String((await request.formData()).get('sessionId') || '');
    if (!id) return fail(400, { error: 'Sessão inválida.' });
    await revokeSession(locals.user.id, id, platform?.env);
    invalidateUserSession(locals.user.id);
    if (locals.sessionCache?.sessionId && id === locals.sessionCache.sessionId) {
      if (cookies) clearAllAuthCookies(cookies);
      redirect(303, '/entrar');
    }
    return { success: true };
  },
  logoutCurrentSession: async ({ locals, platform, cookies }: any) => {
    if (!locals.user) return fail(401, { error: 'Não autenticado.' });
    const currentSessionId = locals.sessionCache?.sessionId;
    if (currentSessionId) {
      await revokeSession(locals.user.id, currentSessionId, platform?.env);
    }
    invalidateUserSession(locals.user.id);
    if (cookies) clearAllAuthCookies(cookies);
    redirect(303, '/entrar');
  },
  revokeOtherSessions: async ({ locals, platform }: any) => {
    if (!locals.user) return fail(401, { error: 'Não autenticado.' });
    const currentSessionId = locals.sessionCache?.sessionId;
    if (!currentSessionId) return fail(400, { error: 'Não foi possível determinar a sessão atual.' });
    await revokeAllSessions(locals.user.id, currentSessionId, platform?.env);
    invalidateUserSession(locals.user.id);
    await createNotification({
      recipientUserId: locals.user.id,
      actorUserId: locals.user.id,
      type: 'SECURITY_SESSIONS_REVOKED',
      title: 'Outras sessões da sua conta foram encerradas',
      body: 'Você encerrou todas as outras sessões conectadas à sua conta Project Nox. Caso não reconheça este acesso, altere sua senha imediatamente.',
      deepLink: '/me?tab=settings',
      context: 'Segurança da Conta',
      meta: {
        Origem: 'Minha Conta'
      },
      priority: 'URGENT',
      platform
    }).catch(() => {});
    return { success: true };
  },
  updateNotificationPreferences: async ({ request, locals, platform }: any) => {
    if (!locals.user) return fail(401, { action: 'notif_prefs', error: 'Não autenticado.' });
    const formData = await request.formData();
    const prefs = {
      email_new_chapters: false,
      email_mentions: false,
      email_replies: false,
      email_activity: false,
      inapp_new_chapters: formData.get('inapp_new_chapters') === 'on',
      inapp_mentions: formData.get('inapp_mentions') === 'on',
      inapp_replies: formData.get('inapp_replies') === 'on',
      inapp_activity: formData.get('inapp_activity') === 'on'
    };
    try {
      await executePostgresSql(
        `INSERT INTO public.member_notification_preferences (
           user_id, email_new_chapters, email_mentions, email_replies, email_activity,
           inapp_new_chapters, inapp_mentions, inapp_replies, inapp_activity, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
         ON CONFLICT (user_id) DO UPDATE SET
           email_new_chapters = EXCLUDED.email_new_chapters,
           email_mentions = EXCLUDED.email_mentions,
           email_replies = EXCLUDED.email_replies,
           email_activity = EXCLUDED.email_activity,
           inapp_new_chapters = EXCLUDED.inapp_new_chapters,
           inapp_mentions = EXCLUDED.inapp_mentions,
           inapp_replies = EXCLUDED.inapp_replies,
           inapp_activity = EXCLUDED.inapp_activity,
           updated_at = now()`,
        [
          locals.user.id,
          prefs.email_new_chapters,
          prefs.email_mentions,
          prefs.email_replies,
          prefs.email_activity,
          prefs.inapp_new_chapters,
          prefs.inapp_mentions,
          prefs.inapp_replies,
          prefs.inapp_activity
        ],
        platform?.env
      );
    } catch (err: any) {
      console.error('[NOTIF_PREFS_UPDATE_ERROR]', err?.code || err?.name || 'db_err');
      return fail(500, { action: 'notif_prefs', error: 'Não foi possível salvar suas preferências de notificação.' });
    }
    invalidateUserSession(locals.user.id);
    return { success: true, action: 'notif_prefs', notificationPreferences: prefs, message: 'Preferências de notificação salvas.' };
  },
  updateProfile: async ({ request, locals, platform }: { request: Request; locals: App.Locals; platform?: any }) => {
    if (!locals.user) return fail(401, { action: 'profile', message: 'Não autenticado' });
    let formData: FormData;
    try {
      formData = await request.formData();
    } catch {
      return fail(413, {
        action: 'profile',
        message: 'Arquivo muito grande ou envio interrompido. Tente uma imagem ou GIF menor.'
      });
    }
    const displayName = (formData.get('display_name') as string)?.trim();
    const bio = (formData.get('bio') as string)?.trim() ?? '';

    if (!displayName || displayName.length < 2 || displayName.length > 50) {
      return fail(400, { action: 'profile', message: 'O nome de exibição deve ter entre 2 e 50 caracteres.' });
    }

    if (bio.length > 500) {
      return fail(400, { action: 'profile', message: 'A biografia não pode exceder 500 caracteres.' });
    }

    // Media selected in the editor is intentionally not activated by the crop
    // modal. Store every pending asset first, then commit the complete profile
    // in one member update. A failed upload therefore leaves the canonical
    // avatar/banner and profile fields untouched.
    const avatarFile = formData.get('avatar_file');
    const bannerFile = formData.get('banner_file');
    const isPendingImage = (value: FormDataEntryValue | null): value is File =>
      value instanceof Blob && value.size > 0;
    const avatarCropRaw = formData.get('avatar_crop');
    const bannerCropRaw = formData.get('banner_crop');
    const avatarCrop = avatarCropRaw ? normalizeAvatarCrop(avatarCropRaw) : null;
    const bannerCrop = bannerCropRaw ? normalizeAvatarCrop(bannerCropRaw) : null;

    let avatarImage: { id: string } | null = null;
    let bannerImage: { id: string } | null = null;
    const pendingUploads: Array<{
      kind: 'avatar' | 'banner';
      label: string;
      promise: Promise<{ id: string }>;
    }> = [];

    if (isPendingImage(avatarFile)) {
      const upload = new FormData();
      upload.append('file', avatarFile, (avatarFile as File).name || 'avatar');
      pendingUploads.push({
        kind: 'avatar',
        label: 'Avatar',
        promise: storeImage(upload, locals.user.id, 'avatar')
      });
    }
    if (isPendingImage(bannerFile)) {
      const upload = new FormData();
      upload.append('file', bannerFile, (bannerFile as File).name || 'banner');
      pendingUploads.push({
        kind: 'banner',
        label: 'Banner',
        promise: storeImage(upload, locals.user.id, 'banner')
      });
    }

    if (pendingUploads.length > 0) {
      const settled = await Promise.allSettled(pendingUploads.map((item) => item.promise));
      const failureDetails: Array<{ status: number; message: string; retryAfter?: number }> = [];

      for (let index = 0; index < settled.length; index++) {
        const result = settled[index];
        const entry = pendingUploads[index];
        if (result.status === 'fulfilled') {
          if (entry.kind === 'avatar') avatarImage = result.value;
          else bannerImage = result.value;
          continue;
        }
        const cause: any = result.reason;
        if (cause instanceof RateLimitError) {
          failureDetails.push({
            status: 429,
            message: `Canal em espera (${entry.label}). Tente novamente em ${cause.retryAfter}s.`,
            retryAfter: cause.retryAfter
          });
          continue;
        }
        const rawStatus = Number(cause?.status);
        const status = rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 502;
        const detail =
          (cause?.body && typeof cause.body === 'object' && typeof cause.body.message === 'string' && cause.body.message) ||
          (typeof cause?.message === 'string' && cause.message) ||
          'Não foi possível armazenar a mídia.';
        console.error('ME_PROFILE_MEDIA_STAGE_ERROR:', entry.kind, cause);
        failureDetails.push({
          status,
          message: `${entry.label}: ${detail}`
        });
      }

      if (failureDetails.length > 0) {
        const rateLimited = failureDetails.find((f) => f.status === 429);
        if (rateLimited) {
          return fail(429, {
            action: 'profile',
            message: rateLimited.message,
            retryAfter: rateLimited.retryAfter
          });
        }
        const primaryStatus = failureDetails[0].status;
        return fail(primaryStatus as any, {
          action: 'profile',
          message: `${failureDetails.map((f) => f.message).join(' · ')} Nenhuma alteração foi aplicada.`
        });
      }
    }

    let updatedMember: any = null;
    try {
      const ybRes = await executePostgresSql(
        `UPDATE public.members
         SET display_name = COALESCE($1, display_name),
             bio = COALESCE($2, bio),
             avatar_id = COALESCE($3, avatar_id),
             banner_id = COALESCE($4, banner_id),
             avatar_crop = COALESCE($5, avatar_crop),
             banner_crop = COALESCE($6, banner_crop)
         WHERE id = $7
         RETURNING id, username, display_name, bio, avatar_id, banner_id, avatar_frame_id, avatar_frame_id AS frame_id, avatar_crop, banner_crop, name_color;`,
        [
          displayName || null,
          bio !== undefined ? bio : null,
          avatarImage?.id || null,
          bannerImage?.id || null,
          avatarCrop ? JSON.stringify(avatarCrop) : null,
          bannerCrop ? JSON.stringify(bannerCrop) : null,
          locals.user.id
        ],
        platform?.env
      );
      if (ybRes && ybRes.rows && ybRes.rows[0]) {
        updatedMember = ybRes.rows[0];
      }
    } catch (ybProblem) {
      console.warn('me_profile_postgres_update_warning', ybProblem);
    }

    if (!updatedMember) {
      return fail(500, {
        action: 'profile',
        message: 'Não foi possível salvar seu perfil. Nenhuma mídia nova foi ativada.'
      });
    }

    if (avatarImage?.id && updatedMember.avatar_id) {
      try {
        await executePostgresSql(
          `UPDATE public."user" SET image = $1, "updatedAt" = NOW() WHERE id = $2;`,
          [`/media/${updatedMember.avatar_id}`, locals.user.id],
          platform?.env
        );
      } catch {
        // Non-fatal mirror sync when auth user table is absent or mocked in unit tests
      }
    }

    // The root layout uses this cache for the header avatar. Evict it before
    // SvelteKit invalidates the page so every mounted layout receives the
    // canonical media id immediately, without polling or a page reload.
    invalidateUserSession(locals.user.id);
    invalidateRecipientContactCache(locals.user.id);
    return { success: true, action: 'profile', member: updatedMember };
  },

  updateSettings: async ({ request, locals, platform }: any) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const blurNsfw = formData.get('blur_nsfw') === 'on';
    const privacyShowAchievements = formData.get('privacy_show_achievements') === 'on';
    const privacyShowCosmetics = formData.get('privacy_show_cosmetics') === 'on';
    const privacyShowFavorites = formData.get('privacy_show_favorites') === 'on';
    const privacyShowReadingHistory = formData.get('privacy_show_reading_history') === 'on';
    const privacyShowScans = formData.get('privacy_show_scans') === 'on';
    const scanMode = String(formData.get('privacy_scan_mode') || 'PRIMARY').toUpperCase();
    const privacyScanMode = ['PRIMARY', 'ALL', 'NONE'].includes(scanMode) ? scanMode : 'PRIMARY';

    try {
      await executePostgresSql(
        `UPDATE public.members
         SET blur_nsfw = $1,
             privacy_show_achievements = $2,
             privacy_show_cosmetics = $3,
             privacy_show_favorites = $4,
             privacy_show_reading_history = $5,
             privacy_show_scans = $6,
             privacy_scan_mode = $7
         WHERE id = $8;`,
        [blurNsfw, privacyShowAchievements, privacyShowCosmetics, privacyShowFavorites, privacyShowReadingHistory, privacyShowScans, privacyScanMode, locals.user.id],
        platform?.env
      );
    } catch (ybErr) {
      console.warn('ME_SETTINGS_POSTGRES_UPDATE_ERROR:', ybErr);
      return fail(500, { error: 'Não foi possível salvar suas preferências. Tente novamente.' });
    }

    invalidateUserSession(locals.user.id);
    return {
      success: true,
      action: 'settings',
      settings: {
        blur_nsfw: blurNsfw,
        privacy_show_achievements: privacyShowAchievements,
        privacy_show_cosmetics: privacyShowCosmetics,
        privacy_show_favorites: privacyShowFavorites,
        privacy_show_reading_history: privacyShowReadingHistory,
        privacy_show_scans: privacyShowScans,
        privacy_scan_mode: privacyScanMode
      }
    };
  },

  markAllNotificationsRead: async ({ locals, platform }: any) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    try {
      await executePostgresSql(
        `UPDATE public.notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL;`,
        [locals.user.id],
        platform?.env
      );
    } catch (err: any) {
      return fail(400, { message: err?.message || 'Falha ao marcar notificações como lidas' });
    }
    invalidateUserSession(locals.user.id);
    return { success: true, action: 'notifications' };
  },

  markNotificationRead: async ({ request, locals, platform }: any) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const id = String(formData.get('id') || '');
    if (!id) return fail(400, { message: 'ID ausente' });
    try {
      await executePostgresSql(
        `UPDATE public.notifications SET read_at = now() WHERE id = $1 AND user_id = $2;`,
        [id, locals.user.id],
        platform?.env
      );
    } catch (err: any) {
      return fail(400, { message: err?.message || 'Falha ao marcar notificação' });
    }
    invalidateUserSession(locals.user.id);
    return { success: true, markedReadId: id };
  },

  deleteNotification: async ({ request, locals, platform }: any) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const id = String(formData.get('id') || '').trim();
    if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      return fail(400, { message: 'ID da notificação inválido' });
    }

    try {
      const delRes = await executePostgresSql<{ id: string }>(
        `DELETE FROM public.notifications WHERE id = $1 AND user_id = $2 RETURNING id;`,
        [id, locals.user.id],
        platform?.env
      );
      if (!delRes?.rows?.length) {
        return fail(404, { message: 'Notificação não encontrada' });
      }
      const unreadRes = await executePostgresSql<{ unread: number }>(
        `SELECT count(*)::int AS unread FROM public.notifications WHERE user_id = $1 AND read_at IS NULL;`,
        [locals.user.id],
        platform?.env
      );
      invalidateUserSession(locals.user.id);
      return {
        success: true,
        action: 'deleteNotification',
        deletedId: id,
        unreadCount: Number(unreadRes?.rows?.[0]?.unread ?? 0)
      };
    } catch (err: any) {
      return fail(400, { message: err?.message || 'Falha ao excluir notificação' });
    }
  },

  clearNotifications: async ({ request, locals, platform }: any) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const mode = String(formData.get('mode') || '').trim().toLowerCase();
    if (mode !== 'read' && mode !== 'unread' && mode !== 'all') {
      return fail(400, { message: 'Modo de limpeza inválido' });
    }

    const whereClause =
      mode === 'read'
        ? 'AND read_at IS NOT NULL'
        : mode === 'unread'
          ? 'AND read_at IS NULL'
          : '';

    try {
      const delRes = await executePostgresSql<{ id: string }>(
        `DELETE FROM public.notifications WHERE user_id = $1 ${whereClause} RETURNING id;`,
        [locals.user.id],
        platform?.env
      );
      const unreadRes = await executePostgresSql<{ unread: number }>(
        `SELECT count(*)::int AS unread FROM public.notifications WHERE user_id = $1 AND read_at IS NULL;`,
        [locals.user.id],
        platform?.env
      );
      invalidateUserSession(locals.user.id);
      return {
        success: true,
        action: 'clearNotifications',
        mode,
        deletedCount: delRes?.rows?.length ?? 0,
        unreadCount: Number(unreadRes?.rows?.[0]?.unread ?? 0)
      };
    } catch (err: any) {
      return fail(400, { message: err?.message || 'Falha ao limpar notificações' });
    }
  },

  updateAvatarCrop: async ({ request, locals, platform }: any) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const crop = normalizeAvatarCrop({ x: formData.get('x'), y: formData.get('y'), zoom: formData.get('zoom') });

    try {
      await executePostgresSql(
        `UPDATE public.members SET avatar_crop = $1 WHERE id = $2;`,
        [JSON.stringify(crop), locals.user.id],
        platform?.env
      );
    } catch (err: any) {
      return fail(400, { message: err?.message || 'Falha ao atualizar enquadramento do avatar' });
    }
    invalidateUserSession(locals.user.id);
    return { success: true, action: 'avatar_crop', crop };
  },

  updateBannerCrop: async ({ request, locals, platform }: any) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const x = parseFloat(formData.get('x') as string) || 50;
    const y = parseFloat(formData.get('y') as string) || 50;
    const zoom = parseFloat(formData.get('zoom') as string) || 1;
    const crop = {
      x: Math.max(0, Math.min(100, x)),
      y: Math.max(0, Math.min(100, y)),
      zoom: Math.max(1, Math.min(3, zoom))
    };

    try {
      await executePostgresSql(
        `UPDATE public.members SET banner_crop = $1 WHERE id = $2;`,
        [JSON.stringify(crop), locals.user.id],
        platform?.env
      );
    } catch (err: any) {
      return fail(400, { message: err?.message || 'Falha ao atualizar enquadramento do banner' });
    }
    invalidateUserSession(locals.user.id);
    return { success: true, action: 'banner_crop', crop };
  }
};
