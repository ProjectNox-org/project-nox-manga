import { json } from '@sveltejs/kit';
import { isSiteStaffRole } from '$lib/role-labels';
import { loadSupportedSources } from '$lib/server/importer-supported-sources';

export const GET = async ({ locals, platform }: any) => {
  if (!locals.user || !isSiteStaffRole(locals.role)) {
    return json({ error: 'Seu cargo não tem acesso às fontes do Importer.' }, { status: 403 });
  }
  try {
    return json({ sources: await loadSupportedSources(platform?.env) });
  } catch (e: any) {
    console.error('[IMPORTER_SUPPORTED_SOURCES_FAIL]', e?.message || e);
    return json({ error: 'Falha ao consultar as fontes do Importer.' }, { status: 500 });
  }
};
