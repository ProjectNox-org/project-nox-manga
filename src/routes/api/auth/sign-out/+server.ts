import { json } from '@sveltejs/kit';
import { clearAllAuthCookies } from '$lib/server/yugabyte-auth';
import { invalidateUserSession } from '$lib/server/session-cache';
import { revokeSession } from '$lib/server/account-security';

export const POST = async ({ locals, cookies, platform }: any) => {
  const userId = locals.user?.id;
  const sessionId = locals.sessionCache?.sessionId;
  if (userId) {
    if (sessionId) await revokeSession(userId, sessionId, platform?.env);
    invalidateUserSession(userId);
  }
  clearAllAuthCookies(cookies);
  return json({ success: true });
};
