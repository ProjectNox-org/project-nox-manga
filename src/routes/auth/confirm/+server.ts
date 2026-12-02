import { redirect } from '@sveltejs/kit';
import { executeYugabyteSql } from '$lib/server/yugabyte';
import { verifySessionJwtAny } from '$lib/server/yugabyte-auth';
import { recoveryFingerprint } from '$lib/server/account-security';

export const GET = async ({ url, cookies, platform }: any) => {
  const code = url.searchParams.get('code');
  const token_hash = url.searchParams.get('token_hash') || url.searchParams.get('token');
  const type = url.searchParams.get('type');

  if (code) {
    console.warn(`[AUTH_CONFIRM] mode=code result=failed (legacy code unsupported)`);
    redirect(303, '/entrar?erro=link-expirado');
  }

  // Email-change links must be consumed: hand them to the dedicated consumer,
  // which verifies the purpose-restricted token and applies the new address.
  // Never redirect "successfully" without performing the change.
  if (token_hash && (type === 'email_change' || type === 'email')) {
    redirect(303, `/auth/confirm-email?token=${encodeURIComponent(token_hash)}`);
  }

  if (token_hash && (type === 'signup' || type === 'recovery')) {
    // 1. Authoritative Web Crypto JWT verification for Brevo/Nox recovery & confirm tokens
    const verified = await verifySessionJwtAny(token_hash, platform?.env);
    if (verified && verified.sub && verified.type === type) {
      if (type === 'signup') {
        try {
          await executeYugabyteSql(
            `UPDATE auth.users SET email_confirmed_at = now() WHERE id = $1 AND email_confirmed_at IS NULL;`,
            [verified.sub],
            platform?.env
          );
        } catch (confirmErr) {
          console.warn('[CONFIRM_SIGNUP_SQL_WARN]', confirmErr);
          redirect(303, '/entrar?erro=link-expirado');
        }
        // Confirmation never authenticates by itself: require a normal login
        // (and 2FA when enabled) instead of minting a session here.
        redirect(303, '/entrar?confirmado=1');
      }

      if (type === 'recovery') {
        try {
          const userRes = await executeYugabyteSql(
            `SELECT encrypted_password, updated_at FROM auth.users WHERE id = $1 LIMIT 1;`,
            [verified.sub],
            platform?.env
          );
          if (!userRes.rows || userRes.rows.length === 0) {
            redirect(303, '/entrar?erro=link-expirado');
          }
          const currentFp = recoveryFingerprint(userRes.rows[0]);
          if ((verified as any).fp && currentFp !== (verified as any).fp) {
            // Token was already used or password was already changed!
            redirect(303, '/entrar?erro=link-expirado');
          }
        } catch (recErr: any) {
          if (recErr?.status === 303) throw recErr;
          console.error('[AUTH_RECOVERY_SQL_FAILURE]', recErr);
          // Fail secure: never proceed to reset when SQL check fails
          redirect(303, '/entrar?erro=link-expirado');
        }

        // Hand the purpose-restricted token to /redefinir only. It is never a
        // session cookie and cannot authenticate any protected route.
        const isSecure = url.protocol === 'https:' || !['localhost', '127.0.0.1', 'nox.invalid'].includes(url.hostname);
        cookies.set('nox-recovery-pending', token_hash, {
          path: '/',
          httpOnly: true,
          sameSite: 'lax',
          secure: isSecure,
          maxAge: 3600
        });
        redirect(303, '/redefinir');
      }

      // Email changes are consumed by /auth/confirm-email above; never mint a session.
      redirect(303, '/entrar');
    }

    console.warn(`[AUTH_CONFIRM] mode=otp type=${type} result=failed`);
  }

  redirect(303, '/entrar?erro=link-expirado');
};
