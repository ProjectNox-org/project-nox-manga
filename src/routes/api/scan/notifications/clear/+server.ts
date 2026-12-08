import { json } from '@sveltejs/kit';
import { executePostgresSql } from '$lib/server/postgres';
import type { RequestHandler } from './$types';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_MODES = new Set(['one', 'read', 'unread', 'all']);

export const POST: RequestHandler = async ({ locals, request, platform }) => {
  if (!locals.user?.id) {
    return json({ ok: false, error: 'Não autenticado' }, { status: 401 });
  }

  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: 'Payload inválido' }, { status: 400 });
  }

  const scanId = String(body?.scanId || body?.scan_id || '').trim();
  const mode = String(body?.mode || '').trim().toLowerCase();
  const rawNotifId = body?.notificationId ?? body?.notification_id ?? null;
  const notificationId = rawNotifId ? String(rawNotifId).trim() : null;

  if (!UUID.test(scanId)) {
    return json({ ok: false, error: 'scan_id inválido' }, { status: 400 });
  }
  if (!ALLOWED_MODES.has(mode)) {
    return json({ ok: false, error: 'mode inválido (use one, read, unread ou all)' }, { status: 400 });
  }
  if (mode === 'one' && (!notificationId || !UUID.test(notificationId))) {
    return json({ ok: false, error: 'notification_id inválido' }, { status: 400 });
  }

  try {
    const res = await executePostgresSql<{ deleted_count: number; unread_count: number }>(
      `SELECT deleted_count, unread_count
       FROM public.clear_scan_notifications_ysql($1::uuid, $2::uuid, $3::text, $4::uuid);`,
      [scanId, locals.user.id, mode, mode === 'one' ? notificationId : null],
      (platform as any)?.env
    );

    const row = res.rows[0];
    return json({
      ok: true,
      mode,
      deletedCount: Number(row?.deleted_count ?? 0),
      unreadCount: Number(row?.unread_count ?? 0),
      notificationId: mode === 'one' ? notificationId : null
    });
  } catch (err: any) {
    const msg = String(err?.message || err);
    if (msg.includes('SCAN_MEMBERSHIP_REQUIRED')) {
      return json({ ok: false, error: 'Acesso negado a esta Scan' }, { status: 403 });
    }
    if (
      msg.includes('INVALID_CLEAR_MODE') ||
      msg.includes('NOTIFICATION_ID_REQUIRED') ||
      msg.includes('NOTIFICATION_ARGUMENT_INVALID')
    ) {
      return json({ ok: false, error: 'Parâmetros de limpeza inválidos' }, { status: 400 });
    }
    return json({ ok: false, error: 'Não foi possível limpar notificações.' }, { status: 500 });
  }
};
