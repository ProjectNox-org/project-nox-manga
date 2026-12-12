import { fail, redirect } from '@sveltejs/kit';
import { dev } from '$app/environment';
import { z } from 'zod';
import { claimInvite } from '$lib/server/invites';
import { createNotification } from '$lib/server/notifications';
import {
  authenticateWithPostgres,
  parseLoginIdentifier,
  registerWithPostgres,
  resolveCanonicalLoginTarget,
  setAuthCookie,
  getAuthSecret,
  signSessionJwt,
  verifySessionJwtAny
} from '$lib/server/postgres-auth';
import { createSessionRow, decryptSecret, hashRecoveryCode, recoveryFingerprint, RECOVERY_FP_SQL } from '$lib/server/account-security';
import { verifyTotp } from '$lib/server/totp';
import { executePostgresSql, withPostgresTransaction } from '$lib/server/postgres';
import { sendTransactionalEmail } from '$lib/server/email-service';
import { generateEmailHtml } from '$lib/server/email-templates';
import { formatRecipientGreetingName } from '$lib/server/recipient-identity';
import { TERMS_VERSION, PRIVACY_VERSION } from '$lib/legal';
import { invalidateUserSession } from '$lib/server/session-cache';
import { checkAuthRateLimit } from '$lib/server/auth-rate-limit';
import { checkAuthAttemptAbuse, checkCanonicalAuthSubjectAbuse } from '$lib/server/auth-abuse-limit';
import { validateUsername } from '$lib/usernames';

const DEFAULT_SITE_ORIGIN = 'https://projectnox.org';

function authOrigin(url: URL): string {
  // Keep local development/tests on their own origin, but ensure production
  // auth callbacks never point at an obsolete/custom hostname.
  if (['localhost', '127.0.0.1', 'nox.invalid'].includes(url.hostname)) return url.origin;
  return DEFAULT_SITE_ORIGIN;
}

function isSecureRequest(url: URL): boolean {
  return url.protocol === 'https:' || !['localhost', '127.0.0.1', '::1', '[::1]'].includes(url.hostname);
}

function resolveClientIp(request: Request): string | null {
  const cf = request.headers.get('cf-connecting-ip')?.trim();
  if (cf && cf.length <= 64 && !/[\s,]/.test(cf)) return cf;
  const realIp = request.headers.get('x-real-ip')?.trim();
  if (realIp && realIp.length <= 64 && !/[\s,]/.test(realIp)) return realIp;
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first && first.length <= 64 && !/\s/.test(first)) return first;
  }
  return null;
}

function isUnconfirmedEmailError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const details = error as { code?: unknown; status?: unknown; message?: unknown };
  if (details.code === 'email_not_confirmed') return true;
  return details.status === 400 && typeof details.message === 'string' &&
    /^email not confirmed$/i.test(details.message.trim());
}

function resolveSafeNext(url: URL): string {
  const raw = url.searchParams.get('next');
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) {
    return '/biblioteca';
  }
  return raw;
}

export const load = ({ params, url, cookies }: any) => ({
  mode: params.auth,
  pending2fa: Boolean(cookies.get('nox-2fa-pending')),
  error:
    params.auth === 'entrar' && url.searchParams.get('erro') === 'link-expirado'
      ? 'Este link é inválido, já foi utilizado ou expirou. Solicite um novo link e abra o e-mail mais recente.'
      : '',
  notice:
    params.auth === 'entrar' && url.searchParams.get('confirmado') === '1'
      ? 'E-mail confirmado com sucesso! Agora você pode entrar com seu e-mail ou @usuário.'
      : ''
});
export const actions = {
  default: async ({ request, locals, params, url, platform, cookies, getClientAddress }: any) => {
    const f = await request.formData(),
      mode = params.auth;
    const email = String(f.get('email') || '').trim(),
      password = String(f.get('password') || ''),
      intent = String(f.get('intent') || '');
    const redirectOrigin = authOrigin(url);
    const isLocalBrowserDev =
      dev &&
      ['localhost', '127.0.0.1'].includes(url.hostname) &&
      !request.headers.get('cf-connecting-ip');

    const authRate = async (rateMode: string, subject: string) => {
      const env = isLocalBrowserDev ? undefined : platform?.env;
      const edge = await checkAuthRateLimit(request, env, rateMode, subject);
      if (edge !== 'allow' || isLocalBrowserDev || env?.AUTH_ORIGIN_RATE_LIMIT) return edge;
      // Node/VPS has no Cloudflare limiter bindings: persistent SQL buckets are the app-layer brake.
      const sql = await checkAuthAttemptAbuse({ event: { request, getClientAddress }, env, mode: rateMode, subject });
      return sql === 'allowed' ? 'allow' : sql;
    };

    if (intent === 'verify_2fa') {
      const pending = cookies.get('nox-2fa-pending');
      if (!pending) return fail(400, { message: 'A confirmação em duas etapas expirou. Entre novamente.' });
      const payload = await (await import('$lib/server/postgres-auth')).verifySessionJwt(pending, getAuthSecret(platform?.env));
      if (!payload || (payload as any).type !== '2fa') return fail(400, { message: 'A confirmação em duas etapas expirou. Entre novamente.' });
      const twoFaRate = await authRate('verify_2fa', String(payload.sub || ''));
      if (twoFaRate === 'limited') {
        return fail(429, { message: 'Muitas tentativas. Aguarde um pouco e tente novamente.' });
      }
      if (twoFaRate === 'unavailable') {
        return fail(503, { message: 'Não foi possível verificar a solicitação. Tente novamente mais tarde.' });
      }
      const totp = (await executePostgresSql(`SELECT * FROM public.member_totp WHERE user_id=$1 AND enabled_at IS NOT NULL`, [payload.sub], platform?.env)).rows[0];
      if (!totp || (totp.locked_until && new Date(totp.locked_until) > new Date())) return fail(400, { message: 'Autenticação em duas etapas bloqueada temporariamente.' });
      const code = String(f.get('code') || '');
      let step = null;
      try { step = verifyTotp(decryptSecret(totp.secret, platform?.env), code, { lastUsedStep: totp.last_used_step }); } catch { /* malformed stored secret */ }
      // Consume the TOTP step atomically so a replayed code cannot mint twice.
      if (step !== null) {
        const claimed = await executePostgresSql(
          `UPDATE public.member_totp SET last_used_step=$2, failed_attempts=0, locked_until=NULL
           WHERE user_id=$1 AND (last_used_step IS NULL OR last_used_step < $2) RETURNING user_id`,
          [payload.sub, step],
          platform?.env
        );
        if (!claimed.rows?.[0]) step = null;
      }
      let recovery = false;
      if (step === null && code) {
        const claimed = await executePostgresSql(
          `UPDATE public.member_recovery_codes SET used_at=now()
           WHERE user_id=$1 AND code_hash=$2 AND used_at IS NULL RETURNING code_hash`,
          [payload.sub, hashRecoveryCode(payload.sub, code)],
          platform?.env
        );
        recovery = Boolean(claimed.rows?.[0]);
        if (recovery) {
          await executePostgresSql(
            `UPDATE public.member_totp SET failed_attempts=0, locked_until=NULL WHERE user_id=$1`,
            [payload.sub],
            platform?.env
          );
        }
      }
      if (step === null && !recovery) {
        await executePostgresSql(`UPDATE public.member_totp SET failed_attempts=failed_attempts+1, locked_until=CASE WHEN failed_attempts+1 >= 5 THEN now()+interval '15 minutes' ELSE locked_until END WHERE user_id=$1`, [payload.sub], platform?.env);
        return fail(400, { message: 'Código inválido.' });
      }
      const user = (await executePostgresSql(`SELECT id,email,raw_user_meta_data,email_confirmed_at FROM auth.users WHERE id=$1`, [payload.sub], platform?.env)).rows[0];
      if (!user) return fail(400, { message: 'A confirmação em duas etapas expirou. Entre novamente.' });
      const now = Math.floor(Date.now()/1000), exp = now + 60 * 60 * 24 * 30, sessionId = crypto.randomUUID();
      const token = await signSessionJwt({ aud:'authenticated', sub:user.id, email:user.email, role:'authenticated', exp, iat:now, session_id:sessionId, token_use:'session' }, getAuthSecret(platform?.env));
      const freshSession = { access_token:token, refresh_token:crypto.randomUUID(), token_type:'bearer', expires_in:exp-now, expires_at:exp, session_id:sessionId, user:{ id:user.id, email:user.email, role:'authenticated', email_confirmed_at:user.email_confirmed_at } };
      try {
        await createSessionRow(user.id, sessionId, exp, request.headers.get('user-agent'), resolveClientIp(request), platform?.env);
      } catch {
        return fail(503, { message: 'Não foi possível iniciar sua sessão agora. Tente novamente em instantes.' });
      }
      setAuthCookie(cookies, freshSession, isSecureRequest(url));
      cookies.delete('nox-2fa-pending', { path:'/' }); redirect(303, resolveSafeNext(url));
    }

    const parsedLogin = mode === 'entrar' ? parseLoginIdentifier(email) : null;
    const rateSubject = mode === 'entrar' && parsedLogin ? parsedLogin.rateSubject || email : email;
    const rateDecision = await authRate(mode, rateSubject);
    if (rateDecision === 'limited') {
      return fail(429, { message: 'Muitas tentativas. Aguarde um pouco e tente novamente.' });
    }
    if (rateDecision === 'unavailable') {
      return fail(503, { message: 'Não foi possível verificar a solicitação. Tente novamente mais tarde.' });
    }

    if ((mode === 'cadastrar' || mode === 'entrar') && intent === 'resend_confirmation') {
      const parsedResend = parseLoginIdentifier(email);
      if (parsedResend.kind === 'invalid') {
        return fail(400, { message: 'Informe um e-mail ou @usuário válido para reenviar a confirmação.' });
      }
      try {
        const resendQuerySql =
          parsedResend.kind === 'email'
            ? `SELECT u.id, u.email, u.email_confirmed_at,
                      NULLIF(BTRIM(m.display_name), '') AS display_name,
                      NULLIF(LTRIM(BTRIM(m.username), '@'), '') AS username,
                      NULLIF(BTRIM(u.raw_user_meta_data->>'display_name'), '') AS meta_display_name,
                      NULLIF(LTRIM(BTRIM(u.raw_user_meta_data->>'username'), '@'), '') AS meta_username
               FROM auth.users u
               LEFT JOIN public.members m ON m.id = u.id
               WHERE LOWER(u.email) = LOWER($1)
               LIMIT 1;`
            : `SELECT u.id, u.email, u.email_confirmed_at,
                      NULLIF(BTRIM(m.display_name), '') AS display_name,
                      NULLIF(LTRIM(BTRIM(m.username), '@'), '') AS username,
                      NULLIF(BTRIM(u.raw_user_meta_data->>'display_name'), '') AS meta_display_name,
                      NULLIF(LTRIM(BTRIM(u.raw_user_meta_data->>'username'), '@'), '') AS meta_username
               FROM public.members m
               JOIN auth.users u ON u.id = m.id
               WHERE LOWER(m.username) = LOWER($1)
               LIMIT 1;`;
        const resendParam = parsedResend.kind === 'email' ? parsedResend.email : parsedResend.handle;
        const userRes = await executePostgresSql(
          resendQuerySql,
          [resendParam],
          platform?.env
        );
        if (userRes.rows && userRes.rows[0]) {
          const targetUser = userRes.rows[0];
          if (targetUser.email_confirmed_at) {
            return {
              success: true,
              resend: true,
              unconfirmed: false,
              email,
              message: 'Se houver uma conta pendente de confirmação com este e-mail, enviaremos um novo link de verificação.'
            };
          }

          const secret = getAuthSecret(platform?.env);
          const nowSec = Math.floor(Date.now() / 1000);
          const confirmToken = await signSessionJwt(
            {
              sub: targetUser.id,
              email: targetUser.email,
              type: 'signup',
              exp: nowSec + 86400 // 24 hours
            },
            secret
          );
          const confirmUrl = `${redirectOrigin}/auth/confirm?token_hash=${confirmToken}&type=signup`;
          const recipientName = formatRecipientGreetingName({
            displayName: targetUser.display_name,
            username: targetUser.username,
            metaDisplayName: targetUser.meta_display_name,
            metaUsername: targetUser.meta_username
          });
          const { subject, html, text } = generateEmailHtml({
            type: 'AUTH_CONFIRMATION',
            title: 'Reenvio de confirmação de conta',
            body: 'Você solicitou um novo link para confirmar sua conta no Project Nox. O link é válido por 24 horas.',
            deepLink: confirmUrl,
            recipientName,
            ctaLabel: 'Confirmar Minha Conta',
            securityNotice: 'Se você não solicitou este e-mail, ignore esta mensagem.'
          });
          const mailRes = await sendTransactionalEmail({
            eventType: 'AUTH_CONFIRMATION',
            toEmail: targetUser.email,
            toName: recipientName,
            subject,
            htmlContent: html,
            textContent: text,
            tags: ['email-confirmation'],
            expiresAt: (nowSec + 86400) * 1000,
            platformEnv: platform?.env
          });

          if (mailRes && !mailRes.success) {
            console.error('[AUTH_RESEND_MAIL_FAILED]', { status: mailRes.status, rateLimited: Boolean(mailRes.isRateLimit) });
            return fail(mailRes.isRateLimit ? 429 : 503, {
              unconfirmed: mode === 'entrar',
              email,
              message: 'Não foi possível enviar o e-mail de confirmação agora. Tente novamente em instantes.'
            });
          }

          return {
            success: true,
            resend: true,
            unconfirmed: mode === 'entrar',
            email,
            message: 'Enviamos uma nova confirmação para o seu e-mail. Abra o e-mail mais recente.'
          };
        }
      } catch (ybErr: any) {
        console.warn('[AUTH_RESEND_POSTGRES_WARN]', ybErr?.code || ybErr?.name || 'db_error');
        return fail(503, {
          unconfirmed: mode === 'entrar',
          email,
          message: 'Não foi possível processar o reenvio agora. Tente novamente em instantes.'
        });
      }

      return {
        success: true,
        resend: true,
        unconfirmed: false,
        email,
        message: 'Se houver uma conta pendente de confirmação com este e-mail, enviaremos um novo link de verificação.'
      };
    }
    if (mode === 'entrar') {
      if (!parsedLogin || parsedLogin.kind === 'invalid') {
        return fail(400, { message: 'E-mail, @usuário ou senha incorretos.' });
      }
      if (!password) {
        return fail(400, { message: 'Informe sua senha para entrar.' });
      }
      if (password.length > 128) {
        return fail(400, { message: 'A senha pode ter até 128 caracteres.' });
      }

      const canonicalTarget = await resolveCanonicalLoginTarget(email, platform?.env);
      if (canonicalTarget && !isLocalBrowserDev && !platform?.env?.AUTH_ORIGIN_RATE_LIMIT) {
        const canonicalAbuse = await checkCanonicalAuthSubjectAbuse({
          event: { request, getClientAddress },
          env: platform?.env,
          mode,
          canonicalId: canonicalTarget.userId
        });
        if (canonicalAbuse === 'limited') {
          return fail(429, { message: 'Muitas tentativas. Aguarde um pouco e tente novamente.' });
        }
        if (canonicalAbuse === 'unavailable') {
          return fail(503, { message: 'Não foi possível verificar a solicitação. Tente novamente mais tarde.' });
        }
      }
    } else if (mode === 'cadastrar' || mode === 'recuperar') {
      if (!z.email().safeParse(email).success) {
        return fail(400, { message: 'Informe um e-mail válido.' });
      }
    }

    if (mode === 'cadastrar' || mode === 'redefinir') {
      if (password.length < 10) {
        return fail(400, { message: 'Use uma senha com pelo menos 10 caracteres.' });
      }
      if (password.length > 128) {
        return fail(400, { message: 'A senha pode ter até 128 caracteres.' });
      }
    }

    if (mode === 'entrar') {
      let authSuccess = false;
      let authError: any = null;

      // 1. Authoritative direct YugabyteDB authentication (email or @handle)
      const ybResult = await authenticateWithPostgres(email, password, platform?.env);
       if (ybResult.success && ybResult.session) {
         const twoFactor = (await executePostgresSql(`SELECT 1 FROM public.member_totp WHERE user_id=$1 AND enabled_at IS NOT NULL LIMIT 1`, [ybResult.session.user.id], platform?.env)).rows[0];
         const isSecure = isSecureRequest(url);
         if (twoFactor) {
           const now = Math.floor(Date.now() / 1000);
           cookies.set('nox-2fa-pending', await signSessionJwt({ sub: ybResult.session.user.id, type: '2fa', exp: now + 300 }, getAuthSecret(platform?.env)), { path:'/', httpOnly:true, sameSite:'lax', secure: isSecure, maxAge:300 });
           return { success: true, step: '2fa' };
         }
         authSuccess = true;
         try {
           await createSessionRow(ybResult.session.user.id, ybResult.session.session_id!, ybResult.session.expires_at, request.headers.get('user-agent'), resolveClientIp(request), platform?.env);
         } catch {
           return fail(503, { message: 'Não foi possível iniciar sua sessão agora. Tente novamente em instantes.' });
         }
         setAuthCookie(cookies, ybResult.session, isSecure);
        locals.user = ybResult.session.user as any;
        locals.role = ybResult.session.user.role || 'USER';
      } else if (ybResult.error?.unconfirmed || isUnconfirmedEmailError(ybResult.error)) {
        return fail(400, {
          message: 'Verifique seu e-mail para continuar.',
          unconfirmed: true,
          email: parsedLogin?.rateSubject || email
        });
      } else {
        authError = ybResult.error;
      }



      if (!authSuccess) {
        return fail(authError?.status && authError.status >= 500 ? 503 : 400, {
          message: authError?.message || 'E-mail, @usuário ou senha incorretos.'
        });
      }

      try {
        if (platform?.env) {
          await claimInvite(locals, platform.env);
        } else {
          await claimInvite(locals);
        }
      } catch {
        // Non-fatal
      }
      redirect(303, resolveSafeNext(url));
    }
    if (mode === 'cadastrar') {
      const displayName = String(f.get('displayName') || f.get('display_name') || '').trim();
      const rawUsername = String(f.get('username') || '').trim().replace(/^@/, '').toLowerCase();
      const emailConfirm = String(f.get('emailConfirm') ?? f.get('email_confirm') ?? '').trim().toLowerCase();
      const passwordConfirm = String(f.get('passwordConfirm') ?? f.get('password_confirm') ?? '');

      if (!displayName || displayName.length < 2 || displayName.length > 50) {
        return fail(400, { message: 'Informe um nome de exibição entre 2 e 50 caracteres.' });
      }
      if (!rawUsername) {
        return fail(400, { message: 'Informe um @handle para criar sua conta.' });
      }
      const handleValidation = validateUsername(rawUsername);
      if (!handleValidation.ok) {
        return fail(400, { message: handleValidation.reason });
      }
      if (!emailConfirm || email.toLowerCase() !== emailConfirm) {
        return fail(400, { message: 'Os dois campos de e-mail precisam ser iguais.' });
      }
      if (!passwordConfirm || password !== passwordConfirm) {
        return fail(400, { message: 'As duas senhas digitadas precisam ser iguais.' });
      }
      const rawAcceptTerms = String(f.get('acceptTerms') ?? f.get('accept_terms') ?? '').trim().toLowerCase();
      if (!['on', 'true', '1', 'yes', 'sim'].includes(rawAcceptTerms)) {
        return fail(400, { message: 'Você precisa aceitar os Termos de Uso para criar sua conta.' });
      }

      // 1. Authoritative direct YugabyteDB registration
      const registrationData = { username: handleValidation.username };
      const ybReg = await registerWithPostgres(email, password, registrationData.username, displayName, platform?.env, {
        termsVersion: TERMS_VERSION,
        privacyVersion: PRIVACY_VERSION
      });
      if (ybReg.success && ybReg.user) {
        try {
          const secret = getAuthSecret(platform?.env);
          const nowSec = Math.floor(Date.now() / 1000);
          const confirmToken = await signSessionJwt(
            {
              sub: ybReg.user.id,
              email: ybReg.user.email,
              type: 'signup',
              exp: nowSec + 86400 // 24 hours
            },
            secret
          );
          // Standard confirmation callback target (contract: emailRedirectTo: `${redirectOrigin}/auth/confirm`)
          const confirmUrl = `${redirectOrigin}/auth/confirm?token_hash=${confirmToken}&type=signup`;
          const recipientName = formatRecipientGreetingName({
            displayName,
            username: rawUsername
          });
          const { subject, html, text } = generateEmailHtml({
            type: 'AUTH_CONFIRMATION',
            title: 'Bem-vindo ao Project Nox!',
            body: 'Obrigado por se cadastrar. Confirme seu e-mail para ativar sua conta e acessar todas as obras e recursos.',
            deepLink: confirmUrl,
            recipientName,
            ctaLabel: 'Confirmar Minha Conta',
            securityNotice: 'O link expira em 24 horas. Se você não criou esta conta, ignore esta mensagem.'
          });
          const mailRes = await sendTransactionalEmail({
            eventType: 'AUTH_CONFIRMATION',
            toEmail: ybReg.user.email,
            toName: recipientName,
            subject,
            htmlContent: html,
            textContent: text,
            tags: ['email-confirmation'],
            expiresAt: (nowSec + 86400) * 1000,
            platformEnv: platform?.env
          });
          if (mailRes && !mailRes.success) {
            console.error('[SIGNUP_EMAIL_FAILED]', { status: mailRes.status, rateLimited: Boolean(mailRes.isRateLimit) });
            return {
              success: true,
              emailWarning: true,
              message: 'Sua conta foi criada, mas não foi possível enviar o e-mail de confirmação agora. Use "Reenviar confirmação" em alguns instantes.'
            };
          }
        } catch (mailErr: any) {
          console.warn('[SIGNUP_EMAIL_WARN]', mailErr?.name || 'mail_err');
        }
        return { success: true, message: 'Confira seu e-mail e abra o link para confirmar sua conta.' };
      }
      return fail(400, {
        message: ybReg.error?.message || 'Não foi possível cadastrar no momento. Tente novamente mais tarde.'
      });
    }
    if (mode === 'recuperar') {
      try {
        const userRes = await executePostgresSql(
          `SELECT u.id, u.email, u.encrypted_password, u.updated_at,
                  NULLIF(BTRIM(m.display_name), '') AS display_name,
                  NULLIF(LTRIM(BTRIM(m.username), '@'), '') AS username,
                  NULLIF(BTRIM(u.raw_user_meta_data->>'display_name'), '') AS meta_display_name,
                  NULLIF(LTRIM(BTRIM(u.raw_user_meta_data->>'username'), '@'), '') AS meta_username
           FROM auth.users u
           LEFT JOIN public.members m ON m.id = u.id
           WHERE LOWER(u.email) = LOWER($1)
           LIMIT 1;`,
          [email],
          platform?.env
        );
        if (userRes.rows && userRes.rows[0]) {
          const targetUser = userRes.rows[0];
          const secret = getAuthSecret(platform?.env);
          const nowSec = Math.floor(Date.now() / 1000);
          const fp = recoveryFingerprint(targetUser);
          const recoveryToken = await signSessionJwt(
            {
              sub: targetUser.id,
              email: targetUser.email,
              type: 'recovery',
              fp,
              exp: nowSec + 3600 // 1 hour expiration
            },
            secret
          );
          const recoveryUrl = `${redirectOrigin}/auth/confirm?token_hash=${recoveryToken}&type=recovery`;
          const recipientName = formatRecipientGreetingName({
            displayName: targetUser.display_name,
            username: targetUser.username,
            metaDisplayName: targetUser.meta_display_name,
            metaUsername: targetUser.meta_username
          });
          const { subject, html, text } = generateEmailHtml({
            type: 'AUTH_RECOVERY',
            title: 'Recuperação de Senha',
            body: 'Recebemos uma solicitação para redefinir a senha da sua conta Project Nox.',
            deepLink: recoveryUrl,
            recipientName,
            ctaLabel: 'Redefinir Minha Senha',
            securityNotice: 'Se você não solicitou a recuperação, pode ignorar esta mensagem com segurança. O link expira em 1 hora.'
          });
          await sendTransactionalEmail({
            eventType: 'AUTH_RECOVERY',
            toEmail: targetUser.email,
            toName: recipientName,
            subject,
            htmlContent: html,
            textContent: text,
            tags: ['password-recovery'],
            expiresAt: (nowSec + 3600) * 1000,
            platformEnv: platform?.env
          });
        }
      } catch (ybRecErr) {
        console.warn('[AUTH_RECOVERY_POSTGRES_WARN]', ybRecErr);
      }



      return {
        success: true,
        message: 'Se houver uma conta com esse e-mail, você receberá um link de recuperação.'
      };
    }
    if (mode === 'redefinir') {
      const passwordConfirm = String(f.get('passwordConfirm') ?? f.get('password_confirm') ?? '');
      if (!passwordConfirm || password !== passwordConfirm) {
        return fail(400, { message: 'As duas senhas digitadas precisam ser iguais.' });
      }
      const recoveryCookie = cookies.get('nox-recovery-pending');
      if (!recoveryCookie) return fail(401, { message: 'Abra o link de recuperação enviado para seu e-mail.' });
      const payload = await verifySessionJwtAny(recoveryCookie, platform?.env);
      if (!payload || payload.type !== 'recovery' || !payload.sub) {
        cookies.delete('nox-recovery-pending', { path: '/' });
        return fail(400, { message: 'Este link de recuperação é inválido ou expirou. Solicite um novo.' });
      }

      let outcome: 'ok' | 'expired';
      try {
        outcome = await withPostgresTransaction(platform?.env, async (client) => {
          const fp = String((payload as any).fp || '');
          if (!fp) return 'expired';
          const updated = await client.query(
            `UPDATE auth.users
             SET encrypted_password = crypt($2, gen_salt('bf', 10)),
                 email_confirmed_at = COALESCE(email_confirmed_at, now()),
                 updated_at = now()
             WHERE id = $1 AND ${RECOVERY_FP_SQL} = $3`,
            [payload.sub, password, fp]
          );
          if (updated.rowCount !== 1) return 'expired';
          // Password change revokes every existing session in the same transaction.
          await client.query(`UPDATE public.member_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [payload.sub]);
          return 'ok';
        });
      } catch (ybErr) {
        console.error('[POSTGRES_PASSWORD_UPDATE_ERROR]', ybErr);
        return fail(503, { message: 'Não foi possível alterar a senha agora. Tente novamente em instantes.' });
      }

      cookies.delete('nox-recovery-pending', { path: '/' });
      if (outcome !== 'ok') {
        return fail(400, { message: 'Este link de recuperação já foi utilizado ou expirou. Solicite um novo.' });
      }

      invalidateUserSession(payload.sub);

      // Disparar notificação de segurança e e-mail transacional de senha alterada
      try {
        await createNotification(
          {
            recipientUserId: payload.sub,
            type: 'SECURITY_PASSWORD_CHANGED',
            title: 'Senha alterada com sucesso',
            body: 'A senha da sua conta Project Nox foi alterada com sucesso. Se você realizou esta alteração, nenhuma ação é necessária. Caso não reconheça, redefina sua senha imediatamente.',
            deepLink: '/perfil?tab=security',
            priority: 'URGENT',
            platform
          },
          platform
        );
      } catch (notifErr) {
        console.warn('[AUTH] Falha ao disparar notificação de segurança de senha:', notifErr);
      }

      return { success: true, message: 'Senha alterada. Entre novamente com sua nova senha e confirme o segundo fator, se ativado.' };
    }
    return fail(400, { message: 'Operação inválida.' });
  }
};
