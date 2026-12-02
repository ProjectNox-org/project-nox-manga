import { executeYugabyteSql } from '$lib/server/yugabyte';
import { createScanNotification } from '$lib/server/scan-notifications';

async function resolveChapterContext(scanId: string, productionChapterId: string, platformEnv?: any) {
  const res = await executeYugabyteSql<{
    chapter_number: number;
    chapter_label: string | null;
    work_title: string | null;
    scan_name: string | null;
    scan_slug: string | null;
  }>(
    `SELECT pc.chapter_number, pc.chapter_label, w.title AS work_title, s.name AS scan_name, s.slug AS scan_slug
     FROM public.scan_production_chapters pc
     JOIN public.scans s ON s.id = pc.scan_id
     LEFT JOIN public.works w ON w.id = pc.work_id
     WHERE pc.id = $1 AND pc.scan_id = $2
     LIMIT 1`,
    [productionChapterId, scanId],
    platformEnv
  ).catch(() => ({ rows: [] }));
  return res.rows[0] || {
    chapter_number: 0,
    chapter_label: null,
    work_title: 'Obra',
    scan_name: 'Scan',
    scan_slug: null
  };
}

function slugMatchesPositionName(stageSlug: string): string[] {
  switch (stageSlug) {
    case 'raw':
      return ['raw'];
    case 'traducao':
      return ['tradu'];
    case 'clean_redraw':
    case 'clean':
      return ['clean', 'redraw'];
    case 'typeset':
      return ['type'];
    case 'revisor_qc':
    case 'revisao':
    case 'qc':
      return ['revis', 'qc'];
    default:
      return [];
  }
}

export async function findEligibleUsersForWorkflowStage(
  scanId: string,
  workflowStageId: string,
  stageSlug: string,
  platformEnv?: any
): Promise<string[]> {
  const res = await executeYugabyteSql<{
    user_id: string;
    role: string;
    position_names: string[] | null;
    position_ids: string[] | null;
    allowed_position_ids: string[] | null;
  }>(
    `SELECT
       sm.user_id,
       sm.role,
       ws.allowed_position_ids,
       COALESCE(array_agg(DISTINCT smp.position_id) FILTER (WHERE smp.position_id IS NOT NULL), '{}'::uuid[]) AS position_ids,
       COALESCE(array_agg(DISTINCT lower(sp.name)) FILTER (WHERE sp.name IS NOT NULL), '{}'::text[]) AS position_names
     FROM public.scan_members sm
     JOIN public.scan_workflow_stages ws ON ws.id = $2 AND ws.scan_id = sm.scan_id
     LEFT JOIN public.scan_member_positions smp
       ON smp.scan_id = sm.scan_id AND smp.user_id = sm.user_id AND COALESCE(smp.hidden_by_admin, false) = false
     LEFT JOIN public.scan_positions sp ON sp.id = smp.position_id AND COALESCE(sp.is_active, true) = true
     WHERE sm.scan_id = $1
       AND COALESCE(sm.hidden_by_admin, false) = false
     GROUP BY sm.user_id, sm.role, ws.allowed_position_ids`,
    [scanId, workflowStageId],
    platformEnv
  ).catch(() => ({ rows: [] }));

  const keywords = slugMatchesPositionName(stageSlug);
  const recipients = new Set<string>();

  for (const row of res.rows) {
    if (stageSlug === 'pre_aprovado') {
      if (['OWNER', 'ADMIN'].includes(row.role)) recipients.add(row.user_id);
      continue;
    }

    const allowedPos = Array.isArray(row.allowed_position_ids) ? row.allowed_position_ids : [];
    const userPosIds = Array.isArray(row.position_ids) ? row.position_ids : [];
    const userPosNames = Array.isArray(row.position_names) ? row.position_names : [];

    if (allowedPos.length > 0 && userPosIds.some((id) => allowedPos.includes(id))) {
      recipients.add(row.user_id);
      continue;
    }

    if (keywords.length > 0 && userPosNames.some((n) => keywords.some((kw) => n.includes(kw)))) {
      recipients.add(row.user_id);
      continue;
    }

    if (allowedPos.length === 0 && keywords.length === 0 && ['OWNER', 'ADMIN'].includes(row.role)) {
      recipients.add(row.user_id);
    }
  }

  return Array.from(recipients);
}

export async function notifyRawStageCreated(options: {
  scanId: string;
  productionChapterId: string;
  actorId: string;
  platform?: any;
}) {
  const { scanId, productionChapterId, actorId, platform } = options;
  const ctx = await resolveChapterContext(scanId, productionChapterId, platform?.env);
  const stageRes = await executeYugabyteSql<{ id: string; status: string; availability_version: number }>(
    `SELECT cs.stage_id AS id, cs.status, cs.availability_version
     FROM public.scan_chapter_stages cs
     JOIN public.scan_workflow_stages ws ON ws.id = cs.stage_id
     WHERE cs.production_chapter_id = $1 AND ws.slug = 'raw'
     LIMIT 1`,
    [productionChapterId],
    platform?.env
  ).catch(() => ({ rows: [] }));

  const rawStage = stageRes.rows[0];
  if (!rawStage || rawStage.status !== 'AVAILABLE') return;

  const recipients = await findEligibleUsersForWorkflowStage(scanId, rawStage.id, 'raw', platform?.env);
  const deepLink = ctx.scan_slug
    ? `/scan/${ctx.scan_slug}?tab=pipeline&stage=raw`
    : `/scan?id=${scanId}&tab=pipeline&stage=raw`;

  for (const recipientUserId of recipients) {
    if (recipientUserId === actorId) continue;
    await createScanNotification({
      recipientUserId,
      actorUserId: actorId,
      type: 'STAGE_READY',
      title: `Novo capítulo para RAW: ${ctx.work_title} Cap. #${ctx.chapter_number}`,
      body: `Uma nova tarefa de Raw Provider foi criada e está aguardando captação.`,
      deepLink,
      scanId,
      context: `${ctx.scan_name || 'Scan'} • Raw Provider`,
      meta: {
        Obra: ctx.work_title || 'Obra',
        Capítulo: `#${ctx.chapter_number}`,
        Etapa: 'Raw Provider'
      },
      priority: 'HIGH',
      dedupeKey: `raw_created:${productionChapterId}:${recipientUserId}:v${rawStage.availability_version}`,
      eventCategory: 'PIPELINE',
      platform
    }).catch((err) => console.error('notify_raw_created_err:', err));
  }
}

export async function notifyUnlockedStagesOnCompletion(options: {
  scanId: string;
  productionChapterId: string;
  completedStageId: string;
  actorId: string;
  platform?: any;
}) {
  const { scanId, productionChapterId, actorId, platform } = options;
  const ctx = await resolveChapterContext(scanId, productionChapterId, platform?.env);

  const unlockedRes = await executeYugabyteSql<{
    chapter_stage_id: string;
    workflow_stage_id: string;
    slug: string;
    name: string;
    availability_version: number;
  }>(
    `SELECT cs.id AS chapter_stage_id, ws.id AS workflow_stage_id, ws.slug, ws.name, cs.availability_version
     FROM public.scan_chapter_stages cs
     JOIN public.scan_workflow_stages ws ON ws.id = cs.stage_id
     WHERE cs.production_chapter_id = $1
       AND cs.scan_id = $2
       AND cs.status = 'AVAILABLE'
       AND ws.slug IN ('traducao', 'clean_redraw', 'clean', 'typeset', 'revisor_qc', 'qc', 'revisao', 'pre_aprovado')
       AND cs.id <> $3`,
    [productionChapterId, scanId, options.completedStageId],
    platform?.env
  ).catch(() => ({ rows: [] }));

  for (const st of unlockedRes.rows) {
    const recipients = await findEligibleUsersForWorkflowStage(scanId, st.workflow_stage_id, st.slug, platform?.env);
    const deepLink = ctx.scan_slug
      ? `/scan/${ctx.scan_slug}?tab=pipeline&stage=${st.slug}`
      : `/scan?id=${scanId}&tab=pipeline&stage=${st.slug}`;

    for (const recipientUserId of recipients) {
      if (recipientUserId === actorId) continue;
      await createScanNotification({
        recipientUserId,
        actorUserId: actorId,
        type: 'STAGE_READY',
        title: `${st.name} liberada: ${ctx.work_title} Cap. #${ctx.chapter_number}`,
        body: `A etapa "${st.name}" de ${ctx.work_title} #${ctx.chapter_number} já está disponível para execução.`,
        deepLink,
        scanId,
        context: `${ctx.scan_name || 'Scan'} • ${st.name}`,
        meta: {
          Obra: ctx.work_title || 'Obra',
          Capítulo: `#${ctx.chapter_number}`,
          Etapa: st.name
        },
        priority: 'HIGH',
        dedupeKey: `stage_ready:${productionChapterId}:${st.slug}:${recipientUserId}:v${st.availability_version}`,
        eventCategory: 'PIPELINE',
        platform
      }).catch((err) => console.error('notify_unlocked_stage_err:', err));
    }
  }
}

export async function notifyStageReturnedForRework(options: {
  scanId: string;
  productionChapterId: string;
  targetStageId: string;
  targetSlug: string;
  reason: string;
  actorId: string;
  platform?: any;
}) {
  const { scanId, productionChapterId, targetStageId, targetSlug, reason, actorId, platform } = options;
  const ctx = await resolveChapterContext(scanId, productionChapterId, platform?.env);

  const stageRes = await executeYugabyteSql<{
    workflow_stage_id: string;
    name: string;
    previous_assigned_to: string | null;
    availability_version: number;
  }>(
    `SELECT ws.id AS workflow_stage_id, ws.name, cs.previous_assigned_to, cs.availability_version
     FROM public.scan_chapter_stages cs
     JOIN public.scan_workflow_stages ws ON ws.id = cs.stage_id
     WHERE cs.id = $1
     LIMIT 1`,
    [targetStageId],
    platform?.env
  ).catch(() => ({ rows: [] }));

  const st = stageRes.rows[0];
  if (!st) return;

  const recipients = new Set(
    await findEligibleUsersForWorkflowStage(scanId, st.workflow_stage_id, targetSlug, platform?.env)
  );
  if (st.previous_assigned_to) recipients.add(st.previous_assigned_to);

  const deepLink = ctx.scan_slug
    ? `/scan/${ctx.scan_slug}?tab=pipeline&stage=${targetSlug}`
    : `/scan?id=${scanId}&tab=pipeline&stage=${targetSlug}`;

  for (const recipientUserId of recipients) {
    if (recipientUserId === actorId) continue;
    await createScanNotification({
      recipientUserId,
      actorUserId: actorId,
      type: 'STAGE_DEVOLVED',
      title: `Correção solicitada (${st.name}): ${ctx.work_title} Cap. #${ctx.chapter_number}`,
      body: `Motivo: ${reason}`,
      deepLink,
      scanId,
      context: `${ctx.scan_name || 'Scan'} • ${st.name}`,
      meta: {
        Obra: ctx.work_title || 'Obra',
        Capítulo: `#${ctx.chapter_number}`,
        Etapa: st.name,
        Motivo: reason
      },
      priority: 'URGENT',
      dedupeKey: `rework:${targetStageId}:${recipientUserId}:v${st.availability_version}`,
      eventCategory: 'PIPELINE',
      platform
    }).catch((err) => console.error('notify_rework_err:', err));
  }
}
