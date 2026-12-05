import { json } from '@sveltejs/kit';
import { executeYugabyteSql } from '$lib/server/yugabyte';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// M21: members of one Scan for the global admin. Only the Scan role and its own visibility flags: no site role,
// e-mail or other account data.
export const GET = async ({ locals, params, platform }: any) => {
  if (!locals.user || locals.role !== 'ADMIN') return json({ error: 'Apenas ADMIN global.' }, { status: 403 });
  if (!UUID_RE.test(params.id)) return json({ error: 'Scan inválida.' }, { status: 400 });
  const { rows } = await executeYugabyteSql(
    `SELECT m.id, m.username, m.display_name, sm.role, sm.is_public, sm.hidden_by_admin, sm.created_at
     FROM public.scan_members sm JOIN public.members m ON m.id = sm.user_id
     WHERE sm.scan_id = $1
     ORDER BY CASE sm.role WHEN 'OWNER' THEN 0 WHEN 'ADMIN' THEN 1 WHEN 'UPLOADER' THEN 2 ELSE 3 END, m.username`,
    [params.id],
    platform?.env
  );
  return json({ members: rows });
};
