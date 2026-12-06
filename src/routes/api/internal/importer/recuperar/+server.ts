import { json } from '@sveltejs/kit';
import { SITE_STAFF_ROLES } from '$lib/role-labels';
import { invalidateAdminAuxPanelCache } from '$lib/server/admin-cache';
import { invalidateImporterSnapshotCache } from '$lib/server/importer-snapshot';
import { getLatestRecoveryRun, triggerRecoveryRun } from '$lib/server/importer-recovery';

const ALLOWED: readonly string[] = SITE_STAFF_ROLES;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const GET = async ({ locals, platform }: any) => {
  if (!locals.user || !ALLOWED.includes(locals.role || '')) {
    return json({ error: 'Seu cargo não tem acesso à recuperação do Importer.' }, { status: 403 });
  }
  try {
    const run = await getLatestRecoveryRun(platform?.env);
    return json({ run });
  } catch (e: any) {
    console.error('[IMPORTER_RECOVERY_GET_FAIL]', e?.message || e);
    return json({ error: 'Não foi possível consultar o status da recuperação.' }, { status: 500 });
  }
};

export const POST = async ({ locals, platform, request }: any) => {
  if (!locals.user?.id || !ALLOWED.includes(locals.role || '')) {
    return json({ error: 'Seu cargo não pode iniciar a recuperação automática.' }, { status: 403 });
  }
  try {
    const body = await request.json().catch(() => ({}));
    const source = typeof body?.source === 'string' && body.source.trim() ? body.source.trim() : null;
    const workId = typeof body?.workId === 'string' && UUID_RE.test(body.workId.trim()) ? body.workId.trim() : null;
    const pattern = typeof body?.pattern === 'string' && body.pattern.trim() ? body.pattern.trim() : null;
    const estado = typeof body?.estado === 'string' && ['RETRY_WAIT', 'BLOCKED'].includes(body.estado) ? body.estado : null;
    const tipo = typeof body?.tipo === 'string' && ['transitorio', 'permanente', 'limite'].includes(body.tipo) ? body.tipo : null;
    const isContextual = Boolean(source || workId || pattern || estado || tipo);

    const res = await triggerRecoveryRun(platform?.env, {
      triggerType: isContextual ? 'MANUAL_CONTEXTUAL' : 'MANUAL_GLOBAL',
      scope: { source, workId, pattern, estado, tipo },
      actorId: locals.user.id,
    });
    invalidateImporterSnapshotCache();
    invalidateAdminAuxPanelCache();
    return json(res, { status: res.alreadyRunning ? 200 : 202 });
  } catch (e: any) {
    console.error('[IMPORTER_RECOVERY_POST_FAIL]', e?.message || e);
    return json({ error: e?.message || 'Falha ao iniciar a recuperação automática.' }, { status: 500 });
  }
};
