import { json } from '@sveltejs/kit';
import { executePostgresSql } from '$lib/server/postgres';
import { isSiteStaffRole } from '$lib/role-labels';

export const GET = async ({ url, locals, platform }: any) => {
  const workId = url.searchParams.get('workId');
  if (!workId) {
    return json({ error: 'Missing workId' }, { status: 400 });
  }

  // Same roles as the other importer endpoints (gaps, search-candidates); MODERATOR/SCAN_LEADER have no importer role.
  if (!locals.user || !isSiteStaffRole(locals.role)) {
    return json({ error: 'Unauthorized' }, { status: 403 });
  }

  try {
    const res = await executePostgresSql(`
      SELECT *
      FROM importer_chapter_manifest
      WHERE work_id = $1
      ORDER BY chapter_sort_key ASC;
    `, [workId], platform?.env);

    return json({ chapters: res.rows || [] });
  } catch (err: any) {
    // The raw driver message can expose schema details; it goes to the log only.
    console.error('[IMPORTER_MANIFEST_SQL_FAIL]', err?.message || err);
    return json({ error: 'Falha ao consultar o manifesto de capítulos' }, { status: 500 });
  }
};
