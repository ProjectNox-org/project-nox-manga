import { json, error } from '@sveltejs/kit';
import { editor } from '$lib/server/db';
import { withYugabyteTransaction } from '$lib/server/yugabyte';
import { ensureManualUploadWorkerBooted, kickManualUploadWorker } from '$lib/server/manual-upload-worker';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const POST = async ({ params, request, locals, platform }: any) => {
  editor(locals);
  ensureManualUploadWorkerBooted();
  const jobId = (params?.id || '').trim();
  if (!UUID_RE.test(jobId)) error(400, 'jobId inválido.');

  const body = await request.json().catch(() => ({}));
  const conflictMode: 'skip' | 'replace' | 'select' =
    body?.conflictMode === 'replace' || body?.conflictMode === 'select' ? body.conflictMode : 'skip';
  const confirmedReplace = body?.confirmedReplace === true;
  const selectedIds = Array.isArray(body?.selectedChapterIds)
    ? body.selectedChapterIds.filter((id: unknown) => typeof id === 'string' && UUID_RE.test(id))
    : [];

  const result = await withYugabyteTransaction(platform?.env, async (client) => {
    const jobRes = await client.query(
      `SELECT id, created_by, status FROM public.manual_upload_jobs WHERE id = $1::uuid FOR UPDATE`,
      [jobId]
    );
    const job = jobRes.rows?.[0];
    if (!job) error(404, 'Lote não encontrado.');
    if (job.created_by !== locals.user?.id) error(403, 'Apenas o autor deste lote pode iniciá-lo.');
    if (job.status !== 'AWAITING_CONFIRM') {
      error(409, 'Este lote não está aguardando início.');
    }

    const chRes = await client.query(
      `SELECT id, plan_status FROM public.manual_upload_job_chapters WHERE job_id = $1::uuid`,
      [jobId]
    );
    const chapters = (chRes.rows || []) as Array<{ id: string; plan_status: string }>;
    const selectedSet = new Set(selectedIds);

    let actionableCount = 0;
    let replaceCount = 0;
    const actionIds: string[] = [];
    const actions: string[] = [];

    for (const ch of chapters) {
      let nextAction: 'publish' | 'replace' | 'skip' | 'conflict';
      if (ch.plan_status === 'conflict') {
        nextAction = 'conflict';
      } else if (conflictMode === 'skip') {
        nextAction = ch.plan_status === 'new' || ch.plan_status === 'empty_draft' ? 'publish' : 'skip';
      } else if (conflictMode === 'replace') {
        nextAction = ch.plan_status === 'existing' ? 'replace' : 'publish';
      } else {
        if (!selectedSet.has(ch.id)) nextAction = 'skip';
        else nextAction = ch.plan_status === 'existing' ? 'replace' : 'publish';
      }

      if (nextAction === 'publish' || nextAction === 'replace') actionableCount++;
      if (nextAction === 'replace') replaceCount++;
      actionIds.push(ch.id);
      actions.push(nextAction);
    }

    if (actionIds.length > 0) {
      await client.query(
        `UPDATE public.manual_upload_job_chapters c
         SET action = u.action, updated_at = now()
         FROM unnest($1::uuid[], $2::text[]) AS u(id, action)
         WHERE c.id = u.id`,
        [actionIds, actions]
      );
    }

    if (replaceCount > 0 && !confirmedReplace) {
      error(400, `Confirme a substituição de ${replaceCount} capítulo(s) já existente(s).`);
    }
    if (actionableCount === 0) {
      error(400, 'Nenhum capítulo selecionado para publicação ou substituição.');
    }

    await client.query(
      `UPDATE public.manual_upload_jobs
       SET conflict_mode = $2, status = 'QUEUED', updated_at = now()
       WHERE id = $1::uuid`,
      [jobId, conflictMode]
    );

    return { actionableCount, replaceCount };
  });

  kickManualUploadWorker();
  return json({ ok: true, status: 'QUEUED', ...result }, { status: 202 });
};
