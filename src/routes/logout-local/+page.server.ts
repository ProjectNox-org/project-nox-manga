import { fail } from '@sveltejs/kit';
import { clearAllAuthCookies } from '$lib/server/postgres-auth';

/**
 * Local-only escape hatch for a user whose session cannot be validated because
 * the database is unavailable. It never touches the database and therefore
 * never revokes the server-side session; the UI must say so explicitly.
 * When the database is available, only the normal logout (which revokes) is
 * accepted.
 */
export const load = async ({ locals }: any) => ({
  serviceAvailable: locals.authState !== 'AUTH_ERROR',
  isAuthenticated: Boolean(locals.user)
});

export const actions = {
  default: async ({ locals, cookies }: any) => {
    if (locals.authState !== 'AUTH_ERROR') {
      return fail(409, {
        error:
          'O serviço está disponível. Use o logout normal para revogar a sessão no servidor.'
      });
    }
    clearAllAuthCookies(cookies);
    cookies.delete('nox-recovery-pending', { path: '/' });
    cookies.delete('nox-2fa-pending', { path: '/' });
    return { localLogout: true };
  }
};
