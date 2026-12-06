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
  const s = String(stageSlug || '').toLowerCase().trim();
  switch (s) {
    case 'raw':
    case 'raw_provider':
    case 'raw provider':
      return ['raw'];
    case 'traducao':
    case 'translation':
      return ['tradu', 'trans'];
    case 'clean_redraw':
    case 'clean':
    case 'redraw':
    case 'clean/redraw':
      return ['clean', 'redraw'];
    case 'typeset':
    case 'letrista':
      return ['type', 'letr'];
    case 'revisor_qc':
    case 'revisao':
    case 'qc':
    case 'revisor (qc)':
      return ['revis', 'qc', 'qualit'];
    default:
      return [];
  }
}

function matchesStageKeyword(posName: string, kw: string): boolean {
  return kw === 'raw' ? /\braw\b/.test(posName) : posName.includes(kw);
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
      if (['OWNER', 'ADMIN', 'MANAGER'].includes(row.role)) recipients.add(row.user_id);
      continue;
    }

    const allowedPos = Array.isArray(row.allowed_position_ids) ? row.allowed_position_ids : [];
    const userPosIds = Array.isArray(row.position_ids) ? row.position_ids : [];
    const userPosNames = Array.isArray(row.position_names) ? row.position_names : [];

    if (allowedPos.length > 0) {
      if (userPosIds.some((id) => allowedPos.includes(id))) {
        recipients.add(row.user_id);
      }
      continue;
    }

    if (keywords.length > 0 && userPosNames.some((n) => keywords.some((kw) => matchesStageKeyword(n, kw)))) {
      recipients.add(row.user_id);
      continue;
    }

    if (allowedPos.length === 0 && keywords.length === 0 && ['OWNER', 'ADMIN', 'MANAGER'].includes(row.role)) {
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
  const stageRes = await executeYugabyteSql<{ row_id: string; id: string; status: string; availability_version: number }>(
    `SELECT cs.id AS row_id, cs.stage_id AS id, cs.status, cs.availability_version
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
      entityType: 'STAGE',
      entityId: rawStage.row_id,
      metadata: { stageId: rawStage.row_id },
      priority: 'URGENT',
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
        entityType: 'STAGE',
        entityId: st.chapter_stage_id,
        metadata: { stageId: st.chapter_stage_id },
        priority: 'URGENT',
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
    previous_assigned_active: boolean | null;
    availability_version: number;
  }>(
    `SELECT ws.id AS workflow_stage_id, ws.name, cs.previous_assigned_to,
            EXISTS(
              SELECT 1 FROM public.scan_members sm
               WHERE sm.scan_id = cs.scan_id
                 AND sm.user_id = cs.previous_assigned_to
                 AND COALESCE(sm.hidden_by_admin, false) = false
            ) AS previous_assigned_active,
            cs.availability_version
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
  if (st.previous_assigned_to && st.previous_assigned_active) recipients.add(st.previous_assigned_to);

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

export async function notifyStageReleasedToQueue(options: {
  stageId: string;
  actorId: string;
  reason?: string | null;
  platform?: any;
}) {
  const { stageId, actorId, reason, platform } = options;
  const stageRes = await executeYugabyteSql<{
    scan_id: string;
    production_chapter_id: string;
    workflow_stage_id: string;
    slug: string;
    name: string;
    availability_version: number;
  }>(
    `SELECT cs.scan_id,
            COALESCE(cs.production_chapter_id, cs.chapter_id) AS production_chapter_id,
            ws.id AS workflow_stage_id,
            ws.slug,
            ws.name,
            COALESCE(cs.availability_version, 1) AS availability_version
     FROM public.scan_chapter_stages cs
     JOIN public.scan_workflow_stages ws ON ws.id = cs.stage_id
     WHERE cs.id = $1
     LIMIT 1`,
    [stageId],
    platform?.env
  ).catch(() => ({ rows: [] }));

  const st = stageRes.rows[0];
  if (!st?.scan_id || !st.production_chapter_id) return;
  const ctx = await resolveChapterContext(st.scan_id, st.production_chapter_id, platform?.env);
  const recipients = await findEligibleUsersForWorkflowStage(st.scan_id, st.workflow_stage_id, st.slug, platform?.env);
  const deepLink = ctx.scan_slug
    ? `/scan/${ctx.scan_slug}?tab=pipeline&stage=${st.slug}`
    : `/scan?id=${st.scan_id}&tab=pipeline&stage=${st.slug}`;

  for (const recipientUserId of recipients) {
    if (recipientUserId === actorId) continue;
    await createScanNotification({
      recipientUserId,
      actorUserId: actorId,
      type: 'STAGE_READY',
      title: `Etapa devolvida à fila (${st.name}): ${ctx.work_title} Cap. #${ctx.chapter_number}`,
      body: reason
        ? `A etapa ${st.name} voltou para a fila disponível. Motivo: ${reason}`
        : `A etapa ${st.name} voltou para a fila disponível e já pode ser assumida na equipe.`,
      deepLink,
      scanId: st.scan_id,
      context: `${ctx.scan_name || 'Scan'} • ${st.name}`,
      meta: {
        Obra: ctx.work_title || 'Obra',
        Capítulo: `#${ctx.chapter_number}`,
        Etapa: st.name
      },
      entityType: 'STAGE',
      entityId: stageId,
      metadata: { stageId },
      priority: 'NORMAL',
      dedupeKey: `released:${stageId}:${recipientUserId}:v${st.availability_version}`,
      eventCategory: 'PIPELINE',
      platform
    }).catch((err) => console.error('notify_released_err:', err));
  }
}

export async function notifyStageDeadlineExtended(options: {
  stageId: string;
  actorId: string;
  newDueAt?: string | null;
  platform?: any;
}) {
  const { stageId, actorId, newDueAt, platform } = options;
  const stageRes = await executeYugabyteSql<{
    scan_id: string;
    production_chapter_id: string;
    assigned_to: string | null;
    assigned_active: boolean | null;
    due_at: string | null;
    extension_count: number;
    slug: string;
    name: string;
  }>(
    `SELECT cs.scan_id,
            COALESCE(cs.production_chapter_id, cs.chapter_id) AS production_chapter_id,
            cs.assigned_to,
            EXISTS(
              SELECT 1 FROM public.scan_members sm
               WHERE sm.scan_id = cs.scan_id
                 AND sm.user_id = cs.assigned_to
                 AND COALESCE(sm.hidden_by_admin, false) = false
            ) AS assigned_active,
            cs.due_at,
            COALESCE(cs.extension_count, 1) AS extension_count,
            ws.slug,
            ws.name
     FROM public.scan_chapter_stages cs
     JOIN public.scan_workflow_stages ws ON ws.id = cs.stage_id
     WHERE cs.id = $1
     LIMIT 1`,
    [stageId],
    platform?.env
  ).catch(() => ({ rows: [] }));

  const st = stageRes.rows[0];
  if (!st?.scan_id || !st.production_chapter_id) return;
  const ctx = await resolveChapterContext(st.scan_id, st.production_chapter_id, platform?.env);
  const dueLabel = (newDueAt || st.due_at)
    ? new Date(newDueAt || st.due_at || '').toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })
    : 'atualizado';

  const leadersRes = await executeYugabyteSql<{ user_id: string }>(
    `SELECT user_id FROM public.scan_members
     WHERE scan_id = $1 AND role IN ('OWNER', 'ADMIN', 'MANAGER') AND COALESCE(hidden_by_admin, false) = false`,
    [st.scan_id],
    platform?.env
  ).catch(() => ({ rows: [] }));

  const recipients = new Set<string>(leadersRes.rows.map((r) => r.user_id));
  if (st.assigned_to && st.assigned_active) recipients.add(st.assigned_to);

  const deepLink = ctx.scan_slug
    ? `/scan/${ctx.scan_slug}?tab=calendario`
    : `/scan?id=${st.scan_id}&tab=calendario`;

  for (const recipientUserId of recipients) {
    if (recipientUserId === actorId) continue;
    await createScanNotification({
      recipientUserId,
      actorUserId: actorId,
      type: 'DEADLINE_EXTENDED',
      title: `Prazo prorrogado (${st.name}): ${ctx.work_title} Cap. #${ctx.chapter_number}`,
      body: `O prazo desta etapa foi estendido até ${dueLabel} (horário de Brasília).`,
      deepLink,
      scanId: st.scan_id,
      context: `${ctx.scan_name || 'Scan'} • ${st.name}`,
      meta: {
        Obra: ctx.work_title || 'Obra',
        Capítulo: `#${ctx.chapter_number}`,
        Etapa: st.name,
        NovoPrazo: dueLabel
      },
      priority: 'NORMAL',
      dedupeKey: `extended:${stageId}:${recipientUserId}:${st.extension_count}`,
      eventCategory: 'PIPELINE',
      platform
    }).catch((err) => console.error('notify_extended_err:', err));
  }
}

export async function notifyChapterPublished(options: {
  scanId: string;
  productionChapterId: string;
  actorId: string;
  platform?: any;
}) {
  const { scanId, productionChapterId, actorId, platform } = options;
  const ctx = await resolveChapterContext(scanId, productionChapterId, platform?.env);

  const recRes = await executeYugabyteSql<{ user_id: string }>(
    `SELECT DISTINCT u_id AS user_id FROM (
       SELECT cs.assigned_to AS u_id
         FROM public.scan_chapter_stages cs
         JOIN public.scan_members sm ON sm.scan_id = cs.scan_id AND sm.user_id = cs.assigned_to AND COALESCE(sm.hidden_by_admin, false) = false
        WHERE cs.production_chapter_id = $1 AND cs.assigned_to IS NOT NULL
       UNION
       SELECT cs.completed_by AS u_id
         FROM public.scan_chapter_stages cs
         JOIN public.scan_members sm ON sm.scan_id = cs.scan_id AND sm.user_id = cs.completed_by AND COALESCE(sm.hidden_by_admin, false) = false
        WHERE cs.production_chapter_id = $1 AND cs.completed_by IS NOT NULL
       UNION
       SELECT user_id AS u_id FROM public.scan_members WHERE scan_id = $2 AND role IN ('OWNER', 'ADMIN', 'MANAGER') AND COALESCE(hidden_by_admin, false) = false
     ) t WHERE u_id IS NOT NULL`,
    [productionChapterId, scanId],
    platform?.env
  ).catch(() => ({ rows: [] }));

  const deepLink = ctx.scan_slug
    ? `/scan/${ctx.scan_slug}?tab=capitulo&chapterId=${productionChapterId}`
    : `/scan?id=${scanId}&tab=capitulo&chapterId=${productionChapterId}`;

  for (const row of recRes.rows) {
    if (row.user_id === actorId) continue;
    await createScanNotification({
      recipientUserId: row.user_id,
      actorUserId: actorId,
      type: 'SCAN_CHAPTER_PUBLISHED',
      title: `Capítulo publicado: ${ctx.work_title} Cap. #${ctx.chapter_number}`,
      body: `O capítulo #${ctx.chapter_number} de "${ctx.work_title}" foi publicado no catálogo oficial pela ${ctx.scan_name}.`,
      deepLink,
      scanId,
      context: `${ctx.scan_name || 'Scan'} • Publicação`,
      meta: {
        Obra: ctx.work_title || 'Obra',
        Capítulo: `#${ctx.chapter_number}`
      },
      priority: 'NORMAL',
      dedupeKey: `published:${productionChapterId}:${row.user_id}`,
      eventCategory: 'PIPELINE',
      platform
    }).catch((err) => console.error('notify_published_err:', err));
  }
}
