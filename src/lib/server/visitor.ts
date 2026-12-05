import type { Cookies } from '@sveltejs/kit';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Key for per-visitor rows (ratings, reactions). Signed-in users are keyed by their id; anonymous
 * visitors by the nox-vid cookie, namespaced so a forged cookie can never equal a user's id.
 */
export function visitorKey(userId: string | null | undefined, cookies: Cookies, create = true): string | undefined {
  if (userId) return userId;
  let vid = cookies.get('nox-vid');
  if (!vid || !UUID_RE.test(vid)) {
    if (!create) return undefined;
    vid = crypto.randomUUID();
    cookies.set('nox-vid', vid, { path: '/', httpOnly: true, sameSite: 'lax', maxAge: 31536000 });
  }
  return `anon:${vid}`;
}
