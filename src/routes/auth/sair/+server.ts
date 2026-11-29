import { redirect } from '@sveltejs/kit';
import { clearAllAuthCookies } from '$lib/server/yugabyte-auth';
import { invalidateUserSession } from '$lib/server/session-cache';
import { revokeSession } from '$lib/server/account-security';

async function signOut(locals: any, cookies: any, platform: any) {
  const userId = locals.user?.id;
  const sessionId = locals.sessionCache?.sessionId;
  if (userId) {
    if (sessionId) await revokeSession(userId, sessionId, platform?.env);
    invalidateUserSession(userId);
  }
  clearAllAuthCookies(cookies);
  redirect(303, '/');
}

export const POST = async ({ locals, cookies, platform }: any) => signOut(locals, cookies, platform);
export const GET = async ({ locals, cookies, platform }: any) => signOut(locals, cookies, platform);
