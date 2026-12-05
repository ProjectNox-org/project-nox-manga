import { json } from '@sveltejs/kit';
import { isSiteAdminRole } from '$lib/role-labels';
import { executeYugabyteSql } from '$lib/server/yugabyte';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// M27 B27-009: read-only XP ledger of one member (Líder/Moderador): balances, totals per source and the last
// 100 awards from xp_awards. ledger_total vs lifetime_xp shows whether the balance matches recorded activity
// (XP granted before the ledger existed, or by achievements without a row, shows up as a difference).
export const GET = async ({ locals, params, platform }: any) => {
  if (!locals.user || !isSiteAdminRole(locals.role)) return json({ error: 'Só Líder ou Moderador podem ver o XP de membros.' }, { status: 403 });
  if (!UUID_RE.test(params.id || '')) return json({ error: 'ID de membro inválido.' }, { status: 400 });
  try {
    const env = platform?.env;
    const [member, bySource, awards] = await Promise.all([
      executeYugabyteSql(
        `SELECT m.id, m.username, m.display_name, COALESCE(m.xp, 0) AS xp, COALESCE(m.season_xp, 0) AS season_xp,
                COALESCE(m.lifetime_xp, 0) AS lifetime_xp, m.is_test, COALESCE(ar.suspended, false) AS suspended
           FROM public.members m LEFT JOIN public.access_roles ar ON ar.user_id = m.id WHERE m.id = $1::uuid`,
        [params.id],
        env
      ),
      executeYugabyteSql(
        `SELECT source, count(*)::int AS count, sum(amount)::bigint AS total FROM public.xp_awards WHERE user_id = $1::uuid GROUP BY source ORDER BY source`,
        [params.id],
        env
      ),
      executeYugabyteSql(
        `SELECT a.id, a.source, a.amount, a.work_id, w.title AS work_title, a.chapter_id, a.ref_id, a.created_at
           FROM public.xp_awards a LEFT JOIN public.works w ON w.id = a.work_id
          WHERE a.user_id = $1::uuid ORDER BY a.created_at DESC, a.id DESC LIMIT 100`,
        [params.id],
        env
      )
    ]);
    if (!member.rows[0]) return json({ error: 'Membro não encontrado.' }, { status: 404 });
    const sources = bySource.rows.map((r: any) => ({ source: r.source, count: r.count, total: Number(r.total) }));
    return json(
      { member: member.rows[0], sources, ledger_total: sources.reduce((s: number, r: any) => s + r.total, 0), awards: awards.rows },
      { headers: { 'cache-control': 'no-store' } }
    );
  } catch (e: any) {
    console.error('[XP_LEDGER_FAIL]', e?.message || e);
    return json({ error: 'Não foi possível carregar o XP agora.' }, { status: 503 });
  }
};
