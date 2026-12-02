import { json } from '@sveltejs/kit';
import { executeYugabyteSql } from '$lib/server/yugabyte';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const POST = async ({ locals, request, platform }) => {
  if (!locals.user) {
    return json({ ok: false, error: 'Não autenticado' }, { status: 401 });
  }

  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: 'Payload inválido' }, { status: 400 });
  }

  const scanId = String(body?.scanId || body?.scan_id || '');
  const notificationId = body?.notificationId || body?.notification_id || null;
  const markAll = Boolean(body?.all || body?.markAll || !notificationId);

  if (!UUID.test(scanId)) {
    return json({ ok: false, error: 'scan_id inválido' }, { status: 400 });
  }
  if (!markAll && !UUID.test(String(notificationId || ''))) {
    return json({ ok: false, error: 'notification_id inválido' }, { status: 400 });
  }

  try {
    const res = await executeYugabyteSql<{ result: { success: boolean; updated_count: number; unread_count: number } }>(
      `SELECT public.mark_scan_notification_read_ysql($1::uuid, $2::uuid, $3::uuid) AS result`,
      [scanId, locals.user.id, markAll ? null : String(notificationId)],
      platform?.env
    );
    const result = res.rows[0]?.result;
    return json({
      ok: true,
      updatedCount: result?.updated_count ?? 0,
      unreadCount: result?.unread_count ?? 0,
      notificationId: markAll ? null : String(notificationId)
    });
  } catch (err: any) {
    const msg = String(err?.message || err);
    if (msg.includes('SCAN_MEMBERSHIP_REQUIRED')) {
      return json({ ok: false, error: 'Acesso negado a esta Scan' }, { status: 403 });
    }
    return json({ ok: false, error: 'Não foi possível atualizar notificações.' }, { status: 500 });
  }
};
