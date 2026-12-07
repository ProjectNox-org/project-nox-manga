import { json } from '@sveltejs/kit';
import { isSiteAdminRole } from '$lib/role-labels';
import { executePostgresSql } from '$lib/server/postgres';
import { toCsv } from '$lib/importer-activity';
import { formatSaoPaulo, RANK_ORDER_SQL, RANK_XP_SQL } from '$lib/server/seasons-admin';

const EXPORT_MAX = 5000;
const COLS = ['temporada', 'posicao', 'id', 'username', 'display_name', 'xp_temporada', 'suspenso', 'gerado_em'] as const;
const HEAD = ['temporada', 'posicao', 'id', 'usuario', 'nome', 'xp_temporada', 'suspenso', 'gerado_em'];

// M27 B27-016: snapshot CSV (Líder/Moderador, audited). Active season = live ranking in the public order;
// closed season = its stored podium (only the top 3 is kept after a reset). No e-mail/IP/session data.
export const GET = async ({ locals, url, platform }: any) => {
  if (!locals.user || !isSiteAdminRole(locals.role)) return json({ error: 'Só Líder ou Moderador podem exportar o ranking.' }, { status: 403 });
  const env = platform?.env;
  try {
    const seasonRes = await executePostgresSql(
      `SELECT id, is_active FROM public.seasons WHERE ($1::text = '' AND is_active) OR id = $1 ORDER BY is_active DESC, number DESC LIMIT 1`,
      [(url.searchParams.get('temporada') || '').slice(0, 64)],
      env
    );
    const season = seasonRes.rows[0];
    if (!season) return json({ error: 'Temporada não encontrada.' }, { status: 404 });
    const { rows } = season.is_active
      ? await executePostgresSql(
          `SELECT ROW_NUMBER() OVER (ORDER BY ${RANK_ORDER_SQL}) AS posicao, m.id, m.username, m.display_name,
                  ${RANK_XP_SQL} AS xp_temporada, COALESCE(ar.suspended, false) AS suspenso
             FROM public.members m LEFT JOIN public.access_roles ar ON ar.user_id = m.id
            WHERE ${RANK_XP_SQL} > 0 AND m.is_test = false
            ORDER BY ${RANK_ORDER_SQL} LIMIT $1`,
          [EXPORT_MAX],
          env
        )
      : await executePostgresSql(
          `SELECT w.place AS posicao, w.user_id AS id, w.username, w.display_name, w.season_xp AS xp_temporada,
                  COALESCE(ar.suspended, false) AS suspenso
             FROM public.season_winners w LEFT JOIN public.access_roles ar ON ar.user_id = w.user_id
            WHERE w.season_id = $1 ORDER BY w.place`,
          [season.id],
          env
        );
    const generated = formatSaoPaulo(new Date());
    const out = rows.map((r: any) => ({ ...r, temporada: season.id, gerado_em: generated }));
    await executePostgresSql(
      `INSERT INTO public.audit_log (actor_id, action, target_id, metadata) VALUES ($1::uuid, 'ranking_export', NULL, $2::jsonb)`,
      [locals.user.id, JSON.stringify({ season_id: season.id, rows: out.length, actor_role: locals.role })],
      env
    );
    return new Response(toCsv(out, COLS, HEAD), {
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="ranking-${season.id}.csv"`,
        'cache-control': 'no-store'
      }
    });
  } catch (e: any) {
    console.error('[RANKING_EXPORT_FAIL]', e?.message || e);
    return json({ error: 'Não foi possível exportar agora. Tente de novo.' }, { status: 503 });
  }
};
