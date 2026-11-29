import { json } from '@sveltejs/kit';
import { executeYugabyteSql } from '$lib/server/yugabyte';
import { validateUsername } from '$lib/usernames';

export const GET = async ({ url, locals, platform }: any) => {
  const raw = (url.searchParams.get('username') || url.searchParams.get('q') || '').trim().toLowerCase();

  if (!raw) {
    return json({ available: false, reason: 'Informe um @handle.' }, { headers: { 'Cache-Control': 'no-store' } });
  }

  const validation = validateUsername(raw);
  if (!validation.ok) return json({ available: false, reason: validation.reason }, { headers: { 'Cache-Control': 'no-store' } });

  let collision = false;

  try {
    const ybRes = await executeYugabyteSql(
      `SELECT id, username FROM members WHERE LOWER(username) = LOWER($1) LIMIT 1;`,
      [raw],
      platform?.env
    );
    if (ybRes.rows && ybRes.rows.length > 0) {
      if (locals.user && ybRes.rows[0].id === locals.user.id) {
        return json({ available: true, username: raw, current: true }, { headers: { 'Cache-Control': 'no-store' } });
      }
      collision = true;
    }
  } catch (err: any) {
    console.warn(`[AUTH_HANDLE_CHECK_ERROR]`, err?.message);
    return json(
      { available: false, reason: 'Não foi possível verificar agora. Tente novamente.' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  if (collision) {
    return json({ available: false, reason: 'Este @handle já está em uso.' }, { headers: { 'Cache-Control': 'no-store' } });
  }

  return json({ available: true, username: raw }, { headers: { 'Cache-Control': 'no-store' } });
};
