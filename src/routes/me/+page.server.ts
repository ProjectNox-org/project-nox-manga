import { redirect, fail } from '@sveltejs/kit';
import { normalizeAvatarCrop } from '$lib/avatar';
import { storeImage, RateLimitError } from '$lib/server/media';
import { invalidateUserSession } from '$lib/server/session-cache';
import { executeYugabyteSql, withYugabyteTransaction } from '$lib/server/yugabyte';
import { enrichReadingRowsWithCatalog } from '$lib/server/reading-history';
import { CURATED_COSMETIC_ITEMS } from '$lib/cosmetics-catalog';
import { decryptSecret, encryptSecret, generateRecoveryCodes, hashRecoveryCode, listActiveSessions, revokeAllSessions, revokeSession, signEmailChangeToken } from '$lib/server/account-security';
import { generateTotpSecret, totpUri, verifyTotp } from '$lib/server/totp';
import { sendBrevoEmail } from '$lib/server/brevo';
import { validateUsername } from '$lib/usernames';
import QRCode from 'qrcode';
import type { PageServerLoad, Actions } from './$types';

export const load: PageServerLoad = async ({ locals, platform }: any) => {
  if (!locals.user) {
    redirect(303, '/entrar');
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
  let totpEnabled = false;

  try {
    const [
      mRes,
      libRes,
      readRes,
      notifRes,
      achRes,
      mAchRes,
      invRes,
      metricsRes
    ] = await Promise.all([
      executeYugabyteSql(`SELECT * FROM public.members WHERE id = $1 LIMIT 1;`, [locals.user.id], platform?.env),
      executeYugabyteSql(
        `SELECT l.*, row_to_json(w.*) AS works
         FROM public.library l
         JOIN public.works w ON w.id = l.work_id
         WHERE l.user_id = $1 AND w.published = true
         ORDER BY l.updated_at DESC;`,
        [locals.user.id],
        platform?.env
      ),
      executeYugabyteSql(
        `SELECT r.chapter_id, c.work_id, r.page, r.max_page, r.completed_at, r.updated_at,
                c.id AS chapter_catalog_id, c.number AS chapter_number, c.display_number AS chapter_display_number,
                c.canonical_chapter_key, c.chapter_order_key, c.title AS chapter_title,
                c.work_id AS chapter_work_id, c.published_at AS chapter_published_at,
                w.id AS work_catalog_id, w.slug AS work_slug, w.title AS work_title, w.cover_id AS work_cover_id,
                w.kind AS work_kind, w.status AS work_status, w.published AS work_published,
                w.content_rating AS work_content_rating
         FROM public.reading r
         JOIN public.chapters c ON c.id = r.chapter_id
         JOIN public.works w ON w.id = c.work_id AND (w.published = true OR w.published IS NULL)
         WHERE r.user_id = $1
         ORDER BY r.updated_at DESC
         LIMIT 60;`,
        [locals.user.id],
        platform?.env
      ),
      executeYugabyteSql(
        `SELECT * FROM public.notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50;`,
        [locals.user.id],
        platform?.env
      ),
      executeYugabyteSql(`SELECT * FROM public.achievements WHERE retired_at IS NULL ORDER BY order_index ASC;`, [], platform?.env),
      executeYugabyteSql(
        `SELECT ma.achievement_id, ma.unlocked_at
         FROM public.member_achievements ma
         JOIN public.achievements a ON a.id = ma.achievement_id
         WHERE ma.user_id = $1 AND a.retired_at IS NULL;`,
        [locals.user.id],
        platform?.env
      ),
      executeYugabyteSql(
        `SELECT mi.item_id, mi.acquired_at, row_to_json(si.*) AS shop_items
         FROM public.member_inventory mi
         LEFT JOIN public.shop_items si ON si.id = mi.item_id
         WHERE mi.user_id = $1
         ORDER BY mi.acquired_at DESC;`,
        [locals.user.id],
        platform?.env
      ),
      executeYugabyteSql<{ metrics: Record<string, number>; baseline: Record<string, number> | null }>(
        `SELECT public.achievement_metrics($1, r.reset_at) AS metrics,
                r.baseline
         FROM (SELECT 1) AS dummy
         LEFT JOIN public.achievement_user_resets r ON r.user_id = $1;`,
        [locals.user.id],
        platform?.env
      ).catch(() => ({ rows: [{ metrics: {}, baseline: null }] }))
    ]);

    if (mRes.rows && mRes.rows[0]) {
      memberData = mRes.rows[0];
      libraryData = libRes.rows || [];
      historyData = readRes.rows || [];
      notificationsData = notifRes.rows || [];
      allAchievementsData = achRes.rows || [];
      memberAchievementsData = mAchRes.rows || [];
      inventoryData = invRes.rows || [];
      achievementMetrics = metricsRes.rows?.[0]?.metrics || {};
      resetBaseline = metricsRes.rows?.[0]?.baseline || null;
    }
  } catch (ybErr) {
    console.warn('ME_LOAD_YUGABYTE_ERROR', ybErr);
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
    const [activeSessions, totpResult] = await Promise.all([
      listActiveSessions(locals.user.id, platform?.env),
      executeYugabyteSql(`SELECT enabled_at FROM public.member_totp WHERE user_id = $1 LIMIT 1;`, [locals.user.id], platform?.env)
    ]);
    sessions = activeSessions || [];
    totpEnabled = Boolean(totpResult.rows?.[0]?.enabled_at);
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

  const inventory = (inventoryData || []).map((inv: any) => {
    let shopItem = inv.shop_items;
    if (typeof shopItem === 'string') {
      try {
        shopItem = JSON.parse(shopItem);
      } catch {
        shopItem = {};
      }
    }
    const itemId = shopItem?.id ?? inv.item_id;
    const curated = CURATED_COSMETIC_ITEMS.find((item) => item.id === itemId);
    return {
      ...(curated || {}),
      acquired_at: inv.acquired_at,
      id: itemId,
      ...(shopItem || {}),
      style_data: { ...(curated?.style_data || {}), ...(shopItem?.style_data || {}) }
    };
  });
  const equippedTitle = [...inventory, ...CURATED_COSMETIC_ITEMS].find(
    (item: any) => item.id === member?.equipped_title_id || item.name === member?.equipped_title_id
  );
  const equipped_title_name = equippedTitle?.name || null;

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

  const enrichedHistory =
    Array.isArray(historyData) && historyData.length > 0
      ? await enrichReadingRowsWithCatalog(historyData, null, platform?.env)
      : [];

  return {
    member,
    library,
    history: enrichedHistory,
    notifications: notificationsData,
    achievements,
    inventory,
    equipped_title_name,
    sessions,
    totpEnabled,
    currentSessionId: locals.sessionCache?.sessionId || null
  };
};

export const actions: Actions = {
  changeUsername: async ({ request, locals, platform }: any) => {
    if (!locals.user) return fail(401, { action: 'username', error: 'Não autenticado.' });
    const data = await request.formData();
    const currentPassword = String(data.get('currentPassword') || '');
    const validation = validateUsername(String(data.get('newUsername') || ''));

    const password = await executeYugabyteSql(
      `SELECT 1 FROM auth.users WHERE id=$1 AND encrypted_password=crypt($2,encrypted_password)`,
      [locals.user.id, currentPassword],
      platform?.env
    );
    if (!password.rows[0]) return fail(400, { action: 'username', error: 'Senha atual incorreta.' });
    if (!validation.ok) return fail(400, { action: 'username', error: validation.reason });

    const current = await executeYugabyteSql(
      `SELECT username FROM public.members WHERE id=$1 LIMIT 1`,
      [locals.user.id],
      platform?.env
    );
    if (String(current.rows[0]?.username || '').toLowerCase() === validation.username) {
      return fail(400, { action: 'username', error: 'Este já é o seu @usuário.' });
    }

    const recentChange = await executeYugabyteSql(
      `SELECT changed_at FROM public.member_username_history WHERE user_id=$1 AND changed_at > now() - interval '30 days' ORDER BY changed_at DESC LIMIT 1`,
      [locals.user.id],
      platform?.env
    );
    if (recentChange.rows[0]?.changed_at) {
      const nextAllowed = new Date(recentChange.rows[0].changed_at).getTime() + 30 * 24 * 60 * 60 * 1000;
      return fail(400, {
        action: 'username',
        error: `Você poderá alterar seu @usuário novamente em ${new Intl.DateTimeFormat('pt-BR', { dateStyle: 'long' }).format(new Date(nextAllowed))}.`
      });
    }

    const [memberCollision, historyCollision] = await Promise.all([
      executeYugabyteSql(`SELECT id FROM public.members WHERE LOWER(username)=LOWER($1) AND id<>$2 LIMIT 1`, [validation.username, locals.user.id], platform?.env),
      executeYugabyteSql(`SELECT user_id FROM public.member_username_history WHERE old_username=LOWER($1) AND user_id<>$2 LIMIT 1`, [validation.username, locals.user.id], platform?.env)
    ]);
    if (memberCollision.rows[0] || historyCollision.rows[0]) {
      return fail(400, { action: 'username', error: 'Este @usuário já está em uso.' });
    }

    await withYugabyteTransaction(platform?.env, async (client) => {
      await client.query(
        `INSERT INTO public.member_username_history (old_username, user_id) VALUES ($1,$2)
         ON CONFLICT (old_username) DO UPDATE SET user_id=EXCLUDED.user_id, changed_at=now()`,
        [String(current.rows[0]?.username || '').toLowerCase(), locals.user.id]
      );
      await client.query(`UPDATE public.members SET username=$1 WHERE id=$2`, [validation.username, locals.user.id]);
    });
    invalidateUserSession(locals.user.id);
    return { success: true, action: 'username', username: validation.username };
  },
  changePassword: async ({ request, locals, platform }: any) => {
    if (!locals.user) return fail(401, { error: 'Não autenticado.' });
    const data = await request.formData(), current = String(data.get('currentPassword') || ''), password = String(data.get('newPassword') || ''), confirm = String(data.get('confirmPassword') || '');
    if (password.length < 10) return fail(400, { error: 'A nova senha deve ter pelo menos 10 caracteres.' });
    if (password !== confirm) return fail(400, { error: 'A confirmação não confere com a nova senha.' });
    if (password === current) return fail(400, { error: 'A nova senha deve ser diferente da atual.' });
    const result = await executeYugabyteSql(`UPDATE auth.users SET encrypted_password=crypt($3, gen_salt('bf',10)), updated_at=now() WHERE id=$1 AND encrypted_password=crypt($2, encrypted_password)`, [locals.user.id, current, password], platform?.env);
    if (!result.rowCount) return fail(400, { error: 'Senha atual incorreta.' });
    await revokeAllSessions(locals.user.id, undefined, platform?.env);
    invalidateUserSession(locals.user.id);
    return { success: true, message: 'Senha alterada com sucesso.' };
  },
  requestEmailChange: async ({ request, locals, platform, url }: any) => {
    if (!locals.user) return fail(401, { error: 'Não autenticado.' });
    const data = await request.formData(), email = String(data.get('newEmail') || '').trim().toLowerCase(), password = String(data.get('currentPassword') || '');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(400, { error: 'Informe um e-mail válido.' });
    const check = await executeYugabyteSql(`SELECT EXISTS(SELECT 1 FROM auth.users WHERE lower(email)=lower($1)) AS exists, EXISTS(SELECT 1 FROM auth.users WHERE id=$2 AND encrypted_password=crypt($3, encrypted_password)) AS password_ok`, [email, locals.user.id, password], platform?.env);
    if (check.rows[0]?.exists || !check.rows[0]?.password_ok) return fail(400, { error: 'E-mail indisponível ou senha atual incorreta.' });
    const token = await signEmailChangeToken({ userId: locals.user.id, newEmail: email }, platform?.env);
    await sendBrevoEmail({ toEmail: email, subject: '[Project Nox] Confirme seu novo e-mail', htmlContent: `<p>Confirme seu novo e-mail: <a href="${url.origin}/auth/confirm-email?token=${encodeURIComponent(token)}">Confirmar</a></p>`, tags: ['email-change'] });
    return { success: true, message: 'Enviamos uma confirmação para o novo e-mail.' };
  },
  start2fa: async ({ locals, platform }: any) => {
    if (!locals.user) return fail(401, { error: 'Não autenticado.' });
    const secret = generateTotpSecret();
    await executeYugabyteSql(`INSERT INTO public.member_totp (user_id,secret,enabled_at,failed_attempts,locked_until) VALUES ($1,$2,NULL,0,NULL) ON CONFLICT (user_id) DO UPDATE SET secret=EXCLUDED.secret,enabled_at=NULL,failed_attempts=0,locked_until=NULL`, [locals.user.id, encryptSecret(secret, platform?.env)], platform?.env);
    const uri = totpUri({ secret, account: locals.user.email, issuer: 'Project Nox' });
    return { success: true, secret, uri, qrSvg: await QRCode.toString(uri, { type: 'svg', margin: 1, width: 220 }) };
  },
  enable2fa: async ({ request, locals, platform }: any) => {
    if (!locals.user) return fail(401, { error: 'Não autenticado.' });
    const code = String((await request.formData()).get('code') || ''), row = (await executeYugabyteSql(`SELECT secret FROM public.member_totp WHERE user_id=$1 AND enabled_at IS NULL`, [locals.user.id], platform?.env)).rows[0];
    const step = row && verifyTotp(decryptSecret(row.secret, platform?.env), code);
    if (step === null || step === undefined) return fail(400, { error: 'Código inválido.' });
    const codes = generateRecoveryCodes();
    await executeYugabyteSql(`UPDATE public.member_totp SET enabled_at=now(),last_used_step=$2 WHERE user_id=$1`, [locals.user.id, step], platform?.env);
    await executeYugabyteSql(`DELETE FROM public.member_recovery_codes WHERE user_id=$1`, [locals.user.id], platform?.env);
    for (const code of codes) await executeYugabyteSql(`INSERT INTO public.member_recovery_codes(user_id,code_hash) VALUES($1,$2)`, [locals.user.id, hashRecoveryCode(locals.user.id, code)], platform?.env);
    return { success: true, recoveryCodes: codes };
  },
  disable2fa: async ({ request, locals, platform }: any) => {
    if (!locals.user) return fail(401, { error: 'Não autenticado.' });
    const data = await request.formData(), password = String(data.get('currentPassword') || ''), code = String(data.get('code') || '');
    const row = (await executeYugabyteSql(`SELECT t.secret FROM public.member_totp t JOIN auth.users u ON u.id=t.user_id WHERE t.user_id=$1 AND u.encrypted_password=crypt($2,u.encrypted_password)`, [locals.user.id, password], platform?.env)).rows[0];
    if (!row || verifyTotp(decryptSecret(row.secret, platform?.env), code) === null) return fail(400, { error: 'Senha ou código inválido.' });
    await executeYugabyteSql(`DELETE FROM public.member_recovery_codes WHERE user_id=$1`, [locals.user.id], platform?.env);
    await executeYugabyteSql(`DELETE FROM public.member_totp WHERE user_id=$1`, [locals.user.id], platform?.env);
    return { success: true, message: 'Autenticação em duas etapas desativada.' };
  },
  regenerateRecoveryCodes: async ({ request, locals, platform }: any) => {
    if (!locals.user) return fail(401, { error: 'Não autenticado.' });
    const password = String((await request.formData()).get('currentPassword') || '');
    const valid = (await executeYugabyteSql(`SELECT 1 FROM auth.users WHERE id=$1 AND encrypted_password=crypt($2,encrypted_password)`, [locals.user.id, password], platform?.env)).rows[0];
    if (!valid) return fail(400, { error: 'Senha atual incorreta.' });
    const codes = generateRecoveryCodes();
    await executeYugabyteSql(`DELETE FROM public.member_recovery_codes WHERE user_id=$1`, [locals.user.id], platform?.env);
    for (const code of codes) await executeYugabyteSql(`INSERT INTO public.member_recovery_codes(user_id,code_hash) VALUES($1,$2)`, [locals.user.id, hashRecoveryCode(locals.user.id, code)], platform?.env);
    return { success: true, recoveryCodes: codes };
  },
  revokeSession: async ({ request, locals, platform }: any) => {
    if (!locals.user) return fail(401, { error: 'Não autenticado.' });
    const id = String((await request.formData()).get('sessionId') || '');
    if (!id) return fail(400, { error: 'Sessão inválida.' });
    await revokeSession(locals.user.id, id, platform?.env);
    invalidateUserSession(locals.user.id);
    return { success: true };
  },
  revokeOtherSessions: async ({ locals, platform }: any) => {
    if (!locals.user) return fail(401, { error: 'Não autenticado.' });
    const currentSessionId = locals.sessionCache?.sessionId;
    if (!currentSessionId) return fail(400, { error: 'Não foi possível determinar a sessão atual.' });
    await revokeAllSessions(locals.user.id, currentSessionId, platform?.env);
    invalidateUserSession(locals.user.id);
    return { success: true };
  },
  updateProfile: async ({ request, locals, platform }: { request: Request; locals: App.Locals; platform?: any }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const displayName = (formData.get('display_name') as string)?.trim();
    const bio = (formData.get('bio') as string)?.trim() ?? '';

    if (!displayName || displayName.length < 2 || displayName.length > 50) {
      return fail(400, { message: 'O nome de exibição deve ter entre 2 e 50 caracteres.' });
    }

    if (bio.length > 500) {
      return fail(400, { message: 'A biografia não pode exceder 500 caracteres.' });
    }

    // Media selected in the editor is intentionally not activated by the crop
    // modal. Store every pending asset first, then commit the complete profile
    // in one member update. A failed second upload therefore leaves the
    // canonical avatar/banner and profile fields untouched.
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
    try {
      if (isPendingImage(avatarFile)) {
        const upload = new FormData();
        upload.append('file', avatarFile, (avatarFile as File).name || 'avatar');
        avatarImage = await storeImage(upload, locals.user.id, 'avatar');
      }
      if (isPendingImage(bannerFile)) {
        const upload = new FormData();
        upload.append('file', bannerFile, (bannerFile as File).name || 'banner');
        bannerImage = await storeImage(upload, locals.user.id, 'banner');
      }
    } catch (cause) {
      if (cause instanceof RateLimitError) {
        return fail(429, {
          message: `Canal em espera. Tente novamente em ${cause.retryAfter}s.`,
          retryAfter: cause.retryAfter
        });
      }
      console.error('ME_PROFILE_MEDIA_STAGE_ERROR:', cause);
      return fail(502, { message: 'Não foi possível preparar a mídia. Nenhuma alteração foi aplicada.' });
    }

    const update: Record<string, unknown> = {
      display_name: displayName,
      bio
    };
    if (avatarImage) update.avatar_id = avatarImage.id;
    if (bannerImage) update.banner_id = bannerImage.id;
    if (avatarCrop) update.avatar_crop = avatarCrop;
    if (bannerCrop) update.banner_crop = bannerCrop;

    let updatedMember: any = null;
    try {
      const ybRes = await executeYugabyteSql(
        `UPDATE public.members
         SET display_name = COALESCE($1, display_name),
             bio = COALESCE($2, bio),
             avatar_id = COALESCE($3, avatar_id),
             banner_id = COALESCE($4, banner_id),
             avatar_crop = COALESCE($5, avatar_crop),
             banner_crop = COALESCE($6, banner_crop)
         WHERE id = $7
         RETURNING id, username, display_name, bio, avatar_id, banner_id, avatar_frame_id, avatar_crop, banner_crop, name_color;`,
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
      console.warn('me_profile_yugabyte_update_warning', ybProblem);
    }

    if (!updatedMember) {
      return fail(500, { message: 'Não foi possível salvar seu perfil. Nenhuma mídia nova foi ativada.' });
    }

    // The root layout uses this cache for the header avatar. Evict it before
    // SvelteKit invalidates the page so every mounted layout receives the
    // canonical media id immediately, without polling or a page reload.
    invalidateUserSession(locals.user.id);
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
      await executeYugabyteSql(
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
      console.warn('ME_SETTINGS_YUGABYTE_UPDATE_ERROR:', ybErr);
      return fail(500, { error: 'Não foi possível salvar suas preferências. Tente novamente.' });
    }

    invalidateUserSession(locals.user.id);
    return { success: true, action: 'settings' };
  },

  markAllNotificationsRead: async ({ locals, platform }: any) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    try {
      await executeYugabyteSql(
        `UPDATE public.notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL;`,
        [locals.user.id],
        platform?.env
      );
    } catch (err: any) {
      return fail(400, { message: err?.message || 'Falha ao marcar notificações como lidas' });
    }
    return { success: true, action: 'notifications' };
  },

  markNotificationRead: async ({ request, locals, platform }: any) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const id = String(formData.get('id') || '');
    if (!id) return fail(400, { message: 'ID ausente' });
    try {
      await executeYugabyteSql(
        `UPDATE public.notifications SET read_at = now() WHERE id = $1 AND user_id = $2;`,
        [id, locals.user.id],
        platform?.env
      );
    } catch (err: any) {
      return fail(400, { message: err?.message || 'Falha ao marcar notificação' });
    }
    return { success: true, markedReadId: id };
  },

  updateAvatarCrop: async ({ request, locals, platform }: any) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const crop = normalizeAvatarCrop({ x: formData.get('x'), y: formData.get('y'), zoom: formData.get('zoom') });

    try {
      await executeYugabyteSql(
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
      await executeYugabyteSql(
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
