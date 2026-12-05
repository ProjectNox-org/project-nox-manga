import { json, type RequestHandler } from '@sveltejs/kit';
import { loadSnapshot } from '$lib/server/importer-snapshot';
import { isSiteStaffRole } from '$lib/role-labels';

export const GET: RequestHandler = async (event) => {
  const { locals, url } = event;
  if (!locals.user || !isSiteStaffRole(locals.role)) {
    return json({ error: 'Não autorizado' }, { status: 403 });
  }

  try {
    const forceRefresh = url.searchParams.get('refresh') === '1';
    const data = await loadSnapshot(event, { forceRefresh });
    return json({ success: true, data });
  } catch (err: any) {
    console.error('[IMPORTER_SNAPSHOT_FAIL]', err?.message || err);
    return json({ success: false, error: 'Snapshot do Importer indisponível no momento.' }, { status: 503 });
  }
};
