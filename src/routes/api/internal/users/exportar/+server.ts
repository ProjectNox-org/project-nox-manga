import { json } from '@sveltejs/kit';
import { isSiteAdminRole } from '$lib/role-labels';
import { executePostgresSql } from '$lib/server/postgres';
import { toCsv } from '$lib/importer-activity';
import { memberFilterSql, MEMBER_FIELDS_SQL } from '$lib/server/members-admin';

const EXPORT_MAX = 5000;
const COLS = ['id', 'username', 'display_name', 'role', 'suspended', 'created_at'] as const;
const HEAD = ['id', 'usuario', 'nome', 'cargo', 'suspenso', 'criado_em'];

// M26 B26-016: CSV of members with the same filter as /admin/gestao (Líder/Moderador). Only public identity and
// role columns: no e-mail, IP, session, password or token. Every export is audited.
export const GET = async ({ locals, url, platform }: any) => {
  if (!locals.user || !isSiteAdminRole(locals.role)) return json({ error: 'Só Líder ou Moderador podem exportar membros.' }, { status: 403 });
  const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
  const params: any[] = [];
  const where = memberFilterSql(params, q);
  params.push(EXPORT_MAX);
  try {
    const { rows } = await executePostgresSql(
      `SELECT ${MEMBER_FIELDS_SQL} FROM public.members m LEFT JOIN public.access_roles ar ON ar.user_id = m.id
        WHERE true ${where} ORDER BY m.created_at DESC, m.id DESC LIMIT $${params.length}`,
      params,
      platform?.env
    );
    await executePostgresSql(
      `INSERT INTO public.audit_log (actor_id, action, target_id, metadata) VALUES ($1::uuid, 'members_export', NULL, $2::jsonb)`,
      [locals.user.id, JSON.stringify({ q, rows: rows.length, actor_role: locals.role })],
      platform?.env
    );
    return new Response(toCsv(rows, COLS, HEAD), {
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': 'attachment; filename="membros.csv"',
        'cache-control': 'no-store'
      }
    });
  } catch (e: any) {
    console.error('[MEMBERS_EXPORT_FAIL]', e?.message || e);
    return json({ error: 'Não foi possível exportar agora. Tente de novo.' }, { status: 503 });
  }
};
