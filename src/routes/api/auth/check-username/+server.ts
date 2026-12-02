import { json } from '@sveltejs/kit';
import { executeYugabyteSql } from '$lib/server/yugabyte';
import { validateUsername } from '$lib/usernames';

const noStore = { headers: { 'Cache-Control': 'no-store' } };
const formatDate = (value: string) =>
  new Intl.DateTimeFormat('pt-BR', { dateStyle: 'long' }).format(new Date(value));

export const GET = async ({ url, locals, platform }: any) => {
  const raw = (url.searchParams.get('username') || url.searchParams.get('q') || '').trim().toLowerCase();

  if (!raw) {
    return json({ available: false, reason: 'Informe um @handle.' }, noStore);
  }

  const validation = validateUsername(raw);
  if (!validation.ok) return json({ available: false, reason: validation.reason }, noStore);

  let collision = false;

  try {
    const ybRes = await executeYugabyteSql(
      `SELECT id, username FROM members WHERE LOWER(username) = LOWER($1) LIMIT 1;`,
      [raw],
      platform?.env
    );
    if (ybRes.rows && ybRes.rows.length > 0) {
      if (locals.user && ybRes.rows[0].id === locals.user.id) {
        return json({ available: true, username: raw, current: true }, noStore);
      }
      collision = true;
    }

    if (!collision) {
      // Informative read only: the write protocol re-checks under the global lock.
      const reserved = await executeYugabyteSql(
        `SELECT user_id, reserved_until, reclaimed_at
           FROM public.member_username_history
          WHERE old_username=$1 AND reserved_until > clock_timestamp() AND superseded_at IS NULL
          ORDER BY reserved_until DESC LIMIT 1;`,
        [raw],
        platform?.env
      );
      const row = reserved.rows?.[0];
      if (row) {
        const until = formatDate(row.reserved_until);
        if (locals.user && row.user_id === locals.user.id) {
          return row.reclaimed_at
            ? json({ available: false, reason: `Você já usou a recuperação deste @handle; ele fica reservado a você até ${until}.` }, noStore)
            : json(
                { available: true, username: raw, recoverable: true, reason: `Reservado para você até ${until}. Você pode recuperá-lo agora.` },
                noStore
              );
        }
        return json({ available: false, reason: `Este @handle fica reservado ao dono anterior até ${until}.` }, noStore);
      }
    }
  } catch (err: any) {
    console.warn(`[AUTH_HANDLE_CHECK_ERROR]`, err?.message);
    return json(
      { available: false, reason: 'Não foi possível verificar agora. Tente novamente.' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  if (collision) {
    return json({ available: false, reason: 'Este @handle já está em uso.' }, noStore);
  }

  return json({ available: true, username: raw }, noStore);
};
