import { redirect } from '@sveltejs/kit';
import { verifyEmailChangeToken } from '$lib/server/account-security';
import { executeYugabyteSql } from '$lib/server/yugabyte';
import { invalidateUserSession } from '$lib/server/session-cache';

export const GET = async ({ url, platform }: any) => {
  const payload = await verifyEmailChangeToken(url.searchParams.get('token') || '', platform?.env);
  if (!payload) redirect(303, '/me?tab=settings&emailChangeError=1');
  try {
    await executeYugabyteSql(`UPDATE auth.users SET email=$2, updated_at=now() WHERE id=$1`, [payload.userId, payload.newEmail], platform?.env);
    invalidateUserSession(payload.userId);
    redirect(303, '/me?tab=settings&emailChanged=1');
  } catch {
    redirect(303, '/me?tab=settings&emailChangeError=1');
  }
};
