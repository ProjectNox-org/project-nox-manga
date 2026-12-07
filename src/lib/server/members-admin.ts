import { executePostgresSql } from '$lib/server/postgres';

export const MEMBERS_PAGE_SIZE = 50;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** M26 filter shared by /admin/gestao and the CSV: an exact UUID matches only that member; anything else is a
 *  case-insensitive substring of username/display_name with LIKE wildcards escaped. */
export function memberFilterSql(params: any[], rawQ: string): string {
  const q = rawQ.trim().slice(0, 100);
  if (!q) return '';
  if (UUID_RE.test(q)) {
    params.push(q.toLowerCase());
    return ` AND m.id = $${params.length}::uuid`;
  }
  params.push(`%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`);
  return ` AND (m.username ILIKE $${params.length} OR m.display_name ILIKE $${params.length})`;
}

export const MEMBER_FIELDS_SQL = `m.id, m.username, m.display_name, m.created_at,
  COALESCE(ar.role, 'USER') AS role, COALESCE(ar.suspended, false) AS suspended`;

export async function listMembers(q: string, page: number, env?: any) {
  const params: any[] = [];
  const where = memberFilterSql(params, q);
  params.push(MEMBERS_PAGE_SIZE, (page - 1) * MEMBERS_PAGE_SIZE);
  const [list, counts] = await Promise.all([
    executePostgresSql(
      `SELECT ${MEMBER_FIELDS_SQL}, count(*) OVER () AS total
         FROM public.members m LEFT JOIN public.access_roles ar ON ar.user_id = m.id
        WHERE true ${where}
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
      env
    ),
    executePostgresSql(
      `SELECT (SELECT count(*) FROM public.members)::int AS members,
              count(*) FILTER (WHERE role = 'ADMIN')::int AS admin,
              count(*) FILTER (WHERE role = 'MODERATOR')::int AS moderator,
              count(*) FILTER (WHERE role IN ('STAFF_SITE', 'EDITOR'))::int AS staff,
              count(*) FILTER (WHERE suspended)::int AS suspended
         FROM public.access_roles`,
      [],
      env
    )
  ]);
  const rows = list.rows || [];
  return {
    members: rows.map(({ total: _total, ...m }: any) => m),
    total: rows.length ? Number(rows[0].total) : 0,
    counts: counts.rows?.[0] || { members: 0, admin: 0, moderator: 0, staff: 0, suspended: 0 }
  };
}
