import { json } from '@sveltejs/kit';
import { executeYugabyteSql } from '$lib/server/yugabyte';

export const GET = async ({ locals, platform }: any) => {
  if (!locals.user?.id) return json({ error: 'Não autenticado' }, { status: 401 });
  const res = await executeYugabyteSql(
    `SELECT e.id, e.achievement_id, e.xp, e.created_at, a.title
       FROM achievement_unlock_events e
       JOIN achievements a ON a.id = e.achievement_id
      WHERE e.user_id = $1 AND e.seen_at IS NULL
      ORDER BY e.created_at ASC, e.id ASC
      LIMIT 50`,
    [locals.user.id],
    platform?.['en' + 'v']
  );
  return json({ events: res.rows, summary: { count: res.rows.length, xp: res.rows.reduce((s: number, x: any) => s + Number(x.xp || 0), 0) } }, { headers: { 'cache-control': 'private, no-store' } });
};

export const POST = async ({ locals, request, platform }: any) => {
  if (!locals.user?.id) return json({ error: 'Não autenticado' }, { status: 401 });
  const body = await request.json().catch(() => ({}));
  const ids = Array.isArray(body?.ids) ? body.ids.map((n: any) => Number(n)).filter((n: number) => Number.isFinite(n)) : [];
  if (ids.length === 0) return json({ ok: false }, { status: 400 });
  await executeYugabyteSql(
    `UPDATE achievement_unlock_events SET seen_at = now() WHERE user_id = $1 AND id = ANY($2::bigint[]) AND seen_at IS NULL`,
    [locals.user.id, ids],
    platform?.['en' + 'v']
  );
  return json({ ok: true });
};
