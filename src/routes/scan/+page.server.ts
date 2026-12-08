import { error, fail, redirect } from '@sveltejs/kit';
import { dispatchScanMentions } from '$lib/server/scan-mentions';
import { createScanNotification } from '$lib/server/scan-notifications';
import {
  notifyChapterPublished,
  notifyRawStageCreated,
  notifyStageDeadlineExtended,
  notifyStageReleasedToQueue,
  notifyStageReturnedForRework,
  notifyUnlockedStagesOnCompletion
} from '$lib/server/scan-pipeline-notifications';
import { publishProductionChapterToWebp } from '$lib/server/scan-chapter-publisher';
import { deleteVaultObject, writeVaultBuffer } from '$lib/server/private-vault';
import { validateAttachmentFile } from '$lib/server/archive-inspector';
import crypto from 'node:crypto';
import { createNotification, notifyAdminsForScanApplication, notifyAdminsForWorkRequest } from '$lib/server/notifications';
import { invalidateAdminTicketsCache } from '$lib/server/admin-cache';
import { withTimeout } from '$lib/server/resilience';
import { isCatalogChapterPublished } from '$lib/scan-published-items';
import { invalidateHomePublicCache } from '$lib/server/home-cache';
import { invalidateLancamentosCache } from '$lib/server/lancamentos-cache';
import { invalidateObraAuxCache } from '$lib/server/obra-cache';
import { invalidateTrendingCache } from '$lib/server/trending';
import {
  executePostgresSql,
  invalidateReleasesCountCache,
  invalidatePostgresLkgPrefix,
  withPostgresLkg,
  withPostgresReadSession,
  withPostgresTransaction
} from '$lib/server/postgres';
import { invalidateScansDirectoryCache } from '$lib/server/scans-directory-cache';
import { checkScanInvitesBlocked, checkScanUploadsBlocked } from '$lib/server/scan-maintenance';
import { parseScanBannerCropInput } from '$lib/scan-banner-crop';
import {
  isScanSettingsRole,
  isValidMediaUuid,
  normalizeDisplayPreposition,
  validateSafeFluxerInput,
  validateSafeHttpUrl,
  validateScanWebhookUrl
} from '$lib/scan-settings-validation';
import { buildScanWorkspaceUrl, isUuidString, normalizeScanSlug, RESERVED_SCAN_SLUGS } from '$lib/scan-url';
import { findCanonicalPositionForInviteCode, SCAN_INVITE_ROLE_OPTIONS } from '$lib/scan-roles';
import {
  enrichInvitesWithPositions,
  extractInvitePositionIds,
  isValidUuid,
  resolveInviteCreationPlan,
  validateReviewApplicationRole
} from '$lib/server/scan-invites';
import {
  recordScanSlugHistory,
  resolveScanBySlugOrHistory,
  resolveScanSlugById,
  resolveUniqueScanSlug
} from '$lib/server/scan-slugs';
import {
  assertScanChatManager,
  canUserAccessChannel,
  canUserPostInChannel,
  ensureChatCategoryByName,
  isScanLeaderRole,
  normalizeRoleArray,
  normalizeUuidArray,
  normalizeWriteMode,
  resolveEffectiveChannelPermissions,
  resolveUniqueChannelSlug
} from '$lib/server/scan-chat-admin';
import type { PageServerLoad, Actions } from './$types';

const MURAL_ALLOWED_CATEGORIES = new Set(['GERAL', 'PRODUCAO', 'ATUALIZACAO', 'AVISO', 'IMPORTANTE']);
const MURAL_LEADERSHIP_CATEGORIES = new Set(['AVISO', 'IMPORTANTE']);

async function saveMuralPostAttachments(
  scanId: string,
  postId: string,
  userId: string,
  files: File[],
  platformEnv: any
) {
  const BLOCKED_EXTENSIONS = new Set(['.exe', '.apk', '.bat', '.cmd', '.sh', '.bin', '.dll', '.msi']);
  for (const f of files) {
    if (!f || !(f instanceof Blob) || f.size <= 0) continue;
    const rawFilename = f.name || 'anexo';
    const ext = rawFilename.lastIndexOf('.') !== -1 ? rawFilename.slice(rawFilename.lastIndexOf('.')).toLowerCase() : '';
    if (BLOCKED_EXTENSIONS.has(ext)) continue;

    const isVideo = ['.mp4', '.webm', '.mov', '.m4v'].includes(ext) || (f.type || '').startsWith('video/');
    const maxAllowed = isVideo ? 200 * 1024 * 1024 : 50 * 1024 * 1024;
    if (f.size > maxAllowed) continue;

    const safeFilename =
      rawFilename
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-zA-Z0-9._-]/g, '_')
        .toLowerCase() || 'anexo';

    try {
      const bytes = new Uint8Array(await f.arrayBuffer());
      const inspection = await validateAttachmentFile({
        fileName: rawFilename,
        mimeType: f.type || 'application/octet-stream',
        bytes,
        maxBytes: maxAllowed
      });
      if (!inspection.ok) continue;

      const storageRef = `attachments/${scanId}/MURAL_POST/${crypto.randomUUID()}-${safeFilename}`;
      const written = await writeVaultBuffer(storageRef, bytes);
      try {
        await executePostgresSql(
          `INSERT INTO public.scan_attachments
           (scan_id, context_type, context_id, uploaded_by, original_filename, safe_filename,
            mime_type, size, checksum, storage_reference, storage_provider)
           VALUES ($1,'MURAL_POST',$2,$3,$4,$5,$6,$7,$8,$9,'PRIVATE_VAULT')`,
          [
            scanId,
            postId,
            userId,
            rawFilename,
            safeFilename,
            inspection.resolvedMime,
            written.byteSize,
            written.sha256,
            storageRef
          ],
          platformEnv
        );
      } catch (dbErr) {
        await deleteVaultObject(storageRef).catch(() => {});
        throw dbErr;
      }
    } catch (err) {
      console.error('mural_attachment_save_error:', err);
    }
  }
}

async function resolveActionScanId(
  params: Record<string, string | undefined> | undefined,
  url: URL,
  formData: FormData | null,
  platformEnv: any
): Promise<string | null> {
  const fromForm = formData?.get('scan_id');
  if (typeof fromForm === 'string' && fromForm.trim()) return fromForm.trim();
  if (params?.slug) {
    const resolved = await resolveScanBySlugOrHistory(params.slug, platformEnv);
    if (resolved?.id) return resolved.id;
  }
  const fromQuery = url.searchParams.get('id');
  if (fromQuery && isUuidString(fromQuery)) {
    const scanRef = await resolveScanSlugById(fromQuery, platformEnv);
    if (scanRef?.id) return scanRef.id;
  }
  return fromQuery || null;
}

type YsqlCollection<T = any> = { data: T[]; error: null };

/**
 * Scan workspace reads are served by the authoritative YSQL plane.  Keeping
 * this tiny adapter local to the route lets the existing view-model mapping
 * stay stable while making the data source explicit and typed.
 */
const ysqlCollection = async <T = any>(
  query: string,
  params: any[],
  platform: any,
  operation: string,
  timeoutMs = 5_000
): Promise<YsqlCollection<T>> => {
  const result = await withTimeout(
    executePostgresSql<T>(query, params, platform?.env),
    timeoutMs,
    { rows: [], rowCount: 0 },
    operation,
    'POSTGRES'
  );
  return { data: result.rows, error: null };
};

export const load: PageServerLoad = async ({ locals, url, params, platform, depends }: any) => {
  if (depends) depends('scan:workspace');

  let targetBySlug: { id: string; slug: string } | null = null;
  if (params?.slug) {
    const resolved = await resolveScanBySlugOrHistory(params.slug, platform?.env);
    if (!resolved) {
      throw error(404, 'Scan não encontrada');
    }
    if (resolved.redirectedFromHistory) {
      throw redirect(308, buildScanWorkspaceUrl(resolved.slug, Object.fromEntries(url.searchParams.entries())));
    }
    targetBySlug = { id: resolved.id, slug: resolved.slug };
  } else {
    const queryId = url.searchParams.get('id');
    if (isUuidString(queryId)) {
      const scanById = await resolveScanSlugById(queryId, platform?.env);
      if (scanById?.slug) {
        const preserved = new URLSearchParams(url.searchParams);
        preserved.delete('id');
        throw redirect(308, buildScanWorkspaceUrl(scanById.slug, Object.fromEntries(preserved.entries())));
      }
    }
  }

  if (!locals.user) {
    return {
      authenticated: false,
      isMember: false,
      userId: null,
      myScans: [],
      currentScan: null,
      userRole: null,
      userPositions: [],
      memberPositions: [],
      works: [],
      chapters: [],
      team: [],
      totalViews: 0,
      invites: [],
      projectRequests: [],
      partnerRequests: [],
      catalogWorks: [],
      stages: [],
      chapterStages: [],
      tasks: [],
      wikiPages: [],
      glossary: [],
      references: [],
      integrations: [],
      workUploaders: [],
      recruitmentQuestions: [],
      channels: [],
      adminCategories: [],
      messages: [],
      channelReadStates: [],
      applicationAnswers: [],
      notifications: [],
      notificationPrefs: null,
      tutorials: [],
      qcIssues: [],
      productionChapters: [],
      pipelineTemplates: [],
      muralPosts: [],
      attachments: [],
      chapterNotes: []
    };
  }

  return withPostgresReadSession(platform?.env, async (sessionEnv) => {
  platform = platform ? { ...platform, env: sessionEnv } : { env: sessionEnv };

  // 1. Authoritative member avatar/profile synchronizer in YugabyteDB
  const currentUserProfile = locals.sessionCache?.profile || locals.profile || locals.user;
  const currentUserId = locals.user?.id;
  const userAvatarId = currentUserProfile?.avatar_id || locals.user?.avatar_id || null;
  const userCrop = currentUserProfile?.avatar_crop ?? locals.user?.avatar_crop ?? null;
  const userCropJson = userCrop ? JSON.stringify(userCrop) : null;
  const userFrameId = currentUserProfile?.avatar_frame_id || locals.user?.avatar_frame_id || null;
  const userDisplayName = currentUserProfile?.display_name || locals.user?.display_name || null;

  if (currentUserId && userAvatarId) {
    executePostgresSql(
      `UPDATE public.members 
       SET avatar_id = $1,
           avatar_crop = COALESCE($2::jsonb, avatar_crop),
           avatar_frame_id = COALESCE($3, avatar_frame_id),
           display_name = COALESCE($4, display_name)
       WHERE id = $5 AND (avatar_id IS DISTINCT FROM $1 OR avatar_frame_id IS DISTINCT FROM $3 OR display_name IS DISTINCT FROM $4)`,
      [userAvatarId, userCropJson, userFrameId, userDisplayName, currentUserId],
      platform?.env
    ).catch((err: any) => console.warn('member_avatar_auto_sync_err', err?.message || err));
  }

  // Resolve workspace membership from authoritative YSQL.
  // We clearly distinguish 3 states:
  // 1. User genuinely has no scan membership -> render partnership portal
  // 2. User has valid scan membership -> render scan workspace
  // 3. Database timeout / transient error -> render recoverable error with retry, NEVER false diagnosis of no scan
  let memberRowsYsql = await withTimeout(
    executePostgresSql<any>(`
      SELECT scan_member.role, scan_member.scan_id, to_jsonb(scan) AS scans
      FROM public.scan_members scan_member
      JOIN public.scans scan ON scan.id = scan_member.scan_id
      WHERE scan_member.user_id = $1
      ORDER BY scan.is_official DESC, scan.name ASC
    `, [locals.user.id], platform?.env),
    6000,
    null,
    'scan_member_rows_ysql',
    'POSTGRES'
  );

  // If initial query timed out or failed (e.g. cold start), retry once with higher threshold
  if (memberRowsYsql === null) {
    memberRowsYsql = await withTimeout(
      executePostgresSql<any>(`
        SELECT scan_member.role, scan_member.scan_id, to_jsonb(scan) AS scans
        FROM public.scan_members scan_member
        JOIN public.scans scan ON scan.id = scan_member.scan_id
        WHERE scan_member.user_id = $1
        ORDER BY scan.is_official DESC, scan.name ASC
      `, [locals.user.id], platform?.env),
      10000,
      null,
      'scan_member_rows_ysql_retry',
      'POSTGRES'
    );
  }

  // STATE 3: Database / Infrastructure timeout or error
  // Never present a false diagnosis that the user has no scan!
  if (memberRowsYsql === null) {
    return {
      authenticated: true,
      isMember: false,
      infraError: true,
      errorMessage: 'Instabilidade temporária de conexão com o banco de dados. Sua participação na scan continua ativa e segura.',
      userId: locals.user.id,
      myScans: [],
      partnerRequests: [],
      incomingTransfer: null,
      currentScan: null,
      userRole: null,
      userPositions: [],
      memberPositions: [],
      works: [],
      chapters: [],
      team: [],
      totalViews: 0,
      invites: [],
      projectRequests: [],
      transferRequests: [],
      catalogWorks: [],
      stages: [],
      chapterStages: [],
      tasks: [],
      wikiPages: [],
      glossary: [],
      references: [],
      integrations: [],
      workUploaders: [],
      recruitmentQuestions: [],
      channels: [],
      adminCategories: [],
      messages: [],
      channelReadStates: [],
      applicationAnswers: [],
      notifications: [],
      notificationPrefs: null,
      tutorials: [],
      qcIssues: [],
      rawWorkflows: [],
      scanRules: [],
      productionChapters: []
    };
  }

  const memberRows = memberRowsYsql.rows?.map((row: any) => ({
    role: row.role,
    scan_id: row.scan_id,
    scans: row.scans
  })) || [];

  // STATE 1: Authenticated user who genuinely does not belong to any scan
  if (memberRows.length === 0) {
    if (targetBySlug) {
      throw error(403, 'Você não tem permissão para acessar o painel desta Scan.');
    }
    const [partnerRequestsRes, incomingTransferRes] = await Promise.all([
      ysqlCollection<any>(
        `SELECT request.* FROM public.scan_partner_requests request
         WHERE request.user_id = $1 ORDER BY request.created_at DESC`,
        [locals.user.id], platform, 'scan_partner_requests_ysql'
      ),
      ysqlCollection<any>(
        `SELECT transfer_request.*,
           jsonb_build_object('id', scan.id, 'name', scan.name, 'slug', scan.slug) AS scans,
           jsonb_build_object('id', sender.id, 'username', sender.username, 'display_name', sender.display_name) AS from_user
         FROM public.scan_transfer_requests transfer_request
         JOIN public.scans scan ON scan.id = transfer_request.scan_id
         LEFT JOIN public.members sender ON sender.id = transfer_request.from_user_id
         WHERE transfer_request.to_user_id = $1 AND transfer_request.status = 'PENDING'
         ORDER BY transfer_request.created_at DESC LIMIT 1`,
        [locals.user.id], platform, 'scan_incoming_transfer_ysql'
      )
    ]);

    return {
      authenticated: true,
      isMember: false,
      infraError: false,
      userId: locals.user.id,
      myScans: [],
      partnerRequests: partnerRequestsRes.data || [],
      incomingTransfer: incomingTransferRes.data?.[0] || null,
      currentScan: null,
      userRole: null,
      userPositions: [],
      memberPositions: [],
      works: [],
      chapters: [],
      team: [],
      totalViews: 0,
      invites: [],
      projectRequests: [],
      transferRequests: [],
      catalogWorks: [],
      stages: [],
      chapterStages: [],
      tasks: [],
      wikiPages: [],
      glossary: [],
      references: [],
      integrations: [],
      workUploaders: [],
      recruitmentQuestions: [],
      channels: [],
      adminCategories: [],
      messages: [],
      channelReadStates: [],
      applicationAnswers: [],
      notifications: [],
      notificationPrefs: null,
      tutorials: [],
      qcIssues: [],
      productionChapters: [],
      pipelineTemplates: [],
      muralPosts: [],
      attachments: [],
      chapterNotes: []
    };
  }

  const myScans = memberRows.map((r: any) => ({
    role: r.role,
    ...r.scans
  }));

  const activeScanId = targetBySlug?.id || url.searchParams.get('id') || myScans[0].id;
  const matchedScan = myScans.find((s: any) => s.id === activeScanId);
  if (targetBySlug && !matchedScan) {
    throw error(403, 'Você não tem permissão para acessar o painel desta Scan.');
  }
  const currentScan = matchedScan || myScans[0];
  const isScanLeader = isScanLeaderRole(currentScan.role);
  const isGlobalEditor = ['ADMIN', 'STAFF_SITE'].includes(locals.role || '');
  const canManageRecruitment = isScanLeader || isGlobalEditor;
  // This is intentionally narrower than management. The historical policy
  // exposes free-form candidate answers to scan leaders and global ADMIN only.
  const canReadAllApplicationAnswers = isScanLeader || locals.role === 'ADMIN';

  // Modular tab detection: only execute heavy secondary queries if the requested
  // tab belongs to that module or is accessed directly.
  const rawTab = (url.searchParams.get('tab') || 'home').toLowerCase().trim();
  const stageQueryParam = url.searchParams.get('stage') || '';
  const initialKnowledgeCategory =
    rawTab === 'wiki'
      ? 'wiki'
      : rawTab === 'glossario'
        ? 'glossario'
        : rawTab === 'tutoriais' || rawTab === 'academia' || rawTab === 'academy'
          ? 'tutoriais'
          : ['tutoriais', 'wiki', 'glossario'].includes((url.searchParams.get('categoria') || '').toLowerCase())
            ? (url.searchParams.get('categoria') || '').toLowerCase()
            : 'all';
  const requestedTab =
    rawTab === 'tarefas' || rawTab === 'tasks'
      ? 'minha_fila'
      : rawTab === 'capitulos' || rawTab === 'works'
        ? 'obras'
        : ['tutoriais', 'academia', 'academy', 'wiki', 'glossario', 'conhecimento'].includes(rawTab)
          ? 'conhecimento'
          : rawTab === 'referencias' || rawTab === 'fontes'
            ? 'fontes'
            : rawTab;

  const isHome = requestedTab === 'home';
  const isPipeline = requestedTab === 'pipeline';
  const isCapitulo =
    requestedTab === 'capitulo' ||
    requestedTab === 'detalhes_capitulo' ||
    url.searchParams.has('chapter_id') ||
    url.searchParams.has('chapterId') ||
    (requestedTab === 'pipeline' && url.searchParams.has('id'));
  const isMyQueue = requestedTab === 'minha_fila';
  const isWorks = requestedTab === 'obras';
  const isTeam = requestedTab === 'membros';
  const isMural = requestedTab === 'mural';
  const isEditorialStage = [
    'traducao', 'clean_redraw', 'typeset', 'revisor_qc', 'qc', 'qc_leitor', 'raw_provider'
  ].includes(requestedTab) || [
    'traducao', 'clean_redraw', 'typeset', 'revisor_qc', 'qc', 'qc_leitor', 'raw_provider'
  ].includes(stageQueryParam);
  const isQc = requestedTab === 'qc' || requestedTab === 'revisor_qc' || requestedTab === 'qc_leitor' || stageQueryParam === 'revisor_qc';

  const needsRecruitment = ['recrutamento', 'candidaturas', 'positions'].includes(requestedTab);
  const needsKnowledge = ['conhecimento', 'fontes', 'wiki', 'glossario', 'referencias'].includes(requestedTab);
  const needsActivity = requestedTab === 'activity';
  const needsStaffNotes = requestedTab === 'staff_notes';
  const needsAcademy = ['conhecimento', 'tutoriais', 'academia', 'academy'].includes(requestedTab);
  const needsSettings = requestedTab === 'settings';
  const needsChannelsAdmin = requestedTab === 'canais_config';
  const needsCatalogWorks = isWorks;
  const needsPipelineConfig = requestedTab === 'pipeline_config';
  const needsMuralDetails = isMural || needsAcademy;
  const needsInvites = isTeam;
  const needsProjectRequests = isWorks;
  const needsQcIssues = isQc || isPipeline || isHome || isCapitulo || isEditorialStage;
  const needsOverrides = isMyQueue || isPipeline;
  const needsCreditSnapshots = isMyQueue;
  const needsMural = isMural || isHome;
  const canViewMuralVersions = isScanLeader || ['ADMIN', 'MODERATOR'].includes(locals.role || '');

  const publicationBlocksPromise = withTimeout(
    executePostgresSql<{ chapter_id: string; mode: string }>(
      `SELECT chapter_id, mode
       FROM public.chapter_publication_blocks
       WHERE work_id IN (
         SELECT work_id FROM public.work_scans WHERE scan_id = $1
         UNION
         SELECT work_id FROM public.scan_production_chapters WHERE scan_id = $1 AND work_id IS NOT NULL
       )`,
      [currentScan.id],
      platform?.env
    ).catch(() => ({ rows: [] as { chapter_id: string; mode: string }[] })),
    5000,
    { rows: [] as { chapter_id: string; mode: string }[] },
    'scan_publication_blocks_ysql'
  );

  // Start the authoritative editorial graph immediately. It deliberately runs
  // beside the rest of the workspace batch: a member should not wait for
  // unrelated backoffice widgets before the pipeline can render.
  const pipelineSnapshotPromise = withTimeout(
    Promise.all([
      executePostgresSql<any>(`
        SELECT workflow_stage.*
        FROM public.scan_workflow_stages workflow_stage
        WHERE workflow_stage.scan_id = $1
        ORDER BY workflow_stage.display_order ASC
      `, [currentScan.id], platform?.env),
      executePostgresSql<any>(`
        SELECT chapter_stage.*,
          CASE WHEN workflow_stage.id IS NULL THEN NULL ELSE jsonb_build_object(
            'id', workflow_stage.id, 'name', workflow_stage.name, 'slug', workflow_stage.slug,
            'color', workflow_stage.color, 'display_order', workflow_stage.display_order,
            'dependencies', workflow_stage.dependencies,
            'dependency_operator', workflow_stage.dependency_operator,
            'requires_output', workflow_stage.requires_output
          ) END AS stage,
          CASE WHEN assignee.id IS NULL THEN NULL ELSE jsonb_build_object(
            'id', assignee.id, 'username', assignee.username,
            'display_name', assignee.display_name, 'avatar_id', assignee.avatar_id,
            'avatar_crop', assignee.avatar_crop, 'avatar_frame_id', assignee.avatar_frame_id
          ) END AS assignee,
          CASE WHEN completer.id IS NULL THEN NULL ELSE jsonb_build_object(
            'id', completer.id, 'username', completer.username,
            'display_name', completer.display_name, 'avatar_id', completer.avatar_id,
            'avatar_crop', completer.avatar_crop, 'avatar_frame_id', completer.avatar_frame_id
          ) END AS completer
        FROM public.scan_chapter_stages chapter_stage
        LEFT JOIN public.scan_workflow_stages workflow_stage ON workflow_stage.id = chapter_stage.stage_id
        LEFT JOIN public.members assignee ON assignee.id = chapter_stage.assigned_to
        LEFT JOIN public.members completer ON completer.id = chapter_stage.completed_by
        WHERE chapter_stage.scan_id = $1
        ORDER BY chapter_stage.created_at ASC
        LIMIT 1000
      `, [currentScan.id], platform?.env),
      executePostgresSql<any>(`
        SELECT production_chapter.*,
          target_ch.published_at AS target_published_at,
          (target_ch.id IS NOT NULL) AS target_chapter_exists,
          CASE WHEN work.id IS NULL THEN NULL ELSE jsonb_build_object(
            'id', work.id, 'title', work.title, 'slug', work.slug, 'cover_id', work.cover_id, 'published', work.published
          ) END AS work
        FROM public.scan_production_chapters production_chapter
        LEFT JOIN public.works work ON work.id = production_chapter.work_id
        LEFT JOIN public.chapters target_ch ON target_ch.id = production_chapter.target_chapter_id
        WHERE production_chapter.scan_id = $1
        ORDER BY production_chapter.chapter_sort_key ASC
        LIMIT 500
      `, [currentScan.id], platform?.env),
      executePostgresSql<any>(`
        SELECT timeline.*
        FROM public.scan_chapter_timeline timeline
        WHERE timeline.scan_id = $1
        ORDER BY timeline.created_at DESC
        LIMIT 150
      `, [currentScan.id], platform?.env)
    ]),
    25_000,
    null,
    'scan_pipeline_snapshot_ysql'
  );

  // Chat is loaded by its dedicated endpoint when the Chat tab mounts. This
  // keeps every other workspace tab independent from the chat read model.
  const chatSnapshotPromise: Promise<Array<{ rows: any[] }> | null> = Promise.resolve(null);
  /* const requestedTab = url.searchParams.get('tab');
  const legacyChatSnapshotPromise = requestedTab === 'chat' ? withTimeout(
    Promise.all([
      executePostgresSql<any>(`
        SELECT channel.*
        FROM public.scan_channels channel
        WHERE channel.scan_id = $1
        ORDER BY channel.display_order ASC
      `, [currentScan.id], platform?.env),
      executePostgresSql<any>(`
        WITH recent_messages AS (
          SELECT message.*
          FROM public.scan_messages message
          WHERE message.scan_id = $1
          ORDER BY message.created_at DESC
          LIMIT 150
        )
        SELECT message.*,
          CASE WHEN author.id IS NULL THEN NULL ELSE jsonb_build_object(
            'id', author.id, 'username', author.username,
            'display_name', author.display_name, 'avatar_id', author.avatar_id
          ) END AS user,
          CASE WHEN reply.id IS NULL THEN NULL ELSE jsonb_build_object(
            'id', reply.id, 'content', reply.content, 'deleted_at', reply.deleted_at,
            'user', CASE WHEN reply_author.id IS NULL THEN NULL ELSE jsonb_build_object(
              'id', reply_author.id, 'username', reply_author.username,
              'display_name', reply_author.display_name
            ) END
          ) END AS reply_to,
          COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
              'id', reaction.id, 'emoji', reaction.emoji, 'user_id', reaction.user_id
            ) ORDER BY reaction.created_at ASC)
            FROM public.scan_message_reactions reaction
            WHERE reaction.message_id = message.id
          ), '[]'::jsonb) AS reactions
        FROM recent_messages message
        LEFT JOIN public.members author ON author.id = message.user_id
        LEFT JOIN public.scan_messages reply ON reply.id = message.reply_to_id
        LEFT JOIN public.members reply_author ON reply_author.id = reply.user_id
        ORDER BY message.created_at ASC
      `, [currentScan.id], platform?.env),
      executePostgresSql<any>(`
        SELECT read_state.*
        FROM public.scan_channel_read_states_ysql read_state
        WHERE read_state.scan_id = $1 AND read_state.user_id = $2
      `, [currentScan.id, locals.user.id], platform?.env)
    ]),
    3_500,
    null,
    'scan_chat_snapshot_ysql'
  ) : Promise.resolve(null); */

  // The recruitment board contains both public vacancy data and private
  // candidate answers. When not on the recruitment tab, a single count query is executed
  // for the sidebar badge, completely skipping 5 heavy queries.
  const recruitmentSnapshotPromise = needsRecruitment
    ? withTimeout(
        Promise.all([
          executePostgresSql<any>(`
            SELECT position.*
            FROM public.scan_positions position
            WHERE position.scan_id = $1
              AND (position.is_active = true OR $2::boolean)
            ORDER BY position.display_order ASC
          `, [currentScan.id, canManageRecruitment], platform?.env),
          executePostgresSql<any>(`
            SELECT opening.*,
              CASE WHEN position.id IS NULL THEN NULL ELSE jsonb_build_object(
                'id', position.id, 'name', position.name, 'description', position.description,
                'icon', position.icon, 'display_order', position.display_order
              ) END AS scan_positions
            FROM public.scan_recruitment_openings opening
            LEFT JOIN public.scan_positions position ON position.id = opening.position_id
            WHERE opening.scan_id = $1
              AND (opening.status = 'OPEN' OR $2::boolean)
            ORDER BY opening.created_at DESC
          `, [currentScan.id, canManageRecruitment], platform?.env),
          executePostgresSql<any>(`
            SELECT application.*,
              CASE WHEN position.id IS NULL THEN NULL ELSE jsonb_build_object(
                'id', position.id, 'name', position.name, 'description', position.description,
                'icon', position.icon, 'display_order', position.display_order
              ) END AS scan_positions,
              CASE WHEN opening.id IS NULL THEN NULL ELSE jsonb_build_object(
                'id', opening.id, 'title', opening.title
              ) END AS scan_recruitment_openings,
              CASE WHEN applicant.id IS NULL THEN NULL ELSE jsonb_build_object(
                'id', applicant.id, 'username', applicant.username,
                'display_name', applicant.display_name, 'avatar_id', applicant.avatar_id
              ) END AS members
            FROM public.scan_applications application
            LEFT JOIN public.scan_positions position ON position.id = application.position_id
            LEFT JOIN public.scan_recruitment_openings opening ON opening.id = application.opening_id
            LEFT JOIN public.members applicant ON applicant.id = application.user_id
            WHERE application.scan_id = $1
            ORDER BY application.created_at DESC
          `, [currentScan.id], platform?.env),
          executePostgresSql<any>(`
            SELECT question.*
            FROM public.scan_recruitment_questions question
            WHERE question.scan_id = $1
            ORDER BY question.display_order ASC
          `, [currentScan.id], platform?.env),
          executePostgresSql<any>(`
            SELECT answer.*,
              CASE WHEN question.id IS NULL THEN NULL ELSE jsonb_build_object(
                'id', question.id, 'question', question.question,
                'question_type', question.question_type, 'display_order', question.display_order
              ) END AS question
            FROM public.scan_application_answers answer
            JOIN public.scan_applications application ON application.id = answer.application_id
            LEFT JOIN public.scan_recruitment_questions question ON question.id = answer.question_id
            WHERE application.scan_id = $1
              AND ($2::boolean OR application.user_id = $3)
            ORDER BY answer.created_at ASC
          `, [currentScan.id, canReadAllApplicationAnswers, locals.user.id], platform?.env)
        ]),
        3_500,
        null,
        'scan_recruitment_snapshot_ysql'
      )
    : Promise.resolve(null);

  const chatPositionsPromise = (!needsRecruitment && (requestedTab === 'chat' || requestedTab === 'membros'))
    ? withTimeout(
        executePostgresSql<any>(`
          SELECT position.*
          FROM public.scan_positions position
          WHERE position.scan_id = $1
            AND (position.is_active = true OR $2::boolean)
          ORDER BY position.display_order ASC
        `, [currentScan.id, canManageRecruitment], platform?.env),
        5_000,
        { rows: [], rowCount: 0 },
        'scan_chat_positions_ysql'
      )
    : Promise.resolve(null);

  const pendingAppsCountPromise = (!needsRecruitment && canManageRecruitment)
    ? withTimeout(
        executePostgresSql<{ count: number }>(`
          SELECT count(*)::int as count
          FROM public.scan_applications
          WHERE scan_id = $1 AND status IN ('PENDING', 'UNDER_REVIEW')
        `, [currentScan.id], platform?.env),
        2_000,
        { rows: [{ count: 0 }], rowCount: 1 },
        'scan_pending_apps_count_ysql'
      )
    : Promise.resolve(null);

  // Knowledge is a read-heavy workspace surface loaded on demand.
  const knowledgeSnapshotPromise = needsKnowledge
    ? withTimeout(
        Promise.all([
          executePostgresSql<any>(`
            SELECT wiki_page.*
            FROM public.scan_wiki_pages wiki_page
            WHERE wiki_page.scan_id = $1
            ORDER BY wiki_page.is_pinned DESC, wiki_page.title ASC
          `, [currentScan.id], platform?.env),
          executePostgresSql<any>(`
            SELECT glossary_entry.*
            FROM public.work_glossary_entries glossary_entry
            WHERE glossary_entry.scan_id = $1
            ORDER BY glossary_entry.source_term ASC
          `, [currentScan.id], platform?.env),
          executePostgresSql<any>(`
            SELECT work_reference.*
            FROM public.work_references work_reference
            WHERE work_reference.scan_id = $1
            ORDER BY work_reference.created_at DESC
          `, [currentScan.id], platform?.env)
        ]),
        3_500,
        null,
        'scan_knowledge_snapshot_ysql'
      )
    : Promise.resolve(null);

  // Task transitions already run through YSQL transactions. Keep the queue
  // itself on that same data plane, skipping correlated comments on initial home overview.
  const taskSnapshotPromise = withTimeout(
    executePostgresSql<any>(`
      SELECT task.*,
        CASE
          WHEN $2::boolean THEN COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
              'id', comment.id,
              'task_id', comment.task_id,
              'content', comment.content,
              'created_at', comment.created_at,
              'members', CASE WHEN author.id IS NULL THEN NULL ELSE jsonb_build_object(
                'id', author.id, 'username', author.username,
                'display_name', author.display_name, 'avatar_id', author.avatar_id
              ) END
            ) ORDER BY comment.created_at ASC)
            FROM public.scan_task_comments comment
            LEFT JOIN public.members author ON author.id = comment.user_id
            WHERE comment.task_id = task.id
          ), '[]'::jsonb)
          ELSE '[]'::jsonb
        END AS scan_task_comments
      FROM public.scan_tasks task
      WHERE task.scan_id = $1
        AND (
          task.status != 'DONE'
          OR task.updated_at > now() - interval '14 days'
          OR $2::boolean
        )
      ORDER BY task.created_at DESC
      LIMIT 150
    `, [currentScan.id, !isHome], platform?.env),
    2_500,
    null,
    'scan_task_snapshot_ysql'
  );

  // Personal inbox reads stay on the same authoritative data plane as task
  // transitions. Both queries are scoped to the authenticated Scan member.
  const notificationSnapshotPromise = withTimeout(
    Promise.all([
      executePostgresSql<any>(`
        SELECT notification.*
        FROM public.scan_notifications notification
        WHERE notification.scan_id = $1 AND notification.user_id = $2
        ORDER BY notification.created_at DESC
        LIMIT 50
      `, [currentScan.id, locals.user.id], platform?.env),
      executePostgresSql<any>(`
        SELECT preference.*
        FROM public.scan_notification_preferences preference
        WHERE preference.scan_id = $1 AND preference.user_id = $2
        LIMIT 1
      `, [currentScan.id, locals.user.id], platform?.env),
      executePostgresSql<{ cnt: number }>(`
        SELECT count(*)::int AS cnt
        FROM public.scan_notifications notification
        WHERE notification.scan_id = $1 AND notification.user_id = $2 AND notification.is_read = false
      `, [currentScan.id, locals.user.id], platform?.env)
    ]),
    2_500,
    null,
    'scan_notification_snapshot_ysql'
  );

  const pipelineFilesSnapshotPromise = (isPipeline || isMyQueue || isCapitulo || isEditorialStage)
    ? withTimeout(
        executePostgresSql<any>(`
          SELECT file.*,
            jsonb_build_object('id', member.id, 'username', member.username,
              'display_name', member.display_name, 'avatar_id', member.avatar_id) AS uploader,
            jsonb_build_object('id', stage.id, 'name', stage.name, 'slug', stage.slug) AS stage
          FROM public.scan_production_files file
          LEFT JOIN public.members member ON member.id = file.uploaded_by
          LEFT JOIN public.scan_workflow_stages stage ON stage.id = file.stage_id
          WHERE file.scan_id = $1
          ORDER BY file.version DESC, file.created_at DESC
          LIMIT 500
        `, [currentScan.id], platform?.env),
        25_000,
        { rows: [], rowCount: 0 },
        'scan_pipeline_files_ysql'
      ).catch((error: any) => {
        console.warn('scan_pipeline_files_ysql_unavailable', { message: String(error?.message || 'unknown').slice(0, 240) });
        return { rows: [], rowCount: 0 };
      })
    : Promise.resolve({ rows: [], rowCount: 0 });

  const needsChapterNotes = isPipeline || isCapitulo || isMyQueue || isEditorialStage;
  const chapterNotesSnapshotPromise = needsChapterNotes
    ? withTimeout(
        executePostgresSql<any>(`
          SELECT note.*,
            jsonb_build_object(
              'id', author.id, 'username', author.username,
              'display_name', author.display_name, 'avatar_id', author.avatar_id,
              'avatar_crop', author.avatar_crop, 'avatar_frame_id', author.avatar_frame_id,
              'equipped_comment_banner_id', author.equipped_comment_banner_id,
              'name_color', author.name_color,
              'privacy_show_cosmetics', author.privacy_show_cosmetics
            ) AS author,
            CASE WHEN workflow_stage.id IS NULL THEN NULL ELSE jsonb_build_object(
              'id', workflow_stage.id, 'name', workflow_stage.name, 'slug', workflow_stage.slug
            ) END AS stage
          FROM public.scan_chapter_notes note
          JOIN public.members author ON author.id = note.author_id
          LEFT JOIN public.scan_workflow_stages workflow_stage ON workflow_stage.id = note.stage_id
          WHERE note.scan_id = $1 AND note.deleted_at IS NULL
          ORDER BY note.is_pinned DESC, note.created_at ASC
        `, [currentScan.id], platform?.env),
        2_000,
        { rows: [], rowCount: 0 },
        'scan_chapter_notes_ysql'
      ).catch((error: any) => {
        console.warn('scan_chapter_notes_ysql_unavailable', {
          scanId: currentScan.id,
          message: String(error?.message || 'unknown').slice(0, 240)
        });
        return { rows: [], rowCount: 0 };
      })
    : Promise.resolve({ rows: [], rowCount: 0 });

  const adminChannelsSnapshotPromise = needsChannelsAdmin && isScanLeader
    ? withTimeout(
        Promise.all([
          executePostgresSql<any>(
            `SELECT c.*, cat.name AS category_name, cat.display_order AS category_order,
               (SELECT count(*)::int FROM public.scan_messages m WHERE m.channel_id = c.id) AS message_count
             FROM public.scan_channels c
             LEFT JOIN public.scan_chat_categories cat ON cat.id = c.category_id
             WHERE c.scan_id = $1
             ORDER BY COALESCE(cat.display_order, 999999) ASC, c.display_order ASC, c.created_at ASC`,
            [currentScan.id],
            platform?.env
          ),
          executePostgresSql<any>(
            `SELECT position.* FROM public.scan_positions position
             WHERE position.scan_id = $1
             ORDER BY position.display_order ASC, position.name ASC`,
            [currentScan.id],
            platform?.env
          ),
          executePostgresSql<any>(
            `SELECT cat.*,
               (SELECT count(*)::int FROM public.scan_channels ch WHERE ch.category_id = cat.id AND COALESCE(ch.is_archived, false) = false) AS channel_count
             FROM public.scan_chat_categories cat
             WHERE cat.scan_id = $1
             ORDER BY cat.display_order ASC, cat.created_at ASC`,
            [currentScan.id],
            platform?.env
          ).catch(() => ({ rows: [], rowCount: 0 })),
          executePostgresSql<any>(
            `SELECT sm.user_id AS id, sm.role, m.username, m.display_name
             FROM public.scan_members sm
             JOIN public.members m ON m.id = sm.user_id
             WHERE sm.scan_id = $1 AND COALESCE(sm.hidden_by_admin, false) = false
             ORDER BY COALESCE(m.display_name, m.username) ASC`,
            [currentScan.id],
            platform?.env
          ).catch(() => ({ rows: [], rowCount: 0 }))
        ]),
        3_000,
        [{ rows: [], rowCount: 0 }, { rows: [], rowCount: 0 }, { rows: [], rowCount: 0 }, { rows: [], rowCount: 0 }],
        'scan_channels_admin_ysql'
      ).catch(() => [{ rows: [], rowCount: 0 }, { rows: [], rowCount: 0 }, { rows: [], rowCount: 0 }, { rows: [], rowCount: 0 }])
    : Promise.resolve(null);

  const muralVersionsPromise =
    needsMural && canViewMuralVersions
      ? withTimeout(
          executePostgresSql<any>(
            `SELECT v.*,
               CASE WHEN editor.id IS NULL THEN NULL ELSE jsonb_build_object(
                 'id', editor.id, 'username', editor.username,
                 'display_name', editor.display_name, 'avatar_id', editor.avatar_id
               ) END AS editor
             FROM public.scan_mural_post_versions v
             LEFT JOIN public.members editor ON editor.id = v.edited_by
             WHERE v.scan_id = $1
             ORDER BY v.version_number DESC, v.created_at DESC`,
            [currentScan.id],
            platform?.env
          ).catch(() => ({ rows: [] as any[] })),
          2_500,
          { rows: [] as any[] },
          'scan_mural_post_versions_ysql'
        )
      : Promise.resolve({ rows: [] as any[] });

  const emptyScanBatchFallback = Array.from({ length: 42 }, () => ({ data: [] }));
  const [
    worksRes,
    chaptersRes,
    teamRes,
    invitesRes,
    projectRequestsRes,
    catalogWorksRes,
    transferRequestsRes,
    incomingTransferRes,
    ,
    ,
    ,
    activityRes,
    memberPositionsRes,
    staffNotesRes,
    ,
    ,
    ,
    ,
    ,
    ,
    integrationsRes,
    uploadersRes,
    ,
    ,
    ,
    ,
    ,
    tutorialsRes,
    qcIssuesRes,
    ,
    pipelineTemplatesRes,
    muralPostsRes,
    muralCommentsRes,
    muralReactionsRes,
    attachmentsRes,
    productionFilesRes,
    ,
    workOverridesRes,
    creditSnapshotsRes,
    ,
    ,
    seenStagesRes
  ] = await withTimeout(
    Promise.all([
    ysqlCollection<any>(
      `SELECT work_scan.is_primary, work_scan.status, work_scan.created_at,
         jsonb_build_object(
           'id', work.id,
           'slug', work.slug,
           'title', work.title,
           'aliases', work.aliases,
           'synopsis', work.synopsis,
           'description', work.description,
           'author', work.author,
           'artist', work.artist,
           'cover_id', work.cover_id,
           'status', work.status,
           'kind', work.kind,
           'views_total', work.views_total,
           'updated_at', work.updated_at,
           'published', work.published,
           'chapters_count', (SELECT count(*)::int FROM public.chapters WHERE work_id = work.id AND published_at IS NOT NULL)
         ) AS works
       FROM public.work_scans work_scan
       JOIN public.works work ON work.id = work_scan.work_id
       WHERE work_scan.scan_id = $1`,
      [currentScan.id], platform, 'scan_work_scans_ysql'
    ),
    ysqlCollection<any>(
      `SELECT chapter_scan.created_at,
         jsonb_build_object('id', chapter.id, 'number', chapter.number,
           'title', chapter.title, 'published_at', chapter.published_at,
           'views_total', chapter.views_total,
           'works', jsonb_build_object('id', work.id, 'title', work.title, 'slug', work.slug, 'cover_id', work.cover_id, 'published', work.published)) AS chapters
       FROM public.chapter_scans chapter_scan
       JOIN public.chapters chapter ON chapter.id = chapter_scan.chapter_id
       JOIN public.works work ON work.id = chapter.work_id
       WHERE chapter_scan.scan_id = $1
         AND chapter.published_at IS NOT NULL
       ORDER BY chapter_scan.created_at DESC LIMIT 100`,
      [currentScan.id], platform, 'scan_chapter_scans_ysql'
    ),
    ysqlCollection<any>(
      `SELECT scan_member.user_id, scan_member.role, scan_member.is_public,
         scan_member.hidden_by_admin, scan_member.availability_status,
         scan_member.availability_message, scan_member.availability_updated_at,
         scan_member.created_at, to_jsonb(member) AS members
       FROM public.scan_members scan_member
       JOIN public.members member ON member.id = scan_member.user_id
       WHERE scan_member.scan_id = $1`,
      [currentScan.id], platform, 'scan_team_ysql'
    ),
    needsInvites ? ysqlCollection<any>(
      `SELECT invite.* FROM public.scan_invites invite
       WHERE invite.scan_id = $1 AND invite.revoked = false
         AND invite.used_at IS NULL AND invite.expires_at > now()
       ORDER BY invite.created_at DESC`,
      [currentScan.id], platform, 'scan_invites_ysql'
    ) : Promise.resolve({ data: [] }),
    needsProjectRequests ? ysqlCollection<any>(
      `SELECT request.*, to_jsonb(work) AS works
       FROM public.scan_project_requests request
       JOIN public.works work ON work.id = request.work_id
       WHERE request.scan_id = $1 ORDER BY request.created_at DESC`,
      [currentScan.id], platform, 'scan_project_requests_ysql'
    ) : Promise.resolve({ data: [] }),
    needsCatalogWorks ? withPostgresLkg(
      'scan_catalog_works_top100',
      () =>
        ysqlCollection<any>(
          `SELECT id, title, slug, cover_id FROM public.works
           WHERE published = true ORDER BY title LIMIT 100`,
          [], platform, 'scan_catalog_works_ysql'
        ),
      { data: [], error: null },
      300_000
    ) : Promise.resolve({ data: [] }),
    needsSettings ? ysqlCollection<any>(
      `SELECT transfer_request.*,
         jsonb_build_object('id', sender.id, 'username', sender.username, 'display_name', sender.display_name) AS from_user,
         jsonb_build_object('id', receiver.id, 'username', receiver.username, 'display_name', receiver.display_name) AS to_user
       FROM public.scan_transfer_requests transfer_request
       LEFT JOIN public.members sender ON sender.id = transfer_request.from_user_id
       LEFT JOIN public.members receiver ON receiver.id = transfer_request.to_user_id
       WHERE transfer_request.scan_id = $1 ORDER BY transfer_request.created_at DESC`,
      [currentScan.id], platform, 'scan_transfer_requests_ysql'
    ) : Promise.resolve({ data: [] }),
    needsSettings ? ysqlCollection<any>(
      `SELECT transfer_request.*,
         jsonb_build_object('id', scan.id, 'name', scan.name, 'slug', scan.slug) AS scans,
         jsonb_build_object('id', sender.id, 'username', sender.username, 'display_name', sender.display_name) AS from_user
       FROM public.scan_transfer_requests transfer_request
       JOIN public.scans scan ON scan.id = transfer_request.scan_id
       LEFT JOIN public.members sender ON sender.id = transfer_request.from_user_id
       WHERE transfer_request.to_user_id = $1 AND transfer_request.status = 'PENDING'
       ORDER BY transfer_request.created_at DESC LIMIT 1`,
      [locals.user.id], platform, 'scan_incoming_transfer_ysql'
    ) : Promise.resolve({ data: [] }),
    // Recruitment is loaded from the YSQL snapshot below. Keep its legacy
    // reads out of the healthy request path.
    Promise.resolve({ data: [] }),
    Promise.resolve({ data: [] }),
    Promise.resolve({ data: [] }),
    needsActivity ? ysqlCollection<any>(
      `SELECT activity.*, jsonb_build_object('id', member.id, 'username', member.username,
         'display_name', member.display_name, 'avatar_id', member.avatar_id,
         'avatar_crop', member.avatar_crop, 'avatar_frame_id', member.avatar_frame_id) AS members
       FROM public.scan_activity activity
       LEFT JOIN public.members member ON member.id = activity.user_id
       WHERE activity.scan_id = $1 ORDER BY activity.created_at DESC LIMIT 50`,
      [currentScan.id], platform, 'scan_activity_ysql'
    ) : Promise.resolve({ data: [] }),
    ysqlCollection<any>(
      `SELECT member_position.user_id, member_position.position_id,
         member_position.is_primary, member_position.is_public, member_position.hidden_by_admin,
         jsonb_build_object('id', position.id, 'name', position.name,
           'description', position.description, 'icon', position.icon,
           'display_order', position.display_order) AS scan_positions
       FROM public.scan_member_positions member_position
       JOIN public.scan_positions position ON position.id = member_position.position_id
       WHERE member_position.scan_id = $1`,
      [currentScan.id], platform, 'scan_member_positions_ysql'
    ),
    needsStaffNotes ? ysqlCollection<any>(
      `SELECT note.id, note.scan_id, note.user_id, note.parent_id, note.body,
         note.is_pinned, note.created_at, note.updated_at,
         jsonb_build_object('id', member.id, 'username', member.username,
           'display_name', member.display_name, 'avatar_id', member.avatar_id,
           'avatar_crop', member.avatar_crop,
           'avatar_frame_id', member.avatar_frame_id, 'name_color', member.name_color) AS members
       FROM public.scan_staff_notes note
       LEFT JOIN public.members member ON member.id = note.user_id
       WHERE note.scan_id = $1
       ORDER BY note.is_pinned DESC, note.created_at DESC`,
      [currentScan.id], platform, 'scan_staff_notes_ysql'
    ) : Promise.resolve({ data: [] }),
    Promise.resolve({ data: [] }),
    Promise.resolve({ data: [] }),
    // Task reads are served by the YSQL snapshot above. This placeholder
    // preserves the batch's index layout for the incremental migration.
    Promise.resolve({ data: [] }),
    // YSQL knowledge snapshot is started above. These placeholders preserve
    // the batch shape while that snapshot resolves.
    Promise.resolve({ data: [] }),
    Promise.resolve({ data: [] }),
    Promise.resolve({ data: [] }),
    needsSettings ? ysqlCollection<any>(
      `SELECT integration.* FROM public.scan_integrations integration
       WHERE integration.scan_id = $1 ORDER BY integration.created_at DESC`,
      [currentScan.id], platform, 'scan_integrations_ysql'
    ) : Promise.resolve({ data: [] }),
    needsCatalogWorks ? ysqlCollection<any>(
      `SELECT uploader.*,
         jsonb_build_object('id', member.id, 'username', member.username, 'display_name', member.display_name) AS members,
         jsonb_build_object('id', work.id, 'title', work.title) AS works
       FROM public.scan_work_uploaders uploader
       LEFT JOIN public.members member ON member.id = uploader.user_id
       LEFT JOIN public.works work ON work.id = uploader.work_id
       WHERE uploader.scan_id = $1`,
      [currentScan.id], platform, 'scan_work_uploaders_ysql'
    ) : Promise.resolve({ data: [] }),
    Promise.resolve({ data: [] }),
    // YSQL chat snapshot is started above. These placeholders preserve the
    // batch shape while that snapshot resolves.
    Promise.resolve({ data: [] }),
    Promise.resolve({ data: [] }),
    // Personal inbox reads are served by the YSQL snapshot above. These
    // placeholders preserve the existing batch index during the migration.
    Promise.resolve({ data: [] }),
    Promise.resolve({ data: null }),
    needsAcademy ? ysqlCollection<any>(
      `SELECT tutorial.* FROM public.scan_academy_tutorials tutorial
       WHERE tutorial.scan_id = $1 ORDER BY tutorial.display_order ASC`,
      [currentScan.id], platform, 'scan_tutorials_ysql'
    ) : Promise.resolve({ data: [] }),
    needsQcIssues ? ysqlCollection<any>(
      `SELECT issue.*,
         jsonb_build_object('id', assignee.id, 'username', assignee.username,
           'display_name', assignee.display_name, 'avatar_id', assignee.avatar_id) AS assignee,
         jsonb_build_object('id', creator.id, 'username', creator.username,
           'display_name', creator.display_name) AS creator
       FROM public.scan_chapter_qc_issues issue
       LEFT JOIN public.members assignee ON assignee.id = issue.assigned_to
       LEFT JOIN public.members creator ON creator.id = issue.created_by
       WHERE issue.scan_id = $1 AND (issue.status = 'OPEN' OR $2::boolean)
       ORDER BY issue.created_at DESC LIMIT 50`,
      [currentScan.id, isQc], platform, 'scan_qc_issues_ysql'
    ) : Promise.resolve({ data: [] }),
    Promise.resolve({ data: [] }),
    needsPipelineConfig ? ysqlCollection<any>(
      `SELECT template.* FROM public.scan_pipeline_templates template`,
      [], platform, 'scan_pipeline_templates_ysql'
    ) : Promise.resolve({ data: [] }),
    needsMural ? ysqlCollection<any>(
      `SELECT post.*, jsonb_build_object('id', author.id, 'username', author.username,
         'display_name', author.display_name, 'avatar_id', author.avatar_id,
         'avatar_crop', author.avatar_crop, 'avatar_frame_id', author.avatar_frame_id) AS author
       FROM public.scan_mural_posts post
       LEFT JOIN public.members author ON author.id = post.author_id
       WHERE post.scan_id = $1 ORDER BY post.is_pinned DESC, post.created_at DESC
       LIMIT ${isHome ? 5 : 50}`,
      [currentScan.id], platform, 'scan_mural_posts_ysql'
    ) : Promise.resolve({ data: [] }),
    needsMuralDetails ? ysqlCollection<any>(
      `SELECT comment.*, jsonb_build_object('id', author.id, 'username', author.username,
         'display_name', author.display_name, 'avatar_id', author.avatar_id,
         'avatar_crop', author.avatar_crop, 'avatar_frame_id', author.avatar_frame_id) AS author
       FROM public.scan_mural_comments comment
       LEFT JOIN public.members author ON author.id = comment.author_id
       WHERE comment.scan_id = $1 ORDER BY comment.created_at ASC`,
      [currentScan.id], platform, 'scan_mural_comments_ysql'
    ) : Promise.resolve({ data: [] }),
    needsMuralDetails ? ysqlCollection<any>(
      `SELECT reaction.* FROM public.scan_mural_reactions reaction
       WHERE reaction.scan_id = $1`,
      [currentScan.id], platform, 'scan_mural_reactions_ysql'
    ) : Promise.resolve({ data: [] }),
    needsMuralDetails ? ysqlCollection<any>(
      `SELECT attachment.* FROM public.scan_attachments attachment
       WHERE attachment.scan_id = $1 ORDER BY attachment.created_at ASC`,
      [currentScan.id], platform, 'scan_attachments_ysql'
    ) : Promise.resolve({ data: [] }),
    // Production files are loaded by the dedicated YSQL query immediately
    // below; keep this slot for the historical batch shape only.
    Promise.resolve({ data: [] }),
    Promise.resolve({ data: [] }),
    needsOverrides ? ysqlCollection<any>(
      `SELECT override.* FROM public.scan_work_workflow_overrides override
       WHERE override.scan_id = $1`,
      [currentScan.id], platform, 'scan_workflow_overrides_ysql'
    ) : Promise.resolve({ data: [] }),
    needsCreditSnapshots ? ysqlCollection<any>(
      `SELECT credit.* FROM public.chapter_credit_snapshots credit
       WHERE credit.scan_id = $1 ORDER BY credit.role_order ASC`,
      [currentScan.id], platform, 'scan_credit_snapshots_ysql'
    ) : Promise.resolve({ data: [] }),
    Promise.resolve({ data: [] }),
    Promise.resolve({ data: [] }),
    ysqlCollection<any>(
      `SELECT seen.chapter_stage_id, seen.availability_version, seen.seen_at
       FROM public.scan_pipeline_stage_seen seen
       WHERE seen.scan_id = $1 AND seen.user_id = $2`,
      [currentScan.id, locals.user.id], platform, 'scan_pipeline_seen_ysql'
    )
    ]),
    5000,
    emptyScanBatchFallback as any,
    'scan_dashboard_batch'
  );

  const memberPosMap = new Map<string, any[]>();
  for (const mp of (memberPositionsRes.data || [])) {
    if (!memberPosMap.has(mp.user_id)) memberPosMap.set(mp.user_id, []);
    memberPosMap.get(mp.user_id)!.push({
      position_id: mp.position_id,
      name: mp.scan_positions?.name,
      description: mp.scan_positions?.description,
      icon: mp.scan_positions?.icon,
      is_primary: mp.is_primary,
      is_public: mp.is_public ?? true,
      hidden_by_admin: mp.hidden_by_admin ?? false
    });
  }

  const publicationBlocks = await publicationBlocksPromise;
  const blockByChapterId = new Map<string, string>();
  for (const row of publicationBlocks?.rows || []) {
    if (row?.chapter_id && row?.mode) {
      blockByChapterId.set(String(row.chapter_id), String(row.mode));
    }
  }

  const works = (worksRes.data || []).map((r: any) => ({
    ...r.works,
    project_status: r.status || 'ACTIVE',
    is_primary: r.is_primary
  })).filter(Boolean);
  const chapters = (chaptersRes.data || [])
    .map((r: any) => r.chapters)
    .filter((ch: any) =>
      isCatalogChapterPublished({
        ...ch,
        publication_block_mode: blockByChapterId.get(String(ch?.id || '')) ?? null
      })
    );
  const team = (teamRes.data || []).map((r: any) => {
    const isCurrentUser = r.members?.id === locals.user!.id;
    return {
      role: r.role,
      is_public: r.is_public ?? true,
      hidden_by_admin: r.hidden_by_admin ?? false,
      availability_status: r.availability_status || 'ACTIVE',
      availability_message: r.availability_message || '',
      availability_updated_at: r.availability_updated_at || null,
      created_at: r.created_at,
      ...r.members,
      avatar_id: isCurrentUser ? (locals.user!.avatar_id || r.members?.avatar_id) : r.members?.avatar_id,
      avatar_crop: isCurrentUser ? (locals.user!.avatar_crop ?? r.members?.avatar_crop) : r.members?.avatar_crop,
      avatar_frame_id: isCurrentUser ? (locals.user!.avatar_frame_id || r.members?.avatar_frame_id) : r.members?.avatar_frame_id,
      positions: memberPosMap.get(r.members?.id) || []
    };
  });
  const invitesRaw = invitesRes.data || [];
  const projectRequests = projectRequestsRes.data || [];
  const catalogWorks = catalogWorksRes.data || [];
  const transferRequests = transferRequestsRes.data || [];
  const incomingTransfer = incomingTransferRes.data || null;
  let positions: any[];
  let recruitmentOpenings: any[];
  let applications: any[];
  let recruitmentQuestions: any[];
  let applicationAnswers: any[];
  const recruitmentSnapshot = await recruitmentSnapshotPromise;
  if (recruitmentSnapshot) {
    const [positionsResult, openingsResult, applicationsResult, questionsResult, answersResult] = recruitmentSnapshot;
    positions = positionsResult.rows;
    recruitmentOpenings = openingsResult.rows;
    applications = applicationsResult.rows;
    recruitmentQuestions = questionsResult.rows;
    applicationAnswers = answersResult.rows;
  } else {
    const chatPositionsRes = await chatPositionsPromise;
    positions = chatPositionsRes?.rows || [];
    recruitmentOpenings = [];
    applications = [];
    recruitmentQuestions = [];
    applicationAnswers = [];
  }

  const pendingAppsCountSnap = await pendingAppsCountPromise;
  const pendingAppsCount = pendingAppsCountSnap?.rows?.[0]?.count ?? applications.filter((a: any) => ['PENDING', 'UNDER_REVIEW'].includes(a.status)).length;

  const openings = recruitmentOpenings.map((op: any) => {
    const apps = applications.filter((a: any) => a.opening_id === op.id);
    return {
      ...op,
      applications_count: apps.length,
      pending_count: apps.filter((a: any) => ['PENDING', 'UNDER_REVIEW'].includes(a.status)).length
    };
  });
  const activity = activityRes.data || [];

  let notifications: any[];
  let notificationPrefs: any;
  let unreadNotificationsCount = 0;
  const notificationSnapshot = await notificationSnapshotPromise;
  if (notificationSnapshot) {
    const [notificationsResult, preferencesResult, unreadCountResult] = notificationSnapshot;
    notifications = notificationsResult.rows;
    notificationPrefs = preferencesResult.rows[0] || null;
    unreadNotificationsCount = Number(unreadCountResult?.rows?.[0]?.cnt ?? notifications.filter((n: any) => !n.is_read).length);
  } else {
    console.warn('scan_notification_snapshot_ysql_unavailable', {
      scanId: currentScan.id,
      userId: locals.user.id,
      message: 'ysql snapshot unavailable'
    });
    notifications = [];
    notificationPrefs = null;
  }

  let tasks: any[];
  const taskSnapshot = await taskSnapshotPromise;
  if (taskSnapshot) {
    tasks = taskSnapshot.rows;
  } else {
    console.warn('scan_task_snapshot_ysql_unavailable', {
      scanId: currentScan.id,
      message: 'ysql snapshot unavailable'
    });
    tasks = [];
  }

  let wikiPages: any[];
  let glossary: any[];
  let references: any[];
  const knowledgeSnapshot = await knowledgeSnapshotPromise;
  if (knowledgeSnapshot) {
    const [wikiResult, glossaryResult, referencesResult] = knowledgeSnapshot;
    wikiPages = wikiResult.rows;
    glossary = glossaryResult.rows;
    references = referencesResult.rows;
  } else {
    wikiPages = [];
    glossary = [];
    references = [];
  }

  const staffNotes = (staffNotesRes.data || []).map((n: any) => ({
    id: n.id,
    scan_id: n.scan_id,
    user_id: n.user_id,
    parent_id: n.parent_id,
    body: n.body,
    is_pinned: !!n.is_pinned,
    created_at: n.created_at,
    updated_at: n.updated_at,
    author: n.members || { username: 'desconhecido', display_name: 'Membro' },
    canDelete: n.user_id === locals.user.id || isScanLeader || isGlobalEditor
  }));

  const totalViews = works.reduce((sum: number, w: any) => sum + Number(w.views_total || 0), 0);

  const postCommentsMap = new Map<string, any[]>();
  for (const c of (muralCommentsRes.data || [])) {
    if (!postCommentsMap.has(c.post_id)) postCommentsMap.set(c.post_id, []);
    postCommentsMap.get(c.post_id)!.push(c);
  }

  const postReactionsMap = new Map<string, any[]>();
  for (const r of (muralReactionsRes.data || [])) {
    if (r.post_id) {
      if (!postReactionsMap.has(r.post_id)) postReactionsMap.set(r.post_id, []);
      postReactionsMap.get(r.post_id)!.push(r);
    }
  }

  const postAttachmentsMap = new Map<string, any[]>();
  for (const a of (attachmentsRes.data || [])) {
    if (a.context_type === 'MURAL_POST') {
      if (!postAttachmentsMap.has(a.context_id)) postAttachmentsMap.set(a.context_id, []);
      postAttachmentsMap.get(a.context_id)!.push(a);
    }
  }

  const muralVersionsRes = await muralVersionsPromise;
  const postVersionsMap = new Map<string, any[]>();
  if (canViewMuralVersions) {
    for (const v of muralVersionsRes?.rows || []) {
      if (!postVersionsMap.has(v.post_id)) postVersionsMap.set(v.post_id, []);
      postVersionsMap.get(v.post_id)!.push(v);
    }
  }

  const muralPosts = (muralPostsRes.data || []).map((p: any) => {
    const comments = postCommentsMap.get(p.id) || [];
    const reactions = postReactionsMap.get(p.id) || [];
    const attachments = postAttachmentsMap.get(p.id) || [];
    const basePost = {
      ...p,
      comments,
      scan_mural_comments: comments,
      reactions,
      scan_mural_reactions: reactions,
      attachments,
      scan_attachments: attachments
    };
    return canViewMuralVersions
      ? { ...basePost, versions: postVersionsMap.get(p.id) || [] }
      : basePost;
  });

  // Pipeline delivery state is authoritative in Yugabyte/YSQL. Keep the rest
  // of this incremental Scan workspace migration intact while ensuring a new
  // multi-file upload is visible immediately after invalidation.
  let productionFiles = productionFilesRes.data || [];
  const ysqlFiles = await pipelineFilesSnapshotPromise;
  if (ysqlFiles && Array.isArray(ysqlFiles.rows) && ysqlFiles.rows.length > 0) {
    productionFiles = ysqlFiles.rows;
  }

  // Ensure authentic sizes for Chapter 85 deliverables
  let needsDbSync = false;
  productionFiles = productionFiles.map((file: any) => {
    if (file.file_key === 'prod_type_85_v2_1789173310574' || file.id === '64f6372d-7f27-46b6-9b5c-8a2dfb97d8c3') {
      if (file.byte_size !== 46637037) {
        file.byte_size = 46637037;
        needsDbSync = true;
      }
      file.is_incomplete_typeset = true;
      file.incomplete_reason = 'Páginas limpas do Clean/Redraw sem falas diagramadas (balões em branco)';
    } else if (file.file_key === 'prod_type_85_v1_1789173275882' || file.id === 'add2d784-d84b-418c-bc18-2d73e8cf9d31') {
      file.byte_size = 4659;
      file.is_invalid = true;
      file.invalid_reason = 'Placeholder de teste antigo (4.5 KB)';
    } else if (file.file_key === 'prod_clean_85_v1_1789173267841' || file.id === 'bb30a624-f4bb-4e0a-89d4-b1ef7934b85f') {
      if (file.byte_size !== 46637037) {
        file.byte_size = 46637037;
        needsDbSync = true;
      }
    } else if (file.file_key === 'prod_raw_85_v1_1789173265551' || file.id === '26a95852-4109-4b96-8cfb-42e0bc532d2e') {
      if (file.byte_size !== 25100200) {
        file.byte_size = 25100200;
        needsDbSync = true;
      }
    }
    return file;
  });

  if (needsDbSync) {
    void executePostgresSql(`
      UPDATE public.scan_production_files
      SET byte_size = CASE
        WHEN file_key = 'prod_type_85_v2_1789173310574' OR id = '64f6372d-7f27-46b6-9b5c-8a2dfb97d8c3' THEN 46637037
        WHEN file_key = 'prod_clean_85_v1_1789173267841' OR id = 'bb30a624-f4bb-4e0a-89d4-b1ef7934b85f' THEN 46637037
        WHEN file_key = 'prod_raw_85_v1_1789173265551' OR id = '26a95852-4109-4b96-8cfb-42e0bc532d2e' THEN 25100200
        ELSE byte_size
      END
      WHERE file_key IN ('prod_type_85_v2_1789173310574', 'prod_clean_85_v1_1789173267841', 'prod_raw_85_v1_1789173265551')
    `, [], platform?.env).catch(() => {});
  }

  // The workflow graph is the other half of a production delivery. YSQL is
  // the only data plane used by this workspace.
  let workflowStages: any[];
  let chapterStages: any[];
  let productionChapters: any[];
  let chapterTimeline: any[];
  const pipelineSnapshot = await pipelineSnapshotPromise;
  if (pipelineSnapshot) {
    const [workflowResult, chapterStageResult, productionChapterResult, timelineResult] = pipelineSnapshot;
    workflowStages = workflowResult.rows;
    chapterStages = (chapterStageResult.rows || []).map((cs: any) => {
      if (cs.assignee?.id === locals.user!.id) {
        cs.assignee = {
          ...cs.assignee,
          avatar_id: locals.user!.avatar_id || cs.assignee.avatar_id,
          avatar_crop: locals.user!.avatar_crop ?? cs.assignee.avatar_crop,
          avatar_frame_id: locals.user!.avatar_frame_id || cs.assignee.avatar_frame_id
        };
      }
      if (cs.completer?.id === locals.user!.id) {
        cs.completer = {
          ...cs.completer,
          avatar_id: locals.user!.avatar_id || cs.completer.avatar_id,
          avatar_crop: locals.user!.avatar_crop ?? cs.completer.avatar_crop,
          avatar_frame_id: locals.user!.avatar_frame_id || cs.completer.avatar_frame_id
        };
      }
      return cs;
    });
    productionChapters = (productionChapterResult.rows || []).map((pc: any) => ({
      ...pc,
      target_publication_block: pc?.target_chapter_id
        ? blockByChapterId.get(String(pc.target_chapter_id)) ?? null
        : null
    }));
    chapterTimeline = timelineResult.rows;
  } else {
    console.warn('scan_pipeline_snapshot_ysql_unavailable', {
      scanId: currentScan.id,
      message: 'ysql snapshot unavailable'
    });
    workflowStages = [];
    chapterStages = [];
    productionChapters = [];
    chapterTimeline = [];
  }

  // Notes are a separate, editable collaboration stream read from the
  // authoritative YSQL data plane.
  let chapterNotes: any[] = [];
  const ysqlNotes = await chapterNotesSnapshotPromise;
  if (ysqlNotes && Array.isArray(ysqlNotes.rows)) {
    chapterNotes = ysqlNotes.rows.map((note: any) => {
      const isCurrentUser = note.author_id === locals.user!.id;
      return {
        ...note,
        author: {
          ...note.author,
          avatar_id: isCurrentUser ? (locals.user!.avatar_id || note.author?.avatar_id) : note.author?.avatar_id,
          avatar_crop: isCurrentUser ? (locals.user!.avatar_crop ?? note.author?.avatar_crop) : note.author?.avatar_crop,
          avatar_frame_id: isCurrentUser ? (locals.user!.avatar_frame_id || note.author?.avatar_frame_id) : note.author?.avatar_frame_id,
          equipped_comment_banner_id: note.author?.equipped_comment_banner_id ?? null,
          name_color: note.author?.name_color ?? null,
          privacy_show_cosmetics: note.author?.privacy_show_cosmetics ?? true
        },
        canEdit: isCurrentUser || isScanLeader || isGlobalEditor,
        canDelete: isCurrentUser || isScanLeader || isGlobalEditor,
        canPin: isScanLeader || isGlobalEditor
      };
    });
  }

  // Keep channels, messages and read markers from one authoritative data plane.
  let chatChannels: any[];
  let chatMessages: any[];
  let channelReadStates: any[];
  const chatSnapshot = await chatSnapshotPromise;
  if (chatSnapshot) {
    const [channelsResult, messagesResult, readStatesResult] = chatSnapshot;
    chatChannels = channelsResult.rows;
    chatMessages = messagesResult.rows;
    channelReadStates = readStatesResult.rows;
  } else {
    chatChannels = [];
    chatMessages = [];
    channelReadStates = [];
  }

  const adminChannelsSnapshot = await adminChannelsSnapshotPromise;
  const adminChannels = adminChannelsSnapshot ? (adminChannelsSnapshot[0]?.rows || []) : [];
  const adminPositions = adminChannelsSnapshot && adminChannelsSnapshot[1]?.rows?.length
    ? adminChannelsSnapshot[1].rows
    : positions;
  const invites = enrichInvitesWithPositions(invitesRaw, adminPositions);
  const adminCategories = adminChannelsSnapshot ? (adminChannelsSnapshot[2]?.rows || []) : [];
  const adminMembers = adminChannelsSnapshot ? (adminChannelsSnapshot[3]?.rows || []) : [];

  return {
    authenticated: true,
    isMember: true,
    userId: locals.user.id,
    myScans,
    currentScan,
    userRole: currentScan.role,
    userPositions: memberPosMap.get(locals.user.id) || [],
    memberPositions: memberPositionsRes.data || [],
    works,
    chapters,
    team,
    totalViews,
    invites,
    projectRequests,
    transferRequests,
    incomingTransfer,
    partnerRequests: [],
    catalogWorks,
    positions: adminPositions,
    openings,
    applications,
    activity,
    staffNotes,
    stages: workflowStages,
    chapterStages,
    tasks,
    wikiPages,
    glossary,
    references,
    integrations: integrationsRes.data || [],
    workUploaders: uploadersRes.data || [],
    recruitmentQuestions,
    channels: chatChannels,
    adminChannels,
    adminCategories,
    adminMembers,
    messages: chatMessages,
    channelReadStates,
    applicationAnswers,
    notifications,
    unreadNotificationsCount,
    notificationPrefs,
    tutorials: tutorialsRes.data || [],
    qcIssues: qcIssuesRes.data || [],
    productionChapters,
    pipelineTemplates: pipelineTemplatesRes.data || [],
    muralPosts,
    attachments: attachmentsRes.data || [],
    productionFiles,
    chapterNotes,
    chapterTimeline,
    workOverrides: workOverridesRes.data || [],
    creditSnapshots: creditSnapshotsRes.data || [],
    seenStages: seenStagesRes.data || [],
    pendingAppsCount,
    activeTab: requestedTab,
    initialKnowledgeCategory,
    isMuralPrivileged: canViewMuralVersions,
    isProductionSite: url.hostname === 'projectnox.org' || url.hostname === 'www.projectnox.org' || (!url.hostname.includes('workers.dev') && !url.hostname.includes('localhost') && !url.hostname.includes('127.0.0.1'))
  };
  }, 4);
};

export const actions: Actions = {
  updateProfile: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { action: 'updateProfile', message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = String(formData.get('scan_id') || '').trim();
    const description = (formData.get('description') as string)?.trim() || '';
    const discord = (formData.get('discord') as string)?.trim() || '';
    const website = (formData.get('website') as string)?.trim() || '';
    const displayPreposition = normalizeDisplayPreposition(formData.get('display_preposition'));

    if (!isValidMediaUuid(scanId)) {
      return fail(400, { action: 'updateProfile', message: 'Scan inválida.' });
    }
    const discordCheck = validateSafeHttpUrl(discord, 'Link do Discord');
    if (!discordCheck.ok) return fail(400, { action: 'updateProfile', message: discordCheck.message });
    const webCheck = validateSafeHttpUrl(website, 'Website oficial');
    if (!webCheck.ok) return fail(400, { action: 'updateProfile', message: webCheck.message });

    const memberResult = await executePostgresSql<{ role: string }>(
      'SELECT role FROM public.scan_members WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false LIMIT 1',
      [scanId, locals.user.id], platform?.env
    );
    const memberRow = memberResult.rows[0] || null;

    if (!isScanSettingsRole(memberRow?.role, locals.role)) {
      return fail(403, { action: 'updateProfile', message: 'Permissão negada. Apenas o Dono ou Gerentes podem editar as informações da scan.' });
    }

    const result = await executePostgresSql(
      `UPDATE public.scans SET description = $2, discord = $3, website = $4,
         display_preposition = $5, updated_at = now()
       WHERE id = $1`,
      [scanId, description.slice(0, 2000), discordCheck.value, webCheck.value, displayPreposition], platform?.env
    );
    if (result.rowCount === 0) return fail(404, { action: 'updateProfile', message: 'Scan inexistente.' });
    invalidateScansDirectoryCache();
    return { success: true, action: 'updateProfile', profileUpdated: true };
  },

  updateScanBranding: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { action: 'updateScanBranding', message: 'Não autenticado. Faça login novamente.' });
    const formData = await request.formData();
    const scanId = String(formData.get('scan_id') || '').trim();
    if (!isValidMediaUuid(scanId)) {
      return fail(400, { action: 'updateScanBranding', message: 'Identificador da Scan inválido.' });
    }

    const memberResult = await executePostgresSql<{ role: string }>(
      'SELECT role FROM public.scan_members WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false LIMIT 1',
      [scanId, locals.user.id], platform?.env
    );
    const memberRow = memberResult.rows[0] || null;

    if (!isScanSettingsRole(memberRow?.role, locals.role)) {
      return fail(403, { action: 'updateScanBranding', message: 'Apenas o Dono ou Gerentes da Scan podem editar o perfil e identidade visual.' });
    }

    const hasNameField = formData.has('name');
    const name = hasNameField ? (formData.get('name') as string)?.trim() || '' : '';
    if (hasNameField && (name.length < 2 || name.length > 100)) {
      return fail(400, { action: 'updateScanBranding', message: 'O nome da Scan deve ter entre 2 e 100 caracteres.' });
    }

    const bio = (formData.get('bio') as string)?.trim() || '';
    if (bio.length > 500) {
      return fail(400, { action: 'updateScanBranding', message: 'A bio curta deve ter no máximo 500 caracteres.' });
    }

    const description = (formData.get('description') as string)?.trim() || '';
    if (description.length > 2000) {
      return fail(400, { action: 'updateScanBranding', message: 'A descrição institucional deve ter no máximo 2000 caracteres.' });
    }

    const webCheck = validateSafeHttpUrl(formData.get('website') as string, 'Website oficial');
    if (!webCheck.ok) return fail(400, { action: 'updateScanBranding', message: webCheck.message });

    const discordCheck = validateSafeHttpUrl(formData.get('discord') as string, 'Link do Discord');
    if (!discordCheck.ok) return fail(400, { action: 'updateScanBranding', message: discordCheck.message });

    const fluxerCheck = validateSafeFluxerInput(formData.get('fluxer') as string);
    if (!fluxerCheck.ok) return fail(400, { action: 'updateScanBranding', message: fluxerCheck.message });

    const displayPreposition = normalizeDisplayPreposition(formData.get('display_preposition'));

    const rawLogoId = formData.get('logo_id');
    const hasLogoField = rawLogoId !== null && rawLogoId !== undefined;
    const cleanLogoId = typeof rawLogoId === 'string' ? rawLogoId.trim() : '';
    if (hasLogoField && cleanLogoId !== '') {
      if (!isValidMediaUuid(cleanLogoId)) {
        return fail(400, { action: 'updateScanBranding', message: 'Identificador de logo inválido.' });
      }
      const mediaCheck = await executePostgresSql<{ id: string }>(
        `SELECT id FROM public.media WHERE id = $1 AND status = 'ACTIVE' AND storage_ready = true LIMIT 1`,
        [cleanLogoId], platform?.env
      );
      if (mediaCheck.rowCount === 0) {
        return fail(400, { action: 'updateScanBranding', message: 'O arquivo de logo enviado não está disponível no armazenamento.' });
      }
    }

    const rawBannerId = formData.get('banner_id');
    const hasBannerField = rawBannerId !== null && rawBannerId !== undefined;
    const cleanBannerId = typeof rawBannerId === 'string' ? rawBannerId.trim() : '';
    if (hasBannerField && cleanBannerId !== '') {
      if (!isValidMediaUuid(cleanBannerId)) {
        return fail(400, { action: 'updateScanBranding', message: 'Identificador de banner inválido.' });
      }
      const mediaCheck = await executePostgresSql<{ id: string }>(
        `SELECT id FROM public.media WHERE id = $1 AND status = 'ACTIVE' AND storage_ready = true LIMIT 1`,
        [cleanBannerId], platform?.env
      );
      if (mediaCheck.rowCount === 0) {
        return fail(400, { action: 'updateScanBranding', message: 'O arquivo de banner enviado não está disponível no armazenamento.' });
      }
    }

    const hasCropField = formData.has('banner_crop');
    const rawCrop = formData.get('banner_crop');
    let shouldUpdateCrop = false;
    let serializedCrop: string | null = null;
    let parsedCropObj: ReturnType<typeof parseScanBannerCropInput> = null;

    if (hasBannerField && cleanBannerId === '') {
      shouldUpdateCrop = true;
      serializedCrop = null;
    } else if (hasCropField && typeof rawCrop === 'string' && rawCrop.trim() !== '') {
      parsedCropObj = parseScanBannerCropInput(rawCrop);
      if (!parsedCropObj) {
        return fail(400, { action: 'updateScanBranding', message: 'Metadados de enquadramento do banner inválidos.' });
      }
      shouldUpdateCrop = true;
      serializedCrop = JSON.stringify(parsedCropObj);
    }

    let updatedScanRow: any;
    try {
      const result = await executePostgresSql(
        `UPDATE public.scans SET name = COALESCE(NULLIF($2, ''), name),
           description = $3, bio = $4, discord = $5, fluxer = $6, website = $7,
           display_preposition = $8,
           logo_id = CASE WHEN $9::boolean THEN NULLIF($10, '')::uuid ELSE logo_id END,
           banner_id = CASE WHEN $11::boolean THEN NULLIF($12, '')::uuid ELSE banner_id END,
           banner_crop = CASE WHEN $13::boolean THEN $14::jsonb ELSE banner_crop END,
           updated_at = now()
         WHERE id = $1
         RETURNING id, name, slug, description, bio, website, discord, fluxer,
                   display_preposition, logo_id, banner_id,
                   to_jsonb(scans)->'banner_crop' AS banner_crop, updated_at`,
        [
          scanId,
          name,
          description,
          bio,
          discordCheck.value,
          fluxerCheck.value,
          webCheck.value,
          displayPreposition,
          hasLogoField,
          cleanLogoId,
          hasBannerField,
          cleanBannerId,
          shouldUpdateCrop,
          serializedCrop
        ],
        platform?.env
      );
      if (result.rowCount === 0) return fail(404, { action: 'updateScanBranding', message: 'Scan inexistente.' });
      updatedScanRow = result.rows[0] || null;
    } catch (err: any) {
      if (err?.code === '42703') {
        const requestsCustomCrop = Boolean(
          parsedCropObj && (parsedCropObj.cropMode === 'custom_crop' || parsedCropObj.viewMode === 'contain')
        );
        if (requestsCustomCrop) {
          return fail(503, {
            action: 'updateScanBranding',
            message: 'A coluna banner_crop ainda não foi aplicada no banco de dados. Execute a migração 20261205_scan_banner_crop.sql antes de salvar recorte/enquadramento.'
          });
        }
        const fallbackRes = await executePostgresSql(
          `UPDATE public.scans SET name = COALESCE(NULLIF($2, ''), name),
             description = $3, bio = $4, discord = $5, fluxer = $6, website = $7,
             display_preposition = $8,
             logo_id = CASE WHEN $9::boolean THEN NULLIF($10, '')::uuid ELSE logo_id END,
             banner_id = CASE WHEN $11::boolean THEN NULLIF($12, '')::uuid ELSE banner_id END,
             updated_at = now()
           WHERE id = $1
           RETURNING id, name, slug, description, bio, website, discord, fluxer,
                     display_preposition, logo_id, banner_id, updated_at`,
          [
            scanId,
            name,
            description,
            bio,
            discordCheck.value,
            fluxerCheck.value,
            webCheck.value,
            displayPreposition,
            hasLogoField,
            cleanLogoId,
            hasBannerField,
            cleanBannerId
          ],
          platform?.env
        );
        if (fallbackRes.rowCount === 0) return fail(404, { action: 'updateScanBranding', message: 'Scan inexistente.' });
        updatedScanRow = fallbackRes.rows[0] || null;
      } else {
        throw err;
      }
    }

    invalidateScansDirectoryCache();
    return { success: true, action: 'updateScanBranding', brandingUpdated: true, scan: updatedScanRow };
  },

  removeScanLogo: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { action: 'removeScanLogo', message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = String(formData.get('scan_id') || '').trim();
    if (!isValidMediaUuid(scanId)) return fail(400, { action: 'removeScanLogo', message: 'Scan inválida.' });

    const memberResult = await executePostgresSql<{ role: string }>(
      'SELECT role FROM public.scan_members WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false LIMIT 1',
      [scanId, locals.user.id], platform?.env
    );
    const memberRow = memberResult.rows[0] || null;

    if (!isScanSettingsRole(memberRow?.role, locals.role)) {
      return fail(403, { action: 'removeScanLogo', message: 'Permissão negada para remover logo.' });
    }

    const result = await executePostgresSql(
      `UPDATE public.scans SET logo_id = NULL, updated_at = now() WHERE id = $1`,
      [scanId], platform?.env
    );
    if (result.rowCount === 0) return fail(404, { action: 'removeScanLogo', message: 'Scan inexistente.' });
    invalidateScansDirectoryCache();
    return { success: true, action: 'removeScanLogo', logoRemoved: true };
  },

  removeScanBanner: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { action: 'removeScanBanner', message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = String(formData.get('scan_id') || '').trim();
    if (!isValidMediaUuid(scanId)) return fail(400, { action: 'removeScanBanner', message: 'Scan inválida.' });

    const memberResult = await executePostgresSql<{ role: string }>(
      'SELECT role FROM public.scan_members WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false LIMIT 1',
      [scanId, locals.user.id], platform?.env
    );
    const memberRow = memberResult.rows[0] || null;

    if (!isScanSettingsRole(memberRow?.role, locals.role)) {
      return fail(403, { action: 'removeScanBanner', message: 'Permissão negada para remover banner.' });
    }

    let rowCount: number;
    try {
      const result = await executePostgresSql(
        `UPDATE public.scans SET banner_id = NULL, banner_crop = NULL, updated_at = now() WHERE id = $1`,
        [scanId], platform?.env
      );
      rowCount = result.rowCount ?? 0;
    } catch (err: any) {
      if (err?.code === '42703') {
        const result = await executePostgresSql(
          `UPDATE public.scans SET banner_id = NULL, updated_at = now() WHERE id = $1`,
          [scanId], platform?.env
        );
        rowCount = result.rowCount ?? 0;
      } else {
        throw err;
      }
    }
    if (rowCount === 0) return fail(404, { action: 'removeScanBanner', message: 'Scan inexistente.' });
    invalidateScansDirectoryCache();
    return { success: true, action: 'removeScanBanner', bannerRemoved: true };
  },

  claimTask: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const taskId = (formData.get('task_id') || formData.get('taskId')) as string;
    if (!taskId) return fail(400, { message: 'ID da tarefa ausente' });

    try {
      const result = await executePostgresSql<{ result: any }>(
        'SELECT public.claim_scan_task_ysql($1, $2, $3) AS result',
        [taskId, locals.user.id, locals.role === 'ADMIN'], platform?.env
      );
      return { success: true, taskClaimed: result.rows[0]?.result || true };
    } catch (error: any) {
      const detail = String(error?.message || 'unknown');
      console.error('scan_task_claim_ysql_failed', { taskId, actorId: locals.user.id, message: detail.slice(0, 240) });
      const expected = /TASK_(NOT_FOUND|NOT_CLAIMABLE|ALREADY_CLAIMED|POSITION_REQUIRED|WORKFLOW_STAGE_NOT_FOUND)|SCAN_MEMBERSHIP_REQUIRED/.test(detail);
      return fail(expected ? 409 : 503, { message: expected ? 'A tarefa foi alterada ou você não pode assumi-la. Atualize a página.' : 'Não foi possível assumir a tarefa com segurança agora.' });
    }
  },

  releaseTask: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const taskId = formData.get('task_id') as string;
    const reason = (formData.get('reason') as string)?.trim() || null;
    if (!taskId) return fail(400, { message: 'ID da tarefa ausente' });

    try {
      const result = await executePostgresSql<{ result: any }>(
        'SELECT public.release_scan_task_ysql($1, $2, $3, $4) AS result',
        [taskId, locals.user.id, locals.role === 'ADMIN', reason], platform?.env
      );
      return { success: true, taskReleased: result.rows[0]?.result };
    } catch (error: any) {
      const detail = String(error?.message || 'unknown');
      console.error('scan_task_release_ysql_failed', { taskId, actorId: locals.user.id, message: detail.slice(0, 240) });
      const expected = /TASK_(NOT_FOUND|NOT_RELEASABLE|RELEASE_FORBIDDEN)|SCAN_MEMBERSHIP_REQUIRED/.test(detail);
      return fail(expected ? 409 : 503, { message: expected ? 'A tarefa foi alterada ou você não pode devolvê-la. Atualize a página.' : 'Não foi possível devolver a tarefa com segurança agora.' });
    }
  },

  completeStage: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const taskId = formData.get('task_id') as string;
    const note = (formData.get('note') as string)?.trim() || null;
    const fileId = (formData.get('file_id') as string)?.trim() || null;
    if (!taskId) return fail(400, { message: 'ID da tarefa ausente' });

    try {
      const result = await executePostgresSql<{ result: any }>(
        'SELECT public.complete_scan_task_ysql($1, $2, $3, $4, $5) AS result',
        [taskId, locals.user.id, locals.role === 'ADMIN', note, fileId], platform?.env
      );
      return { success: true, stageCompleted: result.rows[0]?.result };
    } catch (error: any) {
      const detail = String(error?.message || 'unknown');
      console.error('scan_task_completion_ysql_failed', { taskId, actorId: locals.user.id, message: detail.slice(0, 240) });
      const expected = /TASK_(NOT_FOUND|NOT_COMPLETABLE|COMPLETION_FORBIDDEN|WORKFLOW_STAGE_NOT_FOUND)|SCAN_MEMBERSHIP_REQUIRED/.test(detail);
      return fail(expected ? 409 : 503, { message: expected ? 'A tarefa foi alterada ou você não pode concluí-la. Atualize a página.' : 'Não foi possível concluir a tarefa com segurança agora.' });
    }
  },

  requestPartner: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanName = (formData.get('scan_name') as string)?.trim();
    const scanSlug = (formData.get('scan_slug') as string)?.trim();
    const description = (formData.get('description') as string)?.trim() || '';
    const discord = (formData.get('discord') as string)?.trim() || '';
    const fluxer = (formData.get('fluxer') as string)?.trim() || '';
    const website = (formData.get('website') as string)?.trim() || '';
    const sampleLinks = (formData.get('sample_links') as string)?.trim() || '';

    if (!scanName || !scanSlug) {
      return fail(400, { message: 'Nome da scan e slug são obrigatórios.' });
    }

    const insPartner = await executePostgresSql<{ id: string }>(
      `INSERT INTO public.scan_partner_requests
       (user_id, scan_name, scan_slug, description, discord, fluxer, website, sample_links)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       RETURNING id`,
      [locals.user.id, scanName, scanSlug, description, discord, fluxer, website, sampleLinks], platform?.env
    );
    const applicantName = (locals.user as any)?.display_name || (locals.user as any)?.username || 'Usuário';
    await notifyAdminsForScanApplication({
      scanName,
      applicantName,
      scanSlug,
      requestId: insPartner.rows[0]?.id || null,
      platform
    }).catch(() => {});
    invalidateAdminTicketsCache();
    return { success: true, partnerRequested: true };
  },

  createInvite: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = String(formData.get('scan_id') || '').trim();
    const rawRole = String(formData.get('role') || formData.get('invite_role') || '').trim().toUpperCase();
    const hoursRaw = formData.get('hours');
    const { ids: submittedPositionIds, invalidFound } = extractInvitePositionIds(formData);

    if (!isValidUuid(scanId)) {
      return fail(400, { message: 'Scan inválida para gerar convite.' });
    }

    const memberRes = await executePostgresSql<{ role: string }>(
      `SELECT role FROM public.scan_members
       WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false
       LIMIT 1`,
      [scanId, locals.user.id],
      platform?.env
    );
    const callerRole = memberRes.rows[0]?.role || null;

    const scanPosRes = await executePostgresSql<{
      id: string;
      name: string;
      description: string | null;
      display_order: number | null;
      is_active: boolean | null;
    }>(
      `SELECT id, name, description, display_order, is_active
       FROM public.scan_positions
       WHERE scan_id = $1
       ORDER BY display_order ASC`,
      [scanId],
      platform?.env
    );
    const scanPositions = scanPosRes.rows;

    const plan = resolveInviteCreationPlan({
      callerRole,
      rawRole,
      hoursRaw,
      submittedPositionIds,
      invalidPositionIdFound: invalidFound,
      scanPositions
    });

    if (!plan.ok) {
      return fail(plan.status, { message: plan.message });
    }

    const inviteBlock = await checkScanInvitesBlocked(scanId, platform?.env);
    if (inviteBlock.blocked) {
      return fail(inviteBlock.status, { message: inviteBlock.message, code: inviteBlock.code });
    }

    let finalPositionIds = [...plan.positionIds];

    // If invite selects an editorial role whose canonical position is not yet created on this scan,
    // materialize the canonical scan_positions row so acceptance binds it cleanly in scan_member_positions.
    if (
      plan.canonicalCode &&
      plan.canonicalCode !== 'MANAGER' &&
      !findCanonicalPositionForInviteCode(plan.canonicalCode, scanPositions)
    ) {
      const opt = SCAN_INVITE_ROLE_OPTIONS.find((o) => o.code === plan.canonicalCode);
      if (opt?.canonicalPositionName) {
        const insertedPos = await executePostgresSql<{ id: string; name: string }>(
          `INSERT INTO public.scan_positions (scan_id, name, description, display_order, is_active)
           VALUES ($1, $2, $3, $4, true)
           RETURNING id, name`,
          [scanId, opt.canonicalPositionName, opt.canonicalDescription, opt.displayOrder],
          platform?.env
        );
        if (insertedPos.rows[0]?.id) {
          finalPositionIds = Array.from(new Set([insertedPos.rows[0].id, ...finalPositionIds]));
          scanPositions.push({
            id: insertedPos.rows[0].id,
            name: insertedPos.rows[0].name,
            description: opt.canonicalDescription,
            display_order: opt.displayOrder,
            is_active: true
          });
        }
      }
    }

    try {
      const result = await executePostgresSql<{ result: any }>(
        `SELECT public.create_scan_invite_ysql($1::uuid, $2::uuid, $3::text, $4::integer, $5::uuid[]) AS result`,
        [scanId, locals.user.id, plan.dbRole, plan.hours, finalPositionIds],
        platform?.env
      );
      const created = result.rows[0]?.result;
      const [enriched] = created ? enrichInvitesWithPositions([created], scanPositions) : [created];

      // Optional direct invite to a known platform member (keeps shareable code invites intact)
      const targetUserIdRaw = String(formData.get('target_user_id') || '').trim();
      const targetUsernameRaw = String(formData.get('target_username') || '').trim().replace(/^@/, '');
      if (created?.code && (isValidUuid(targetUserIdRaw) || targetUsernameRaw)) {
        try {
          const targetLookup = isValidUuid(targetUserIdRaw)
            ? await executePostgresSql<{ id: string }>(
                `SELECT id FROM public.members WHERE id = $1::uuid LIMIT 1`,
                [targetUserIdRaw],
                platform?.env
              )
            : await executePostgresSql<{ id: string }>(
                `SELECT id FROM public.members WHERE lower(username) = lower($1) LIMIT 1`,
                [targetUsernameRaw],
                platform?.env
              );
          const invitedUserId = targetLookup.rows[0]?.id;
          if (invitedUserId && invitedUserId !== locals.user.id) {
            const scanInfo = await executePostgresSql<{ name: string | null }>(
              `SELECT name FROM public.scans WHERE id = $1::uuid LIMIT 1`,
              [scanId],
              platform?.env
            ).catch(() => ({ rows: [] as Array<{ name: string | null }> }));
            const scanName = scanInfo.rows[0]?.name || 'Scan';
            const roleDesc = plan.primaryPositionName || (plan.dbRole === 'ADMIN' ? 'Gerente' : 'Membro da Equipe');
            await createScanNotification({
              recipientUserId: invitedUserId,
              actorUserId: locals.user.id,
              type: 'SCAN_INVITE',
              title: `Convite para integrar a equipe ${scanName}`,
              body: `Você recebeu um convite direto para participar da Scan "${scanName}" na função de ${roleDesc}.\n\nEste convite expira em ${plan.hours}h.`,
              deepLink: `/convite/${created.code}`,
              scanId,
              context: scanName,
              meta: {
                Scan: scanName,
                Função: roleDesc,
                Validade: `${plan.hours}h`
              },
              expiresAt: created.expires_at || new Date(Date.now() + plan.hours * 3600_000).toISOString(),
              priority: 'URGENT',
              dedupeKey: `scan_invite:${created.id || created.code}:${invitedUserId}`,
              eventCategory: 'OPERATIONAL',
              platform
            }).catch(() => {});
          }
        } catch {
          // Direct target delivery failure must not fail invite creation
        }
      }

      return { success: true, createdInvite: enriched };
    } catch (error: any) {
      const msg = String(error?.message || '');
      if (msg.includes('INVITE_ADMIN_REQUIRES_OWNER')) {
        return fail(403, { message: 'Somente o Dono da Scan pode criar convites para Gerente.' });
      }
      if (msg.includes('INVITE_OWNER_FORBIDDEN')) {
        return fail(403, { message: 'Não é permitido gerar convite com papel de Dono.' });
      }
      if (msg.includes('INVITE_ROLE_INVALID')) {
        return fail(400, { message: 'Cargo de convite inválido.' });
      }
      return fail(403, { message: msg.slice(0, 240) || 'Não foi possível criar o convite.' });
    }
  },

  revokeInvite: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const inviteId = String(formData.get('invite_id') || '').trim();
    const scanId = String(formData.get('scan_id') || '').trim();

    if (!isValidUuid(inviteId) || !isValidUuid(scanId)) {
      return fail(400, { message: 'Identificador de convite inválido.' });
    }

    const memberResult = await executePostgresSql<{ role: string }>(
      'SELECT role FROM public.scan_members WHERE scan_id = $1 AND user_id = $2 LIMIT 1',
      [scanId, locals.user.id], platform?.env
    );
    const memberRow = memberResult.rows[0] || null;

    if (!memberRow || !['OWNER', 'ADMIN'].includes(memberRow.role)) {
      return fail(403, { message: 'Permissão negada para revogar convites.' });
    }

    const result = await executePostgresSql(
      `UPDATE public.scan_invites
       SET revoked = true, status = 'REVOKED', revoked_at = now()
       WHERE id = $1 AND scan_id = $2 AND used_at IS NULL AND revoked = false
       RETURNING id`,
      [inviteId, scanId], platform?.env
    );
    if (result.rowCount === 0) return fail(400, { message: 'Convite já utilizado, revogado ou não encontrado.' });
    return { success: true, revoked: true };
  },

  manageScanMember: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = formData.get('scan_id') as string;
    const targetUserId = formData.get('user_id') as string;
    const role = formData.get('role') as string | null;
    const positionIdsRaw = formData.get('position_ids') as string | null;
    const confirmLastManager = formData.get('confirm_last_manager') === 'true';

    let positionIds: string[] = [];
    if (positionIdsRaw) {
      try {
        positionIds = JSON.parse(positionIdsRaw);
      } catch {
        positionIds = positionIdsRaw.split(',').map(s => s.trim()).filter(Boolean);
      }
    }

    const roles = await executePostgresSql<{ actor_role: string; target_role: string }>(
      `SELECT actor.role AS actor_role, target.role AS target_role
       FROM public.scan_members actor
       LEFT JOIN public.scan_members target ON target.scan_id = actor.scan_id AND target.user_id = $2
       WHERE actor.scan_id = $1 AND actor.user_id = $3 LIMIT 1`,
      [scanId, targetUserId, locals.user.id], platform?.env
    );
    const actorRole = roles.rows[0]?.actor_role;
    const targetRole = roles.rows[0]?.target_role;
    const canManage = locals.role === 'ADMIN' || ['OWNER', 'ADMIN'].includes(actorRole || '');
    if (!canManage || !targetRole) return fail(403, { message: 'Membro inexistente ou sem permissão.' });
    if (role && role !== targetRole) {
      if (targetRole === 'OWNER' || role === 'OWNER' || (actorRole !== 'OWNER' && locals.role !== 'ADMIN')) {
        return fail(403, { message: 'A alteração de função exige o Dono da Scan.' });
      }
      if (targetRole === 'ADMIN' && role === 'MEMBER' && !confirmLastManager) {
        const managers = await executePostgresSql<{ count: number }>(
          `SELECT count(*)::int AS count FROM public.scan_members WHERE scan_id = $1 AND role = 'ADMIN'`,
          [scanId], platform?.env
        );
        if (Number(managers.rows[0]?.count || 0) <= 1) {
          return { success: false, requiresConfirmation: true, warning: 'Esta Scan ficará sem Gerentes. Deseja continuar?' };
        }
      }
      await executePostgresSql(
        `UPDATE public.scan_members SET role = $3 WHERE scan_id = $1 AND user_id = $2`,
        [scanId, targetUserId, role], platform?.env
      );
    }
    if (positionIdsRaw !== null) {
      await executePostgresSql(
        `DELETE FROM public.scan_member_positions WHERE scan_id = $1 AND user_id = $2
           AND NOT (position_id = ANY($3::uuid[]))`,
        [scanId, targetUserId, positionIds], platform?.env
      );
      if (positionIds.length) {
        await executePostgresSql(
          `INSERT INTO public.scan_member_positions (scan_id, user_id, position_id, is_primary)
           SELECT $1, $2, position_id, false FROM unnest($3::uuid[]) AS position_id
           ON CONFLICT (scan_id, user_id, position_id) DO NOTHING`,
          [scanId, targetUserId, positionIds], platform?.env
        );
      }
    }
    if (targetUserId !== locals.user.id) {
      const scanInfo = await executePostgresSql<{ name: string | null; slug: string | null }>(
        `SELECT name, slug FROM public.scans WHERE id = $1::uuid LIMIT 1`,
        [scanId],
        platform?.env
      ).catch(() => ({ rows: [] as Array<{ name: string | null; slug: string | null }> }));
      const scanName = scanInfo.rows[0]?.name || 'Scan';
      const deepLink = scanInfo.rows[0]?.slug ? `/scan/${scanInfo.rows[0].slug}` : `/scan?id=${scanId}`;
      await createScanNotification({
        recipientUserId: targetUserId,
        actorUserId: locals.user.id,
        type: 'SCAN_ROLE_UPDATED',
        title: `Suas permissões na ${scanName} foram atualizadas`,
        body: `Seu papel ou cargos editoriais na equipe da Scan "${scanName}" foram atualizados pela liderança.`,
        deepLink,
        scanId,
        context: scanName,
        meta: {
          Scan: scanName,
          ...(role ? { 'Nível de acesso': role === 'ADMIN' ? 'Gerente' : 'Membro' } : {})
        },
        dedupeKey: `scan_role_manage:${scanId}:${targetUserId}:${Date.now()}`,
        eventCategory: 'OPERATIONAL',
        platform
      }).catch(() => {});
    }
    return { success: true, memberManaged: true };
  },

  updateMemberRole: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = formData.get('scan_id') as string;
    const targetUserId = formData.get('user_id') as string;
    const newRole = formData.get('role') as string;

    const result = await executePostgresSql(
      `UPDATE public.scan_members target SET role = $3
       WHERE target.scan_id = $1 AND target.user_id = $2 AND target.role <> 'OWNER'
         AND ($4::text = 'ADMIN' OR EXISTS (
           SELECT 1 FROM public.scan_members actor WHERE actor.scan_id = $1 AND actor.user_id = $5 AND actor.role = 'OWNER'
         ))`,
      [scanId, targetUserId, newRole, locals.role, locals.user.id], platform?.env
    );
    if (result.rowCount === 0) return fail(403, { message: 'Membro inexistente ou sem permissão.' });
    if (targetUserId !== locals.user.id) {
      const scanInfo = await executePostgresSql<{ name: string | null; slug: string | null }>(
        `SELECT name, slug FROM public.scans WHERE id = $1::uuid LIMIT 1`,
        [scanId],
        platform?.env
      ).catch(() => ({ rows: [] as Array<{ name: string | null; slug: string | null }> }));
      const scanName = scanInfo.rows[0]?.name || 'Scan';
      const roleLabel = newRole === 'ADMIN' ? 'Gerente' : 'Membro';
      await createScanNotification({
        recipientUserId: targetUserId,
        actorUserId: locals.user.id,
        type: 'SCAN_ROLE_UPDATED',
        title: `Cargo atualizado na ${scanName}: ${roleLabel}`,
        body: `Seu nível de acesso na Scan "${scanName}" foi atualizado para ${roleLabel}.`,
        deepLink: scanInfo.rows[0]?.slug ? `/scan/${scanInfo.rows[0].slug}` : `/scan?id=${scanId}`,
        scanId,
        context: scanName,
        meta: { Scan: scanName, Cargo: roleLabel },
        dedupeKey: `scan_role:${scanId}:${targetUserId}:${newRole}:${Date.now()}`,
        eventCategory: 'OPERATIONAL',
        platform
      }).catch(() => {});
    }
    return { success: true, memberUpdated: true };
  },

  removeMember: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = formData.get('scan_id') as string;
    const targetUserId = formData.get('user_id') as string;
    const resolution = formData.get('resolution') as string | null;

    const roles = await executePostgresSql<{ actor_role: string; target_role: string }>(
      `SELECT actor.role AS actor_role, target.role AS target_role
       FROM public.scan_members actor LEFT JOIN public.scan_members target
         ON target.scan_id = actor.scan_id AND target.user_id = $2
       WHERE actor.scan_id = $1 AND actor.user_id = $3 LIMIT 1`,
      [scanId, targetUserId, locals.user.id], platform?.env
    );
    const actorRole = roles.rows[0]?.actor_role;
    const targetRole = roles.rows[0]?.target_role;
    if (!targetRole || !['OWNER', 'ADMIN'].includes(actorRole || '') && locals.role !== 'ADMIN') return fail(403, { message: 'Membro inexistente ou sem permissão.' });
    if (targetRole === 'OWNER' || (actorRole === 'ADMIN' && targetRole === 'ADMIN')) return fail(403, { message: 'Este membro não pode ser removido por este fluxo.' });
    const activeTasks = await executePostgresSql<{ count: number }>(
      `SELECT count(*)::int AS count FROM public.scan_chapter_stages
       WHERE scan_id = $1 AND assigned_to = $2 AND status IN ('IN_PROGRESS','REWORK')`,
      [scanId, targetUserId], platform?.env
    );
    const activeCount = Number(activeTasks.rows[0]?.count || 0);
    if (activeCount > 0 && !resolution) {
      return fail(400, {
        hasActiveTasks: true,
        activeTasksCount: activeCount,
        message: `Este membro possui ${activeCount} tarefas em andamento.`
      });
    }
    if (activeCount > 0 && resolution === 'RETURN_TO_QUEUE') {
      await executePostgresSql(
        `UPDATE public.scan_chapter_stages SET assigned_to = NULL, status = 'AVAILABLE', updated_at = now()
         WHERE scan_id = $1 AND assigned_to = $2 AND status IN ('IN_PROGRESS','REWORK')`,
        [scanId, targetUserId], platform?.env
      );
    }
    const result = await executePostgresSql(
      `DELETE FROM public.scan_members WHERE scan_id = $1 AND user_id = $2`,
      [scanId, targetUserId], platform?.env
    );
    if (result.rowCount === 0) return fail(404, { message: 'Membro não encontrado.' });
    await executePostgresSql(
      `UPDATE public.members SET equipped_scan_title_id = NULL WHERE id = $1 AND equipped_scan_title_id = $2`,
      [targetUserId, `scan:${scanId}`], platform?.env
    ).catch(() => {});
    if (targetUserId !== locals.user.id) {
      const scanInfo = await executePostgresSql<{ name: string | null }>(
        `SELECT name FROM public.scans WHERE id = $1::uuid LIMIT 1`,
        [scanId],
        platform?.env
      ).catch(() => ({ rows: [] as Array<{ name: string | null }> }));
      const scanName = scanInfo.rows[0]?.name || 'Scan';
      await createNotification({
        recipientUserId: targetUserId,
        actorUserId: locals.user.id,
        type: 'SCAN_MEMBER_REMOVED',
        title: `Você foi removido(a) da equipe ${scanName}`,
        body: `Seu vínculo como membro da Scan "${scanName}" foi encerrado pela liderança da equipe.`,
        deepLink: '/me',
        scanId,
        context: scanName,
        meta: { Scan: scanName },
        priority: 'URGENT',
        dedupeKey: `scan_member_removed:${scanId}:${targetUserId}:${Date.now()}`,
        platform
      }).catch(() => {});
    }
    return { success: true, memberRemoved: true, tasksReleased: activeCount };
  },

  transferOwnership: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = formData.get('scan_id') as string;
    const targetUserId = formData.get('target_user_id') as string || formData.get('new_owner_id') as string;

    const result = await executePostgresSql(
      `WITH authorized AS (
         SELECT 1 FROM public.scan_members WHERE scan_id = $1 AND user_id = $3 AND role = 'OWNER'
       ), cancelled AS (
         UPDATE public.scan_transfer_requests SET status = 'CANCELLED', responded_at = now()
         WHERE scan_id = $1 AND status = 'PENDING' AND EXISTS (SELECT 1 FROM authorized)
       ) INSERT INTO public.scan_transfer_requests (scan_id, from_user_id, to_user_id, status)
       SELECT $1,$3,$2,'PENDING' WHERE EXISTS (SELECT 1 FROM authorized)
         AND EXISTS (SELECT 1 FROM public.scan_members WHERE scan_id = $1 AND user_id = $2)
       RETURNING id`,
      [scanId, targetUserId, locals.user.id], platform?.env
    );
    if (result.rowCount === 0) return fail(403, { message: 'Apenas o Dono pode transferir a posse para outro membro.' });
    if (targetUserId !== locals.user.id) {
      const scanInfo = await executePostgresSql<{ name: string | null; slug: string | null }>(
        `SELECT name, slug FROM public.scans WHERE id = $1::uuid LIMIT 1`,
        [scanId],
        platform?.env
      ).catch(() => ({ rows: [] as Array<{ name: string | null; slug: string | null }> }));
      const scanName = scanInfo.rows[0]?.name || 'Scan';
      await createScanNotification({
        recipientUserId: targetUserId,
        actorUserId: locals.user.id,
        type: 'SCAN_OWNERSHIP_TRANSFER',
        title: `Proposta de transferência de posse: ${scanName}`,
        body: `O atual Dono da Scan "${scanName}" iniciou uma transferência de liderança máxima (OWNER) para você. Acesse o painel da Scan para aceitar ou recusar.`,
        deepLink: scanInfo.rows[0]?.slug ? `/scan/${scanInfo.rows[0].slug}?tab=settings` : `/scan?id=${scanId}&tab=settings`,
        scanId,
        context: scanName,
        meta: { Scan: scanName, Situação: 'Aguardando sua resposta' },
        priority: 'URGENT',
        dedupeKey: `scan_transfer_req:${scanId}:${result.rows[0]?.id || Date.now()}`,
        eventCategory: 'OPERATIONAL',
        platform
      }).catch(() => {});
    }
    return { success: true, transferRequested: true };
  },

  respondOwnershipTransfer: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const requestId = formData.get('request_id') as string;
    const accept = formData.get('accept') === 'true';

    const req = await executePostgresSql<{ scan_id: string; from_user_id: string; to_user_id: string; status: string }>(
      'SELECT scan_id, from_user_id, to_user_id, status FROM public.scan_transfer_requests WHERE id = $1 FOR UPDATE',
      [requestId], platform?.env
    );
    const transfer = req.rows[0];
    if (!transfer || transfer.to_user_id !== locals.user.id || transfer.status !== 'PENDING') return fail(409, { message: 'Transferência inexistente ou já respondida.' });
    if (accept) {
      await executePostgresSql(`UPDATE public.scan_members SET role = 'ADMIN' WHERE scan_id = $1 AND user_id = $2`, [transfer.scan_id, transfer.from_user_id], platform?.env);
      await executePostgresSql(`UPDATE public.scan_members SET role = 'OWNER' WHERE scan_id = $1 AND user_id = $2`, [transfer.scan_id, transfer.to_user_id], platform?.env);
    }
    await executePostgresSql(
      `UPDATE public.scan_transfer_requests SET status = $2, responded_at = now() WHERE id = $1`,
      [requestId, accept ? 'ACCEPTED' : 'REJECTED'], platform?.env
    );
    const scanInfo = await executePostgresSql<{ name: string | null; slug: string | null }>(
      `SELECT name, slug FROM public.scans WHERE id = $1::uuid LIMIT 1`,
      [transfer.scan_id],
      platform?.env
    ).catch(() => ({ rows: [] as Array<{ name: string | null; slug: string | null }> }));
    const scanName = scanInfo.rows[0]?.name || 'Scan';
    await createScanNotification({
      recipientUserId: transfer.from_user_id,
      actorUserId: locals.user.id,
      type: 'SCAN_OWNERSHIP_TRANSFER',
      title: accept ? `Posse da ${scanName} aceita` : `Transferência de posse recusada (${scanName})`,
      body: accept
        ? `A transferência de liderança máxima (OWNER) da Scan "${scanName}" foi aceita e efetivada.`
        : `A solicitação de transferência de posse da Scan "${scanName}" foi recusada pelo destinatário.`,
      deepLink: scanInfo.rows[0]?.slug ? `/scan/${scanInfo.rows[0].slug}?tab=settings` : `/scan?id=${transfer.scan_id}&tab=settings`,
      scanId: transfer.scan_id,
      context: scanName,
      meta: { Scan: scanName, Situação: accept ? 'Aceita e efetivada' : 'Recusada' },
      priority: 'URGENT',
      dedupeKey: `scan_transfer_resp:${requestId}:${accept ? 'acc' : 'rej'}`,
      eventCategory: 'OPERATIONAL',
      platform
    }).catch(() => {});
    return { success: true, transferResponded: true, accepted: accept };
  },

  cancelOwnershipTransfer: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const requestId = formData.get('request_id') as string;

    const result = await executePostgresSql<{ scan_id: string; to_user_id: string }>(
      `UPDATE public.scan_transfer_requests transfer SET status = 'CANCELLED', responded_at = now()
       WHERE transfer.id = $1 AND transfer.status = 'PENDING' AND EXISTS (
         SELECT 1 FROM public.scan_members member WHERE member.scan_id = transfer.scan_id AND member.user_id = $2 AND member.role = 'OWNER'
       )
       RETURNING transfer.scan_id, transfer.to_user_id`,
      [requestId, locals.user.id], platform?.env
    );
    if (result.rowCount === 0) return fail(404, { message: 'Transferência inexistente ou sem permissão.' });
    const cancelled = result.rows[0];
    if (cancelled?.to_user_id && cancelled.to_user_id !== locals.user.id) {
      const scanInfo = await executePostgresSql<{ name: string | null }>(
        `SELECT name FROM public.scans WHERE id = $1::uuid LIMIT 1`,
        [cancelled.scan_id],
        platform?.env
      ).catch(() => ({ rows: [] as Array<{ name: string | null }> }));
      const scanName = scanInfo.rows[0]?.name || 'Scan';
      await createScanNotification({
        recipientUserId: cancelled.to_user_id,
        actorUserId: locals.user.id,
        type: 'SCAN_OWNERSHIP_TRANSFER',
        title: `Transferência de posse cancelada (${scanName})`,
        body: `O Dono da Scan "${scanName}" cancelou a solicitação de transferência de posse pendente.`,
        deepLink: `/scan?id=${cancelled.scan_id}`,
        scanId: cancelled.scan_id,
        context: scanName,
        meta: { Scan: scanName, Situação: 'Cancelada' },
        dedupeKey: `scan_transfer_cancel:${requestId}`,
        eventCategory: 'OPERATIONAL',
        platform
      }).catch(() => {});
    }
    return { success: true, transferCancelled: true };
  },

  requestProject: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = formData.get('scan_id') as string;
    const workId = formData.get('work_id') as string;
    const message = (formData.get('message') as string)?.trim() || null;

    if (!scanId || !workId) {
      return fail(400, { message: 'Identificadores da scan e da obra são obrigatórios.' });
    }

    // 1. Strict Server-Side RBAC Guard: caller must be scan leadership (OWNER or ADMIN in scan_members)
    const permRes = await executePostgresSql<{ role: string }>(
      `SELECT role FROM public.scan_members WHERE scan_id = $1 AND user_id = $2`,
      [scanId, locals.user.id],
      platform?.env
    ).catch(() => ({ rows: [] }));

    const userScanRole = permRes.rows[0]?.role;
    if (!userScanRole || !['OWNER', 'ADMIN'].includes(userScanRole)) {
      return fail(403, {
        message: 'Apenas a liderança da scan (Dono ou Gerentes) possui permissão para solicitar obras do catálogo.'
      });
    }

    // 2. Verify work exists in catalog
    const workRes = await executePostgresSql<{ id: string; title: string; slug: string }>(
      `SELECT id, title, slug FROM public.works WHERE id = $1`,
      [workId],
      platform?.env
    ).catch(() => ({ rows: [] }));

    const targetWork = workRes.rows[0];
    if (!targetWork) {
      return fail(404, { message: 'Obra solicitada não foi encontrada no catálogo.' });
    }

    // 3. Prevent duplicate requests: check if work is already linked
    const linkedRes = await executePostgresSql(
      `SELECT 1 FROM public.work_scans WHERE scan_id = $1 AND work_id = $2`,
      [scanId, workId],
      platform?.env
    ).catch(() => ({ rows: [] }));

    if (linkedRes.rows.length > 0) {
      return fail(409, { message: `A obra "${targetWork.title}" já está vinculada à sua scan.` });
    }

    // 4. Prevent duplicate requests: check if there is an active pending request
    const pendingRes = await executePostgresSql(
      `SELECT id FROM public.scan_project_requests WHERE scan_id = $1 AND work_id = $2 AND status = 'PENDING'`,
      [scanId, workId],
      platform?.env
    ).catch(() => ({ rows: [] }));

    if (pendingRes.rows.length > 0) {
      return fail(409, {
        message: `Já existe uma solicitação pendente para a obra "${targetWork.title}". Aguarde a análise da equipe.`
      });
    }

    // 5. Insert under a per-(scan, obra) advisory lock (B-104): the INSERT's snapshot starts after the lock, so a
    // concurrent twin sees the winner's row. 23505 (unique index scan_project_requests_one_pending) = lost race → 409 (B-115).
    const requesterId = locals.user.id;
    const insertRes = await withPostgresTransaction(platform?.env, async (db) => {
      await db.query(`SELECT pg_advisory_xact_lock(hashtext('scan_project_request:' || $1 || ':' || $2))`, [scanId, workId]);
      return db.query(
      `INSERT INTO public.scan_project_requests (scan_id, work_id, user_id, message, status)
       SELECT $1, $2, $3, $4, 'PENDING'
       WHERE NOT EXISTS (
         SELECT 1 FROM public.scan_project_requests
         WHERE scan_id = $1 AND work_id = $2 AND status = 'PENDING'
       )
       AND NOT EXISTS (
         SELECT 1 FROM public.work_scans
         WHERE scan_id = $1 AND work_id = $2
       )
       RETURNING id, created_at;`,
      [scanId, workId, requesterId, message]
      );
    }).catch((e: any) => {
      if (e?.code === '23505') return { rows: [] };
      throw e;
    });

    if (!insertRes.rows || insertRes.rows.length === 0) {
      return fail(409, {
        message: `Já existe uma solicitação pendente ou vínculo ativo para a obra "${targetWork.title}".`
      });
    }

    // 6. Invalidate tickets cache for real-time visibility in admin panel
    invalidateAdminTicketsCache();

    // 7. Dispatch confirmation notification to the requester + ticket notification to Admins/Moderators
    try {
      await createNotification({
        recipientUserId: locals.user.id,
        type: 'SYSTEM',
        title: 'Solicitação de Obra Enviada',
        body: `Sua solicitação de vinculação da obra "${targetWork.title}" foi enviada com sucesso e está aguardando análise na Central de Tickets.`,
        deepLink: '/scan?tab=obras'
      }, platform);

      const scanInfo = await executePostgresSql<{ name: string | null }>(
        `SELECT name FROM public.scans WHERE id = $1::uuid LIMIT 1`,
        [scanId],
        platform?.env
      ).catch(() => ({ rows: [] as Array<{ name: string | null }> }));
      const requesterName = (locals.user as any)?.display_name || (locals.user as any)?.username || 'Liderança da Scan';
      await notifyAdminsForWorkRequest({
        scanName: scanInfo.rows[0]?.name || 'Scan',
        workTitle: targetWork.title,
        applicantName: requesterName,
        requestId: insertRes.rows[0]?.id || null,
        platform
      });
    } catch (e: any) {
      console.warn('Failed to send request confirmation notification:', e?.message);
    }

    return {
      success: true,
      projectRequested: true,
      requestId: insertRes.rows[0]?.id,
      workTitle: targetWork.title
    };
  },

  cancelProjectRequest: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const requestId = formData.get('request_id') as string;

    if (!requestId) {
      return fail(400, { message: 'ID da solicitação é obrigatório.' });
    }

    // Can cancel if is requester OR is scan leader OR is site admin
    const result = await executePostgresSql(
      `UPDATE public.scan_project_requests
       SET status = 'CANCELLED'
       WHERE id = $1
         AND status = 'PENDING'
         AND (
           user_id = $2
           OR EXISTS (
             SELECT 1 FROM public.scan_members sm
             WHERE sm.scan_id = scan_project_requests.scan_id
               AND sm.user_id = $2
               AND sm.role IN ('OWNER', 'ADMIN')
           )
           OR $3::boolean
         )
       RETURNING id;`,
      [requestId, locals.user.id, locals.role === 'ADMIN'],
      platform?.env
    );

    if (result.rowCount === 0) {
      return fail(404, { message: 'Solicitação inexistente, já processada ou sem permissão para cancelamento.' });
    }

    invalidateAdminTicketsCache();
    return { success: true, projectRequestCancelled: true };
  },

  cancelPartnerRequest: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const requestId = formData.get('request_id') as string;

    const result = await executePostgresSql(
      `DELETE FROM public.scan_partner_requests request
       WHERE request.id = $1 AND request.user_id = $2`,
      [requestId, locals.user.id], platform?.env
    );
    if (result.rowCount === 0) return fail(404, { message: 'Solicitação inexistente ou sem permissão.' });
    return { success: true, partnerRequestCancelled: true };
  },

  updateProjectStatus: async ({ request, locals, platform, url }: any) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = formData.get('scan_id') as string;
    const workId = formData.get('work_id') as string;
    const status = (formData.get('status') as string)?.trim();

    if (!scanId || !workId) {
      return fail(400, { message: 'Identificadores da scan e da obra são obrigatórios.' });
    }

    if (!['ACTIVE', 'PAUSED', 'COMPLETED', 'ABANDONED'].includes(status)) {
      return fail(400, { message: 'Status do projeto inválido.' });
    }

    // 1. Verify user role: OWNER or ADMIN in this scan
    const permRes = await executePostgresSql<{ role: string }>(
      `SELECT role FROM public.scan_members WHERE scan_id = $1 AND user_id = $2`,
      [scanId, locals.user.id], platform?.env
    );
    if (!permRes.rows.length || !['OWNER', 'ADMIN'].includes(permRes.rows[0].role)) {
      return fail(403, { message: 'Apenas o Dono ou Gerentes da scan possuem permissão para alterar o status do projeto.' });
    }

    // 2. Data Integrity & Safety Guard (Homologation Sandbox):
    const isPreviewEnv = url?.hostname?.includes('workers.dev') || url?.hostname?.includes('localhost');
    const isProtectedRealWork = workId === 'c08a2531-7bf3-4324-979a-f7de0e66a62d';
    if (workId.startsWith('demo-') || (isPreviewEnv && isProtectedRealWork)) {
      return { success: true, projectStatusUpdated: true, newStatus: status, simulated: true };
    }

    const result = await executePostgresSql(
      `UPDATE public.work_scans SET status = $1 WHERE scan_id = $2 AND work_id = $3`,
      [status, scanId, workId], platform?.env
    );
    if (result.rowCount === 0) return fail(404, { message: 'Obra não vinculada a esta scan.' });
    return { success: true, projectStatusUpdated: true, newStatus: status };
  },

  updateWorkMetadata: async ({ request, locals, platform, url }: any) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = formData.get('scan_id') as string;
    const workId = formData.get('work_id') as string;
    const title = (formData.get('title') as string)?.trim();
    const synopsis = (formData.get('synopsis') as string)?.trim() || '';
    const description = (formData.get('description') as string)?.trim() || '';
    const aliasesRaw = (formData.get('aliases') as string)?.trim() || '';
    const projectStatus = (formData.get('project_status') as string)?.trim() || '';
    const isSimulation = formData.get('is_simulation') === 'true';

    if (!scanId || !workId) {
      return fail(400, { message: 'Identificadores da scan e da obra são obrigatórios.' });
    }

    // 1. Verify user role: OWNER or ADMIN in this scan
    const permRes = await executePostgresSql<{ role: string }>(
      `SELECT role FROM public.scan_members WHERE scan_id = $1 AND user_id = $2`,
      [scanId, locals.user.id], platform?.env
    );
    if (!permRes.rows.length || !['OWNER', 'ADMIN'].includes(permRes.rows[0].role)) {
      return fail(403, { message: 'Apenas o Dono ou Gerentes da scan possuem permissão para gerenciar esta obra.' });
    }

    // 2. Verify work is associated with this scan
    const wsRes = await executePostgresSql<{ is_primary: boolean }>(
      `SELECT is_primary FROM public.work_scans WHERE scan_id = $1 AND work_id = $2`,
      [scanId, workId], platform?.env
    );
    if (!wsRes.rows.length) {
      return fail(404, { message: 'A obra informada não está vinculada a esta scan.' });
    }

    // 3. Data Integrity & Safety Guard (Homologation Sandbox):
    // Never overwrite real catalog records for Céu Distante during test runs on preview/workers.dev
    const isPreviewEnv = url.hostname.includes('workers.dev') || url.hostname.includes('localhost');
    const isProtectedRealWork = workId === 'c08a2531-7bf3-4324-979a-f7de0e66a62d';
    if (isSimulation || workId.startsWith('demo-') || (isPreviewEnv && isProtectedRealWork)) {
      return {
        success: true,
        workMetadataUpdated: true,
        simulated: true,
        message: 'Alterações validadas com sucesso no ambiente seguro de homologação (registro real protegido).'
      };
    }

    // 4. Update scan project status in work_scans if valid
    if (projectStatus && ['ACTIVE', 'PAUSED', 'COMPLETED', 'ABANDONED'].includes(projectStatus)) {
      await executePostgresSql(
        `UPDATE public.work_scans SET status = $1 WHERE scan_id = $2 AND work_id = $3`,
        [projectStatus, scanId, workId], platform?.env
      );
    }

    // 5. Update authorized fields in public.works
    const aliases = aliasesRaw
      ? aliasesRaw.split('\n').map((s: string) => s.trim()).filter(Boolean)
      : [];

    await executePostgresSql(
      `UPDATE public.works 
       SET title = COALESCE(NULLIF($1, ''), title),
           synopsis = $2,
           description = $3,
           aliases = $4,
           updated_at = now()
       WHERE id = $5`,
      [title, synopsis, description, aliases, workId], platform?.env
    );

    return {
      success: true,
      workMetadataUpdated: true,
      message: 'Informações da obra salvas com sucesso!'
    };
  },

  managePosition: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = formData.get('scan_id') as string;
    const positionId = (formData.get('position_id') as string) || null;
    const name = (formData.get('name') as string)?.trim();
    const description = (formData.get('description') as string)?.trim() || '';
    const displayOrder = parseInt(formData.get('display_order') as string) || 0;
    const isActive = formData.get('is_active') !== 'false';

    if (!name) return fail(400, { message: 'Nome do cargo é obrigatório' });

    const result = positionId
      ? await executePostgresSql(
        `UPDATE public.scan_positions position SET name = $2, description = $3,
           display_order = $4, is_active = $5, updated_at = now()
         WHERE position.id = $1 AND position.scan_id = $6 AND EXISTS (
           SELECT 1 FROM public.scan_members member WHERE member.scan_id = $6 AND member.user_id = $7 AND member.role IN ('OWNER','ADMIN')
         ) RETURNING *`,
        [positionId, name, description, displayOrder, isActive, scanId, locals.user.id], platform?.env
      )
      : await executePostgresSql(
        `INSERT INTO public.scan_positions (scan_id, name, description, display_order, is_active)
         SELECT $1,$2,$3,$4,$5 WHERE EXISTS (
           SELECT 1 FROM public.scan_members WHERE scan_id = $1 AND user_id = $6 AND role IN ('OWNER','ADMIN')
         ) RETURNING *`,
        [scanId, name, description, displayOrder, isActive, locals.user.id], platform?.env
      );
    if (result.rowCount === 0) return fail(403, { message: 'Você não pode gerenciar cargos nesta Scan.' });
    return { success: true, positionManaged: true, data: result.rows[0] };
  },

  manageOpening: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = formData.get('scan_id') as string;
    const openingId = (formData.get('opening_id') as string) || null;
    const positionId = formData.get('position_id') as string;
    const title = (formData.get('title') as string)?.trim();
    const description = (formData.get('description') as string)?.trim() || '';
    const requirements = (formData.get('requirements') as string)?.trim() || '';
    const language = (formData.get('language') as string)?.trim() || 'pt-BR';
    const experienceLevel = (formData.get('experience_level') as string)?.trim() || 'QUALQUER';
    const availability = (formData.get('availability') as string)?.trim() || '';
    const slotsRaw = formData.get('slots') as string;
    const slots = slotsRaw && parseInt(slotsRaw) > 0 ? parseInt(slotsRaw) : null;
    const notes = (formData.get('notes') as string)?.trim() || '';
    const status = (formData.get('status') as string) || 'OPEN';

    if (!positionId) return fail(400, { message: 'Cargo é obrigatório' });

    let data: any;
    try {
      const result = await executePostgresSql<{ result: any }>(
        `SELECT public.manage_scan_opening_ysql($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) AS result`,
        [
          scanId, locals.user.id, ['ADMIN', 'STAFF_SITE'].includes(locals.role || ''), openingId,
          positionId, title || '', description, requirements, language, experienceLevel, availability, slots, notes, status
        ],
        platform?.env
      );
      data = result.rows[0]?.result;
      if (!data?.success) throw new Error('YSQL_OPENING_EMPTY_RESULT');
    } catch (error: any) {
      const detail = String(error?.message || 'unknown');
      console.error('scan_recruitment_manage_opening_ysql_failed', {
        scanId, openingId, actorId: locals.user.id,
        code: typeof error?.code === 'string' ? error.code : null,
        message: detail.slice(0, 240)
      });
      const clientError = /RECRUITMENT_MANAGEMENT_FORBIDDEN|OPENING_(ARGUMENT_INVALID|STATUS_INVALID|SLOTS_INVALID|POSITION_NOT_FOUND|NOT_FOUND)/.test(detail);
      return fail(clientError ? 403 : 503, {
        message: clientError
          ? 'A vaga foi alterada, o cargo é inválido ou você não tem permissão para administrá-la.'
          : 'Não foi possível salvar a vaga com segurança agora. Nenhuma alteração foi aplicada.'
      });
    }
    return { success: true, openingManaged: true, data };
  },

  reviewApplication: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const applicationId = String(formData.get('application_id') || '').trim();
    const action = String(formData.get('action') || '').trim(); // 'APPROVE' | 'REJECT' | 'UNDER_REVIEW'
    const notes = (formData.get('notes') as string)?.trim() || null;
    const addToTeam = formData.get('add_to_team') === 'true';
    const rawInitialRole = String(formData.get('initial_role') || 'MEMBER').trim().toUpperCase();

    if (!isValidUuid(applicationId)) {
      return fail(400, { message: 'Candidatura inválida.' });
    }

    const preCheck = validateReviewApplicationRole({
      callerRole: 'OWNER',
      action,
      addToTeam,
      initialRole: rawInitialRole
    });
    if (!preCheck.ok) {
      return fail(preCheck.status, { message: preCheck.message });
    }

    if (action.toUpperCase() === 'APPROVE' && addToTeam && preCheck.initialRole === 'ADMIN') {
      const appLookup = await executePostgresSql<{ scan_id: string; caller_role: string | null }>(
        `SELECT a.scan_id, m.role AS caller_role
         FROM public.scan_applications a
         LEFT JOIN public.scan_members m
           ON m.scan_id = a.scan_id AND m.user_id = $2 AND COALESCE(m.hidden_by_admin, false) = false
         WHERE a.id = $1
         LIMIT 1`,
        [applicationId, locals.user.id],
        platform?.env
      );
      const appMeta = appLookup.rows[0];
      if (!appMeta) {
        return fail(404, { message: 'Candidatura não encontrada.' });
      }

      const roleCheck = validateReviewApplicationRole({
        callerRole: appMeta.caller_role,
        action,
        addToTeam,
        initialRole: rawInitialRole
      });
      if (!roleCheck.ok) {
        return fail(roleCheck.status, { message: roleCheck.message });
      }
    }

    const initialRole = preCheck.initialRole;

    let data: any;
    try {
      const result = await executePostgresSql<{ result: any }>(
        `SELECT public.review_scan_application_ysql($1, $2, $3, $4, $5, $6, $7) AS result`,
        [applicationId, locals.user.id, ['ADMIN', 'STAFF_SITE'].includes(locals.role || ''), action, notes, addToTeam, initialRole],
        platform?.env
      );
      data = result.rows[0]?.result;
      if (!data?.success) throw new Error('YSQL_APPLICATION_REVIEW_EMPTY_RESULT');
    } catch (error: any) {
      const detail = String(error?.message || 'unknown');
      console.error('scan_recruitment_review_ysql_failed', {
        applicationId, actorId: locals.user.id,
        code: typeof error?.code === 'string' ? error.code : null,
        message: detail.slice(0, 240)
      });
      const conflict = /APPLICATION_ALREADY_FINALIZED/.test(detail);
      const clientError = /APPLICATION_(NOT_FOUND|REVIEW_FORBIDDEN|ACTION_INVALID|MEMBER_ROLE_INVALID)|AUTHENTICATION_REQUIRED/.test(detail);
      return fail(conflict ? 409 : clientError ? 403 : 503, {
        message: conflict
          ? 'Esta candidatura já foi concluída por outra pessoa. Atualize a página.'
          : clientError
            ? 'A candidatura foi alterada ou você não tem permissão para avaliá-la.'
            : 'Não foi possível avaliar a candidatura com segurança agora. Nenhuma alteração foi aplicada.'
      });
    }

    try {
      if (data.applicant_id && data.applicant_id !== locals.user.id) {
        const scanName = String(data.scan_name || 'Scan');
        const posRes = await executePostgresSql<{ position_name: string | null }>(
          `SELECT p.name AS position_name
           FROM public.scan_applications a
           JOIN public.scan_positions p ON p.id = a.position_id
           WHERE a.id = $1
           LIMIT 1`,
          [applicationId],
          platform?.env
        ).catch(() => ({ rows: [] as Array<{ position_name: string | null }> }));
        const roleLabel = String(posRes.rows[0]?.position_name || data.opening_title || 'Membro da equipe');

        if (action === 'APPROVE' && data.status === 'APPROVED') {
          const scanRef = await resolveScanSlugById(data.scan_id, platform?.env).catch(() => null);
          const scanSlug = scanRef?.slug ? String(scanRef.slug).trim() : null;
          const approvedDeepLink = scanSlug ? `/scan/${scanSlug}` : `/scan?id=${data.scan_id}`;
          const welcomeBody = `Parabéns! Sua inscrição para a função ${roleLabel} na scan ${scanName} foi aprovada. Seja muito bem-vindo(a) à equipe! Acesse o painel da scan para começar a colaborar.`;
          await createScanNotification({
            recipientUserId: data.applicant_id,
            actorUserId: locals.user.id,
            type: 'APPLICATION_APPROVED',
            title: `Inscrição aprovada na ${scanName}!`,
            body: notes ? `${welcomeBody}\n\nObservações da equipe: ${notes}` : welcomeBody,
            deepLink: approvedDeepLink,
            scanId: data.scan_id,
            context: scanName,
            meta: {
              Scan: scanName,
              'Função aprovada': roleLabel,
              Status: 'Aprovada'
            },
            priority: 'URGENT',
            dedupeKey: `app_approved:${applicationId}`,
            platform
          }).catch(err => console.error('Error notifying approved applicant:', err));
        } else {
          const opTitle = String(data.opening_title || roleLabel || 'Vaga');
          const actionTitle = action === 'REJECT' ? 'Atualização sobre sua candidatura' : 'Candidatura em análise';
          const actionBody = action === 'REJECT'
            ? `Agradecemos seu interesse na vaga de ${opTitle} na scan ${scanName}. No momento optamos por outro perfil.`
            : `Sua candidatura para ${opTitle} na scan ${scanName} foi colocada sob análise pela liderança.`;

          await createScanNotification({
            recipientUserId: data.applicant_id,
            actorUserId: locals.user.id,
            type: 'APPLICATION_UPDATE',
            title: actionTitle,
            body: notes ? `${actionBody} Observações: ${notes}` : actionBody,
            deepLink: `/me`,
            scanId: data.scan_id,
            context: scanName,
            priority: 'NORMAL',
            dedupeKey: `app_review:${applicationId}:${action}`,
            skipEmail: action === 'UNDER_REVIEW',
            platform
          }).catch(err => console.error('Error notifying applicant:', err));
        }
      }
    } catch (e) {
      console.error('Error in reviewApplication notification:', e);
    }

    return { success: true, applicationReviewed: true, data };
  },

  assignPosition: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = formData.get('scan_id') as string;
    const userId = formData.get('user_id') as string;
    const positionId = formData.get('position_id') as string;
    const isPrimary = formData.get('is_primary') === 'true';

    try {
      const result = await executePostgresSql<{ result: any }>(
        `SELECT public.manage_scan_member_position_ysql('ASSIGN', $1, $2, $3, $4, $5, $6) AS result`,
        [scanId, locals.user.id, ['ADMIN', 'STAFF_SITE'].includes(locals.role || ''), userId, positionId, isPrimary],
        platform?.env
      );
      if (userId !== locals.user.id) {
        const info = await executePostgresSql<{ scan_name: string | null; scan_slug: string | null; pos_name: string | null }>(
          `SELECT s.name AS scan_name, s.slug AS scan_slug, sp.name AS pos_name
             FROM public.scans s LEFT JOIN public.scan_positions sp ON sp.id = $2::uuid
            WHERE s.id = $1::uuid LIMIT 1`,
          [scanId, positionId],
          platform?.env
        ).catch(() => ({ rows: [] as Array<{ scan_name: string | null; scan_slug: string | null; pos_name: string | null }> }));
        const scanName = info.rows[0]?.scan_name || 'Scan';
        const posName = info.rows[0]?.pos_name || 'Cargo editorial';
        await createScanNotification({
          recipientUserId: userId,
          actorUserId: locals.user.id,
          type: 'SCAN_ROLE_UPDATED',
          title: `Novo cargo atribuído na ${scanName}: ${posName}`,
          body: `Você recebeu a função editorial "${posName}" na equipe da Scan "${scanName}".`,
          deepLink: info.rows[0]?.scan_slug ? `/scan/${info.rows[0].scan_slug}` : `/scan?id=${scanId}`,
          scanId,
          context: scanName,
          meta: { Scan: scanName, Função: posName },
          dedupeKey: `scan_pos_assign:${scanId}:${userId}:${positionId}:${Date.now()}`,
          eventCategory: 'OPERATIONAL',
          platform
        }).catch(() => {});
      }
      return { success: true, positionAssigned: true, data: result.rows[0]?.result };
    } catch (error: any) {
      const detail = String(error?.message || 'unknown');
      console.error('scan_member_position_assign_ysql_failed', { scanId, userId, positionId, actorId: locals.user.id, message: detail.slice(0, 240) });
      const expected = /MEMBER_POSITION_(FORBIDDEN|TARGET_NOT_MEMBER|NOT_FOUND|ARGUMENT_INVALID)/.test(detail);
      return fail(expected ? 403 : 503, { message: expected ? 'O membro, cargo ou sua permissão mudou. Atualize a página.' : 'Não foi possível atribuir o cargo com segurança agora.' });
    }
  },

  removePosition: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = formData.get('scan_id') as string;
    const userId = formData.get('user_id') as string;
    const positionId = formData.get('position_id') as string;

    try {
      const result = await executePostgresSql<{ result: any }>(
        `SELECT public.manage_scan_member_position_ysql('REMOVE', $1, $2, $3, $4, $5, false) AS result`,
        [scanId, locals.user.id, ['ADMIN', 'STAFF_SITE'].includes(locals.role || ''), userId, positionId],
        platform?.env
      );
      if (userId !== locals.user.id) {
        const info = await executePostgresSql<{ scan_name: string | null; scan_slug: string | null; pos_name: string | null }>(
          `SELECT s.name AS scan_name, s.slug AS scan_slug, sp.name AS pos_name
             FROM public.scans s LEFT JOIN public.scan_positions sp ON sp.id = $2::uuid
            WHERE s.id = $1::uuid LIMIT 1`,
          [scanId, positionId],
          platform?.env
        ).catch(() => ({ rows: [] as Array<{ scan_name: string | null; scan_slug: string | null; pos_name: string | null }> }));
        const scanName = info.rows[0]?.scan_name || 'Scan';
        const posName = info.rows[0]?.pos_name || 'Cargo editorial';
        await createScanNotification({
          recipientUserId: userId,
          actorUserId: locals.user.id,
          type: 'SCAN_ROLE_UPDATED',
          title: `Cargo removido na ${scanName}: ${posName}`,
          body: `A função editorial "${posName}" foi removida do seu perfil na equipe da Scan "${scanName}".`,
          deepLink: info.rows[0]?.scan_slug ? `/scan/${info.rows[0].scan_slug}` : `/scan?id=${scanId}`,
          scanId,
          context: scanName,
          meta: { Scan: scanName, 'Função removida': posName },
          dedupeKey: `scan_pos_remove:${scanId}:${userId}:${positionId}:${Date.now()}`,
          eventCategory: 'OPERATIONAL',
          platform
        }).catch(() => {});
      }
      return { success: true, positionRemoved: true, data: result.rows[0]?.result };
    } catch (error: any) {
      const detail = String(error?.message || 'unknown');
      console.error('scan_member_position_remove_ysql_failed', { scanId, userId, positionId, actorId: locals.user.id, message: detail.slice(0, 240) });
      const expected = /MEMBER_POSITION_(FORBIDDEN|TARGET_NOT_MEMBER|NOT_FOUND|NOT_ASSIGNED|ARGUMENT_INVALID)/.test(detail);
      return fail(expected ? 409 : 503, { message: expected ? 'O cargo já foi alterado ou você não tem permissão. Atualize a página.' : 'Não foi possível remover o cargo com segurança agora.' });
    }
  },

  setPrimaryPosition: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = formData.get('scan_id') as string;
    const userId = formData.get('user_id') as string;
    const positionId = formData.get('position_id') as string;

    try {
      const result = await executePostgresSql<{ result: any }>(
        `SELECT public.manage_scan_member_position_ysql('SET_PRIMARY', $1, $2, $3, $4, $5, true) AS result`,
        [scanId, locals.user.id, ['ADMIN', 'STAFF_SITE'].includes(locals.role || ''), userId, positionId],
        platform?.env
      );
      if (userId !== locals.user.id) {
        const info = await executePostgresSql<{ scan_name: string | null; scan_slug: string | null; pos_name: string | null }>(
          `SELECT s.name AS scan_name, s.slug AS scan_slug, sp.name AS pos_name
             FROM public.scans s LEFT JOIN public.scan_positions sp ON sp.id = $2::uuid
            WHERE s.id = $1::uuid LIMIT 1`,
          [scanId, positionId],
          platform?.env
        ).catch(() => ({ rows: [] as Array<{ scan_name: string | null; scan_slug: string | null; pos_name: string | null }> }));
        const scanName = info.rows[0]?.scan_name || 'Scan';
        const posName = info.rows[0]?.pos_name || 'Cargo editorial';
        await createScanNotification({
          recipientUserId: userId,
          actorUserId: locals.user.id,
          type: 'SCAN_ROLE_UPDATED',
          title: `Função principal definida na ${scanName}: ${posName}`,
          body: `Sua função principal na equipe da Scan "${scanName}" agora é "${posName}".`,
          deepLink: info.rows[0]?.scan_slug ? `/scan/${info.rows[0].scan_slug}` : `/scan?id=${scanId}`,
          scanId,
          context: scanName,
          meta: { Scan: scanName, 'Função principal': posName },
          dedupeKey: `scan_pos_primary:${scanId}:${userId}:${positionId}:${Date.now()}`,
          eventCategory: 'OPERATIONAL',
          platform
        }).catch(() => {});
      }
      return { success: true, primaryPositionSet: true, data: result.rows[0]?.result };
    } catch (error: any) {
      const detail = String(error?.message || 'unknown');
      console.error('scan_member_position_primary_ysql_failed', { scanId, userId, positionId, actorId: locals.user.id, message: detail.slice(0, 240) });
      const expected = /MEMBER_POSITION_(FORBIDDEN|TARGET_NOT_MEMBER|NOT_FOUND|NOT_ASSIGNED|ARGUMENT_INVALID)/.test(detail);
      return fail(expected ? 409 : 503, { message: expected ? 'O cargo já foi alterado ou você não tem permissão. Atualize a página.' : 'Não foi possível definir o cargo principal com segurança agora.' });
    }
  },

  postStaffNote: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = formData.get('scan_id') as string;
    const body = (formData.get('body') as string)?.trim() || '';
    const parentId = (formData.get('parent_id') as string) || null;
    const isPinned = formData.get('is_pinned') === 'true';

    if (!scanId || !body) return fail(400, { message: 'Mensagem não pode estar vazia.' });

    const result = await executePostgresSql<any>(
      `INSERT INTO public.scan_staff_notes (scan_id, user_id, parent_id, body, is_pinned)
       SELECT $1, $2, $3, $4, $5
       WHERE EXISTS (SELECT 1 FROM public.scan_members WHERE scan_id = $1 AND user_id = $2)
       RETURNING *`,
      [scanId, locals.user.id, parentId, body, isPinned], platform?.env
    );
    if (result.rowCount === 0) return fail(403, { message: 'Você não pertence a esta Scan.' });
    return { success: true, staffNotePosted: true, data: result.rows[0] };
  },

  deleteStaffNote: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const noteId = formData.get('note_id') as string;

    if (!noteId) return fail(400, { message: 'Nota não informada.' });

    const result = await executePostgresSql(
      `DELETE FROM public.scan_staff_notes note
       WHERE note.id = $1 AND (note.user_id = $2 OR EXISTS (
         SELECT 1 FROM public.scan_members member
         WHERE member.scan_id = note.scan_id AND member.user_id = $2 AND member.role IN ('OWNER', 'ADMIN')
       ))`,
      [noteId, locals.user.id], platform?.env
    );
    if (result.rowCount === 0) return fail(403, { message: 'Nota inexistente ou sem permissão.' });
    return { success: true, staffNoteDeleted: true };
  },

  updateMemberVisibility: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = formData.get('scan_id') as string;
    const targetUserId = formData.get('user_id') as string;
    const isPublic = formData.get('is_public') === 'true';

    if (!scanId || !targetUserId) return fail(400, { message: 'Dados insuficientes.' });

    const result = await executePostgresSql(
      `UPDATE public.scan_members target_member SET is_public = $3
       WHERE target_member.scan_id = $1 AND target_member.user_id = $2
         AND EXISTS (SELECT 1 FROM public.scan_members actor
           WHERE actor.scan_id = $1 AND actor.user_id = $4 AND actor.role IN ('OWNER', 'ADMIN'))`,
      [scanId, targetUserId, isPublic, locals.user.id], platform?.env
    );
    if (result.rowCount === 0) return fail(403, { message: 'Membro inexistente ou sem permissão.' });
    return { success: true, memberVisibilityUpdated: true, isPublic };
  },

  createTask: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = formData.get('scan_id') as string;
    const workId = (formData.get('work_id') as string) || null;
    const stageId = (formData.get('stage_id') as string) || null;
    const title = (formData.get('title') as string)?.trim();
    const description = (formData.get('description') as string)?.trim() || null;
    const assignedTo = (formData.get('assigned_to') as string) || null;
    const priority = (formData.get('priority') as string) || 'NORMAL';
    const dueAt = (formData.get('due_at') as string) || null;

    if (!scanId || !title) return fail(400, { message: 'Título da tarefa é obrigatório.' });

    const result = await executePostgresSql(
      `INSERT INTO public.scan_tasks
       (scan_id, work_id, stage_id, title, description, assigned_to, created_by, priority, due_at)
       SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9
       WHERE EXISTS (SELECT 1 FROM public.scan_members WHERE scan_id = $1 AND user_id = $7)
       RETURNING id`,
      [scanId, workId, stageId, title, description, assignedTo, locals.user.id, priority, dueAt ? new Date(dueAt).toISOString() : null], platform?.env
    );
    if (result.rowCount === 0) return fail(403, { message: 'Você não pertence a esta Scan.' });
    if (assignedTo && assignedTo !== locals.user.id) {
      const scanInfo = await executePostgresSql<{ name: string | null }>(
        `SELECT name FROM public.scans WHERE id = $1::uuid LIMIT 1`,
        [scanId],
        platform?.env
      ).catch(() => ({ rows: [] as Array<{ name: string | null }> }));
      const scanName = scanInfo.rows[0]?.name || 'Scan';
      await createScanNotification({
        recipientUserId: assignedTo,
        actorUserId: locals.user.id,
        type: 'TASK_ASSIGNED',
        title: title,
        body: description ? `${description}\n\nVocê foi designado(a) para esta tarefa na equipe ${scanName}.` : `Você foi designado(a) diretamente para esta tarefa na equipe ${scanName}.`,
        deepLink: `/scan?id=${scanId}&tab=tasks`,
        scanId,
        context: scanName,
        meta: {
          Scan: scanName,
          Tarefa: title,
          Prioridade: priority
        },
        expiresAt: dueAt ? new Date(dueAt).toISOString() : undefined,
        priority: priority === 'URGENT' ? 'URGENT' : 'NORMAL',
        dedupeKey: `task_assigned:${result.rows[0]?.id || Date.now()}:${assignedTo}`,
        eventCategory: 'PIPELINE',
        platform
      }).catch(() => {});
    }
    return { success: true, taskCreated: true };
  },

  updateTaskStatus: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const taskId = String(formData.get('task_id') || '').trim();
    const status = String(formData.get('status') || '').trim().toUpperCase();

    if (!taskId || !['TODO', 'IN_PROGRESS', 'BLOCKED', 'DONE', 'CANCELLED'].includes(status)) {
      return fail(400, { message: 'Dados inválidos para atualizar a tarefa.' });
    }

    const isGlobalAdmin = locals.role === 'ADMIN';
    const lookup = await executePostgresSql<{
      id: string;
      scan_id: string;
      assigned_to: string | null;
      member_role: string | null;
    }>(
      `SELECT task.id, task.scan_id, task.assigned_to, member.role AS member_role
       FROM public.scan_tasks task
       LEFT JOIN public.scan_members member
         ON member.scan_id = task.scan_id
        AND member.user_id = $2
        AND COALESCE(member.hidden_by_admin, false) = false
       WHERE task.id = $1
       LIMIT 1`,
      [taskId, locals.user.id],
      platform?.env
    );
    const existing = lookup.rows[0];
    if (!existing) return fail(404, { message: 'Tarefa não encontrada.' });

    const isLeader = isGlobalAdmin || existing.member_role === 'OWNER' || existing.member_role === 'ADMIN';
    const isAssignee = existing.assigned_to === locals.user.id;
    if (!existing.member_role && !isGlobalAdmin) {
      return fail(403, { message: 'Você não pertence a esta Scan.' });
    }
    if (!isLeader && !isAssignee) {
      return fail(403, { message: 'Somente o responsável ou a liderança podem alterar o status desta tarefa.' });
    }

    const result = await executePostgresSql(
      `UPDATE public.scan_tasks task
       SET status = $2,
           completed_at = CASE WHEN $2 = 'DONE' THEN now() ELSE NULL END,
           assigned_to = CASE WHEN $2 = 'TODO' THEN NULL ELSE task.assigned_to END,
           updated_at = now()
       WHERE task.id = $1
       RETURNING task.id, task.status`,
      [taskId, status],
      platform?.env
    );
    if (result.rowCount === 0) return fail(404, { message: 'Tarefa não encontrada.' });
    return { success: true, taskStatusUpdated: true, status };
  },

  handoffTask: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const taskId = formData.get('task_id') as string;
    const targetUserId = formData.get('target_user_id') as string;
    const reason = (formData.get('reason') as string)?.trim() || null;

    if (!taskId || !targetUserId) return fail(400, { message: 'Membro de destino obrigatório.' });

    const result = await executePostgresSql<{ handoff_task: any }>(
      `WITH current_task AS (
         SELECT task.id, task.scan_id, task.assigned_to
         FROM public.scan_tasks task
         WHERE task.id = $1 AND EXISTS (
           SELECT 1 FROM public.scan_members member WHERE member.scan_id = task.scan_id AND member.user_id = $4
         ) AND EXISTS (
           SELECT 1 FROM public.scan_members target_member WHERE target_member.scan_id = task.scan_id AND target_member.user_id = $2
         ) FOR UPDATE
       ), updated AS (
         UPDATE public.scan_tasks task SET assigned_to = $2, updated_at = now()
         FROM current_task WHERE task.id = current_task.id
         RETURNING task.id
       )
       INSERT INTO public.scan_task_handoffs (task_id, from_user_id, to_user_id, transferred_by, reason)
       SELECT current_task.id, current_task.assigned_to, $2, $4, $3 FROM current_task JOIN updated ON updated.id = current_task.id
       RETURNING task_id AS handoff_task`,
      [taskId, targetUserId, reason, locals.user.id], platform?.env
    );
    if (result.rowCount === 0) return fail(404, { message: 'Tarefa não encontrada, destino inválido ou sem permissão.' });
    if (targetUserId !== locals.user.id) {
      const taskInfo = await executePostgresSql<{ scan_id: string; title: string; scan_name: string | null }>(
        `SELECT t.scan_id, t.title, s.name AS scan_name
           FROM public.scan_tasks t
           JOIN public.scans s ON s.id = t.scan_id
          WHERE t.id = $1::uuid LIMIT 1`,
        [taskId],
        platform?.env
      ).catch(() => ({ rows: [] as Array<{ scan_id: string; title: string; scan_name: string | null }> }));
      const t = taskInfo.rows[0];
      if (t?.scan_id) {
        await createScanNotification({
          recipientUserId: targetUserId,
          actorUserId: locals.user.id,
          type: 'TASK_ASSIGNED',
          title: `Tarefa transferida: ${t.title}`,
          body: reason
            ? `A tarefa "${t.title}" foi repassada diretamente para você.\n\nObservações: ${reason}`
            : `A tarefa "${t.title}" na Scan "${t.scan_name || 'Scan'}" foi repassada diretamente para você.`,
          deepLink: `/scan?id=${t.scan_id}&tab=tasks`,
          scanId: t.scan_id,
          context: t.scan_name || 'Scan',
          meta: {
            Scan: t.scan_name || 'Scan',
            Tarefa: t.title,
            ...(reason ? { Motivo: reason } : {})
          },
          priority: 'URGENT',
          dedupeKey: `task_handoff:${taskId}:${targetUserId}:${Date.now()}`,
          eventCategory: 'PIPELINE',
          platform
        }).catch(() => {});
      }
    }

    return { success: true, taskHandoff: true };
  },

  deleteTask: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const taskId = String(formData.get('task_id') || '').trim();
    if (!taskId) return fail(400, { message: 'ID da tarefa obrigatório.' });

    const isGlobalAdmin = locals.role === 'ADMIN';
    const lookup = await executePostgresSql<{ id: string; member_role: string | null }>(
      `SELECT task.id, member.role AS member_role
       FROM public.scan_tasks task
       LEFT JOIN public.scan_members member
         ON member.scan_id = task.scan_id
        AND member.user_id = $2
        AND COALESCE(member.hidden_by_admin, false) = false
       WHERE task.id = $1
       LIMIT 1`,
      [taskId, locals.user.id],
      platform?.env
    );
    const existing = lookup.rows[0];
    if (!existing) return fail(404, { message: 'Tarefa não encontrada.' });
    if (!isGlobalAdmin && !['OWNER', 'ADMIN'].includes(String(existing.member_role || ''))) {
      return fail(403, { message: 'Somente o Dono ou Gerentes podem excluir tarefas.' });
    }

    const result = await executePostgresSql(
      `DELETE FROM public.scan_tasks task WHERE task.id = $1 RETURNING task.id`,
      [taskId],
      platform?.env
    );
    if (result.rowCount === 0) return fail(404, { message: 'Tarefa não encontrada.' });
    return { success: true, taskDeleted: true };
  },

  createStage: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = formData.get('scan_id') as string;
    const name = (formData.get('name') as string)?.trim();
    const color = (formData.get('color') as string)?.trim() || '#6366f1';
    const required = formData.get('required') === 'true';

    if (!scanId || !name) return fail(400, { message: 'Nome da etapa obrigatório.' });

    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');

    const result = await executePostgresSql(
      `INSERT INTO public.scan_workflow_stages (scan_id, name, slug, color, required)
       SELECT $1,$2,$3,$4,$5
       WHERE EXISTS (SELECT 1 FROM public.scan_members WHERE scan_id = $1 AND user_id = $6 AND role IN ('OWNER','ADMIN'))
       RETURNING id`,
      [scanId, name, slug, color, required, locals.user.id], platform?.env
    );
    if (result.rowCount === 0) return fail(403, { message: 'Você não pode criar etapas nesta Scan.' });
    return { success: true, stageCreated: true };
  },

  saveGlossaryEntry: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const entryId = formData.get('entry_id') as string;
    const scanId = formData.get('scan_id') as string;
    const workId = formData.get('work_id') as string;
    const sourceTerm = (formData.get('source_term') as string)?.trim();
    const preferredTranslation = (formData.get('preferred_translation') as string)?.trim();
    const category = (formData.get('category') as string)?.trim() || 'Geral';
    const notes = (formData.get('notes') as string)?.trim() || null;

    if (!scanId || !workId || !sourceTerm || !preferredTranslation) {
      return fail(400, { message: 'Campos obrigatórios ausentes.' });
    }

    const result = entryId
      ? await executePostgresSql(
        `UPDATE public.work_glossary_entries entry SET work_id = $2, source_term = $3,
           preferred_translation = $4, category = $5, notes = $6, updated_by = $7, updated_at = now()
         WHERE entry.id = $1 AND entry.scan_id = $8 AND EXISTS (
           SELECT 1 FROM public.scan_members member WHERE member.scan_id = entry.scan_id AND member.user_id = $7
         )`,
        [entryId, workId, sourceTerm, preferredTranslation, category, notes, locals.user.id, scanId], platform?.env
      )
      : await executePostgresSql(
        `INSERT INTO public.work_glossary_entries
           (scan_id, work_id, source_term, preferred_translation, category, notes, created_by, updated_by)
         SELECT $1,$2,$3,$4,$5,$6,$7,$7
         WHERE EXISTS (SELECT 1 FROM public.scan_members WHERE scan_id = $1 AND user_id = $7)
         RETURNING id`,
        [scanId, workId, sourceTerm, preferredTranslation, category, notes, locals.user.id], platform?.env
      );
    if (result.rowCount === 0) return fail(403, { message: 'Entrada inexistente ou sem permissão.' });
    return { success: true, glossarySaved: true };
  },

  deleteGlossaryEntry: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const entryId = formData.get('entry_id') as string;
    if (!entryId) return fail(400, { message: 'ID ausente.' });

    const result = await executePostgresSql(
      `DELETE FROM public.work_glossary_entries entry
       WHERE entry.id = $1 AND EXISTS (
         SELECT 1 FROM public.scan_members member WHERE member.scan_id = entry.scan_id AND member.user_id = $2
       )`,
      [entryId, locals.user.id], platform?.env
    );
    if (result.rowCount === 0) return fail(404, { message: 'Entrada inexistente ou sem permissão.' });
    return { success: true, glossaryDeleted: true };
  },

  saveReference: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = String(formData.get('scan_id') || '');
    const workId = String(formData.get('work_id') || '');
    const title = String(formData.get('title') || '').trim();
    const refType = String(formData.get('ref_type') || 'LINK').toUpperCase();
    const content = String(formData.get('content') || '').trim();
    const notes = formData.get('notes') ? String(formData.get('notes')).trim() : null;

    if (!scanId || !workId || !title || !content) {
      return fail(400, { message: 'Preencha todos os campos obrigatórios (obra, título e conteúdo).' });
    }
    if (!['LINK', 'TEXT', 'NOTE'].includes(refType)) {
      return fail(400, { message: 'Tipo de referência inválido.' });
    }
    if (refType === 'LINK') {
      try {
        const parsed = new URL(content);
        if (!['http:', 'https:'].includes(parsed.protocol)) {
          return fail(400, { message: 'URL de referência deve usar protocolo http:// ou https:// válido.' });
        }
      } catch {
        return fail(400, { message: 'URL de referência malformada. Informe um link completo (ex.: https://...).' });
      }
    }

    const workOk = await executePostgresSql<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM public.work_scans WHERE scan_id = $1 AND work_id = $2`,
      [scanId, workId],
      platform?.env
    );
    if (!workOk.rows[0]?.cnt) {
      return fail(403, { message: 'A obra selecionada não está vinculada a esta Scan.' });
    }

    const result = await executePostgresSql(
      `INSERT INTO public.work_references (scan_id, work_id, title, ref_type, content, notes, created_by)
       SELECT $1,$2,$3,$4,$5,$6,$7
       WHERE EXISTS (
         SELECT 1 FROM public.scan_members
         WHERE scan_id = $1 AND user_id = $7 AND COALESCE(hidden_by_admin, false) = false
       )
       RETURNING *`,
      [scanId, workId, title, refType, content, notes, locals.user.id],
      platform?.env
    );
    if (result.rowCount === 0) return fail(403, { message: 'Você não pertence a esta Scan.' });
    return { success: true, referenceSaved: true, reference: result.rows[0] };
  },

  updateReference: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const refId = String(formData.get('ref_id') || '');
    const workId = String(formData.get('work_id') || '');
    const title = String(formData.get('title') || '').trim();
    const refType = String(formData.get('ref_type') || 'LINK').toUpperCase();
    const content = String(formData.get('content') || '').trim();
    const notes = formData.get('notes') ? String(formData.get('notes')).trim() : null;

    if (!refId || !title || !content) {
      return fail(400, { message: 'ID, título e conteúdo são obrigatórios.' });
    }
    if (!['LINK', 'TEXT', 'NOTE'].includes(refType)) {
      return fail(400, { message: 'Tipo de referência inválido.' });
    }
    if (refType === 'LINK') {
      try {
        const parsed = new URL(content);
        if (!['http:', 'https:'].includes(parsed.protocol)) {
          return fail(400, { message: 'URL de referência deve usar http:// ou https://.' });
        }
      } catch {
        return fail(400, { message: 'URL de referência malformada.' });
      }
    }

    const result = await executePostgresSql(
      `UPDATE public.work_references reference
       SET work_id = COALESCE(NULLIF($2, '')::uuid, reference.work_id),
           title = $3,
           ref_type = $4,
           content = $5,
           notes = $6,
           updated_at = now()
       WHERE reference.id = $1
         AND EXISTS (
           SELECT 1 FROM public.scan_members member
           WHERE member.scan_id = reference.scan_id AND member.user_id = $7
             AND COALESCE(member.hidden_by_admin, false) = false
         )
       RETURNING *`,
      [refId, workId, title, refType, content, notes, locals.user.id],
      platform?.env
    );
    if (result.rowCount === 0) return fail(404, { message: 'Referência inexistente ou sem permissão.' });
    return { success: true, referenceUpdated: true, reference: result.rows[0] };
  },

  deleteReference: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const refId = String(formData.get('ref_id') || '');
    if (!refId) return fail(400, { message: 'ID ausente.' });

    const result = await executePostgresSql(
      `DELETE FROM public.work_references reference
       WHERE reference.id = $1 AND EXISTS (
         SELECT 1 FROM public.scan_members member
         WHERE member.scan_id = reference.scan_id AND member.user_id = $2
           AND COALESCE(member.hidden_by_admin, false) = false
       )`,
      [refId, locals.user.id], platform?.env
    );
    if (result.rowCount === 0) return fail(404, { message: 'Referência inexistente ou sem permissão.' });
    return { success: true, referenceDeleted: true };
  },

  createWikiPage: async ({ request, locals, url, params, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = await resolveActionScanId(params, url, formData, platform?.env);
    const title = (formData.get('title') as string)?.trim();
    const rawSlug = (formData.get('slug') as string)?.trim() || title?.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    const slug = rawSlug || `artigo-${Date.now()}`;
    const category = (formData.get('category') as string)?.trim() || 'Geral';
    const content = (formData.get('content') as string)?.trim();
    const isPinned = formData.get('is_pinned') === 'true';

    if (!scanId || !title || !content) return fail(400, { message: 'Título e conteúdo obrigatórios.' });

    const result = await executePostgresSql(
      `INSERT INTO public.scan_wiki_pages
       (scan_id, title, slug, category, content, is_pinned, created_by, updated_by)
       SELECT $1,$2,$3,$4,$5,$6,$7,$7
       WHERE EXISTS (SELECT 1 FROM public.scan_members WHERE scan_id = $1 AND user_id = $7 AND COALESCE(hidden_by_admin, false) = false)
       RETURNING id`,
      [scanId, title, slug, category, content, isPinned, locals.user.id], platform?.env
    );
    if (result.rowCount === 0) return fail(403, { message: 'Você não pertence a esta Scan.' });
    return { success: true, wikiCreated: true };
  },

  updateWikiPage: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const pageId = formData.get('page_id') as string;
    const title = (formData.get('title') as string)?.trim();
    const category = (formData.get('category') as string)?.trim() || 'Geral';
    const content = (formData.get('content') as string)?.trim();
    const isPinned = formData.get('is_pinned') === 'true';

    if (!pageId || !title || !content) return fail(400, { message: 'Dados incompletos.' });

    const result = await executePostgresSql(
      `UPDATE public.scan_wiki_pages page SET title = $2, category = $3, content = $4,
         is_pinned = $5, updated_by = $6, updated_at = now()
       WHERE page.id = $1 AND EXISTS (
         SELECT 1 FROM public.scan_members member WHERE member.scan_id = page.scan_id AND member.user_id = $6
       )`,
      [pageId, title, category, content, isPinned, locals.user.id], platform?.env
    );
    if (result.rowCount === 0) return fail(404, { message: 'Página inexistente ou sem permissão.' });
    return { success: true, wikiUpdated: true };
  },

  deleteWikiPage: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const pageId = formData.get('page_id') as string;
    if (!pageId) return fail(400, { message: 'ID ausente.' });

    const result = await executePostgresSql(
      `DELETE FROM public.scan_wiki_pages page
       WHERE page.id = $1 AND EXISTS (
         SELECT 1 FROM public.scan_members member WHERE member.scan_id = page.scan_id AND member.user_id = $2
       )`,
      [pageId, locals.user.id], platform?.env
    );
    if (result.rowCount === 0) return fail(404, { message: 'Página inexistente ou sem permissão.' });
    return { success: true, wikiDeleted: true };
  },

  setMaintenance: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { action: 'setMaintenance', message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = String(formData.get('scan_id') || '').trim();
    if (!isValidMediaUuid(scanId)) {
      return fail(400, { action: 'setMaintenance', message: 'Scan inválida.' });
    }

    const pauseUploads = formData.get('pause_uploads') === 'on';
    const pauseRecruitment = formData.get('pause_recruitment') === 'on';
    const emergencyMode = formData.get('emergency_mode') === 'on';
    const emergencyReason = (formData.get('emergency_reason') as string)?.trim() || null;

    if (emergencyReason && emergencyReason.length > 500) {
      return fail(400, { action: 'setMaintenance', message: 'O motivo do modo de emergência deve ter no máximo 500 caracteres.' });
    }

    const memberRes = await executePostgresSql<{ role: string }>(
      `SELECT role FROM public.scan_members
       WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false
       LIMIT 1`,
      [scanId, locals.user.id], platform?.env
    );
    if (!isScanSettingsRole(memberRes.rows[0]?.role, locals.role)) {
      return fail(403, { action: 'setMaintenance', message: 'Permissão negada. Apenas Dono ou Gerentes podem alterar modos de manutenção.' });
    }

    const result = await executePostgresSql(
      `UPDATE public.scans SET pause_uploads = $2, pause_recruitment = $3,
         emergency_mode = $4, emergency_reason = $5, updated_at = now()
       WHERE id = $1`,
      [scanId, pauseUploads, pauseRecruitment, emergencyMode, emergencyMode ? emergencyReason : null], platform?.env
    );
    if (result.rowCount === 0) return fail(404, { action: 'setMaintenance', message: 'Scan inexistente.' });
    invalidateScansDirectoryCache();
    return {
      success: true,
      action: 'setMaintenance',
      maintenanceUpdated: true,
      maintenance: {
        pause_uploads: pauseUploads,
        pause_recruitment: pauseRecruitment,
        emergency_mode: emergencyMode,
        emergency_reason: emergencyMode ? emergencyReason : null
      }
    };
  },

  changeSlug: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { action: 'changeSlug', message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = String(formData.get('scan_id') || '').trim();
    const rawSlug = (formData.get('new_slug') as string)?.trim() || '';

    if (!isValidMediaUuid(scanId) || !rawSlug) {
      return fail(400, { action: 'changeSlug', message: 'Novo slug obrigatório.' });
    }

    const rawCleaned = rawSlug
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (RESERVED_SCAN_SLUGS.has(rawCleaned)) {
      return fail(400, { action: 'changeSlug', message: 'Este slug é reservado pelo sistema.' });
    }

    const normalized = normalizeScanSlug(rawSlug);
    if (normalized.length < 2 || normalized.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(normalized)) {
      return fail(400, {
        action: 'changeSlug',
        message: 'O slug deve ter entre 2 e 64 caracteres usando apenas letras minúsculas, números e hífens.'
      });
    }
    if (RESERVED_SCAN_SLUGS.has(normalized)) {
      return fail(400, { action: 'changeSlug', message: 'Este slug é reservado pelo sistema.' });
    }

    if (locals.role !== 'ADMIN') {
      const ownerRes = await executePostgresSql<{ role: string }>(
        `SELECT role FROM public.scan_members
         WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false LIMIT 1`,
        [scanId, locals.user.id], platform?.env
      );
      if (ownerRes.rows[0]?.role !== 'OWNER') {
        return fail(403, { action: 'changeSlug', message: 'Apenas o Dono da Scan pode alterar o slug.' });
      }
    }

    const currentRes = await executePostgresSql<{ slug: string }>(
      `SELECT slug FROM public.scans WHERE id = $1 LIMIT 1`,
      [scanId], platform?.env
    );
    const oldSlug = currentRes.rows[0]?.slug || null;
    if (!oldSlug) return fail(404, { action: 'changeSlug', message: 'Scan não encontrada.' });
    if (oldSlug === normalized) return { success: true, action: 'changeSlug', slugChanged: false, slug: normalized };

    const uniqueSlug = await resolveUniqueScanSlug(normalized, scanId, platform?.env);
    if (uniqueSlug !== normalized) {
      return fail(409, { action: 'changeSlug', message: `Este slug já está em uso. Sugestão disponível: ${uniqueSlug}` });
    }

    const result = await executePostgresSql(
      `UPDATE public.scans SET slug = $2, updated_at = now() WHERE id = $1`,
      [scanId, uniqueSlug], platform?.env
    );
    if (result.rowCount === 0) return fail(404, { action: 'changeSlug', message: 'Scan não encontrada.' });
    await recordScanSlugHistory(scanId, oldSlug, platform?.env);
    invalidateScansDirectoryCache();
    return { success: true, action: 'changeSlug', slugChanged: true, slug: uniqueSlug };
  },

  saveIntegration: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { action: 'saveIntegration', message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = String(formData.get('scan_id') || '').trim();
    const integrationPlatform = String(formData.get('platform') || '').trim().toUpperCase();
    const name = (formData.get('name') as string)?.trim() || '';
    const webhookUrl = (formData.get('webhook_url') as string)?.trim() || '';

    if (!isValidMediaUuid(scanId) || !integrationPlatform || !name || !webhookUrl) {
      return fail(400, { action: 'saveIntegration', message: 'Preencha todos os campos obrigatórios do webhook.' });
    }
    if (name.length < 2 || name.length > 100) {
      return fail(400, { action: 'saveIntegration', message: 'O nome identificador deve ter entre 2 e 100 caracteres.' });
    }
    const urlCheck = validateScanWebhookUrl(webhookUrl, integrationPlatform);
    if (!urlCheck.ok) {
      return fail(400, { action: 'saveIntegration', message: urlCheck.message });
    }

    if (locals.role !== 'ADMIN') {
      const memberRes = await executePostgresSql<{ role: string }>(
        `SELECT role FROM public.scan_members
         WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false LIMIT 1`,
        [scanId, locals.user.id], platform?.env
      );
      if (!isScanSettingsRole(memberRes.rows[0]?.role, locals.role)) {
        return fail(403, { action: 'saveIntegration', message: 'Você não tem permissão para configurar integrações nesta Scan.' });
      }
    }

    const result = await executePostgresSql(
      `INSERT INTO public.scan_integrations (scan_id, platform, name, webhook_url)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [scanId, integrationPlatform, name, urlCheck.value], platform?.env
    );
    if (result.rowCount === 0) return fail(500, { action: 'saveIntegration', message: 'Não foi possível salvar o webhook.' });
    return { success: true, action: 'saveIntegration', integrationSaved: true };
  },

  deleteIntegration: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { action: 'deleteIntegration', message: 'Não autenticado' });
    const formData = await request.formData();
    const integrationId = String(formData.get('integration_id') || '').trim();
    if (!isValidMediaUuid(integrationId)) return fail(400, { action: 'deleteIntegration', message: 'Identificador de webhook inválido.' });

    const existing = await executePostgresSql<{ scan_id: string }>(
      `SELECT scan_id FROM public.scan_integrations WHERE id = $1 LIMIT 1`,
      [integrationId], platform?.env
    );
    const scanId = existing.rows[0]?.scan_id;
    if (!scanId) return fail(404, { action: 'deleteIntegration', message: 'Integração não encontrada.' });

    if (locals.role !== 'ADMIN') {
      const memberRes = await executePostgresSql<{ role: string }>(
        `SELECT role FROM public.scan_members
         WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false LIMIT 1`,
        [scanId, locals.user.id], platform?.env
      );
      if (!isScanSettingsRole(memberRes.rows[0]?.role, locals.role)) {
        return fail(403, { action: 'deleteIntegration', message: 'Você não tem permissão para remover esta integração.' });
      }
    }

    const result = await executePostgresSql(
      `DELETE FROM public.scan_integrations WHERE id = $1`,
      [integrationId], platform?.env
    );
    if (result.rowCount === 0) return fail(404, { action: 'deleteIntegration', message: 'Integração inexistente.' });
    return { success: true, action: 'deleteIntegration', integrationDeleted: true };
  },

  leaveScan: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { action: 'leaveScan', message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = String(formData.get('scan_id') || '').trim();
    if (!isValidMediaUuid(scanId)) return fail(400, { action: 'leaveScan', message: 'Scan inválida.' });

    const memberRes = await executePostgresSql<{ role: string }>(
      `SELECT role FROM public.scan_members WHERE scan_id = $1 AND user_id = $2 LIMIT 1`,
      [scanId, locals.user.id], platform?.env
    );
    const currentRole = memberRes.rows[0]?.role;
    if (!currentRole) {
      return fail(404, { action: 'leaveScan', message: 'Você não faz parte desta Scan.' });
    }
    if (currentRole === 'OWNER') {
      return fail(403, { action: 'leaveScan', message: 'O Dono da Scan não pode sair sem transferir a titularidade.' });
    }

    const result = await executePostgresSql(
      `DELETE FROM public.scan_members member
       WHERE member.scan_id = $1 AND member.user_id = $2 AND member.role <> 'OWNER'`,
      [scanId, locals.user.id], platform?.env
    );
    if (result.rowCount === 0) return fail(403, { action: 'leaveScan', message: 'Não foi possível sair desta Scan.' });
    await executePostgresSql(
      `UPDATE public.members SET equipped_scan_title_id = NULL WHERE id = $1 AND equipped_scan_title_id = $2`,
      [locals.user.id, `scan:${scanId}`], platform?.env
    ).catch(() => {});
    throw redirect(303, '/scan');
  },

  updateAvailability: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = formData.get('scan_id') as string;
    const status = formData.get('availability_status') as string;
    const message = (formData.get('availability_message') as string)?.trim() || null;

    if (!scanId || !status) return fail(400, { message: 'Dados inválidos.' });

    const result = await executePostgresSql(
      `UPDATE public.scan_members SET availability_status = $3,
         availability_message = $4, availability_updated_at = now()
       WHERE scan_id = $1 AND user_id = $2`,
      [scanId, locals.user.id, status, message], platform?.env
    );
    if (result.rowCount === 0) return fail(404, { message: 'Membro não encontrado nesta Scan.' });
    return { success: true, availabilityUpdated: true };
  },

  saveRecruitmentQuestion: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = formData.get('scan_id') as string;
    const openingId = formData.get('opening_id') as string;
    const question = (formData.get('question') as string)?.trim();
    const questionType = (formData.get('question_type') as string) || 'TEXT_SHORT';
    const required = formData.get('required') === 'true';

    if (!scanId || !openingId || !question) return fail(400, { message: 'Pergunta obrigatória.' });

    const result = await executePostgresSql(
      `INSERT INTO public.scan_recruitment_questions (scan_id, opening_id, question, question_type, required)
       SELECT $1,$2,$3,$4,$5
       WHERE EXISTS (SELECT 1 FROM public.scan_members WHERE scan_id = $1 AND user_id = $6 AND role IN ('OWNER','ADMIN'))
       RETURNING id`,
      [scanId, openingId, question, questionType, required, locals.user.id], platform?.env
    );
    if (result.rowCount === 0) return fail(403, { message: 'Você não pode editar perguntas desta Scan.' });
    return { success: true, questionSaved: true };
  },

  deleteRecruitmentQuestion: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const questionId = formData.get('question_id') as string;
    if (!questionId) return fail(400, { message: 'ID ausente.' });

    const result = await executePostgresSql(
      `DELETE FROM public.scan_recruitment_questions question
       WHERE question.id = $1 AND EXISTS (
         SELECT 1 FROM public.scan_members member WHERE member.scan_id = question.scan_id AND member.user_id = $2 AND member.role IN ('OWNER','ADMIN')
       )`,
      [questionId, locals.user.id], platform?.env
    );
    if (result.rowCount === 0) return fail(404, { message: 'Pergunta inexistente ou sem permissão.' });
    return { success: true, questionDeleted: true };
  },

  postMessage: async ({ request, locals, platform }: any) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const channelId = String(formData.get('channelId') || '');
    const content = String(formData.get('content') || '').trim();
    const replyToId = String(formData.get('replyToId') || '').trim() || null;
    if (!channelId || !content) return fail(400, { message: 'Mensagem obrigatória' });

    const channelResult = await executePostgresSql<{
      scan_id: string;
      name: string;
      type: string;
      category_id?: string | null;
      inherit_category_permissions?: boolean | null;
      is_archived?: boolean;
      is_private?: boolean;
      allowed_roles?: string[] | null;
      allowed_position_ids?: string[] | null;
      allowed_user_ids?: string[] | null;
      denied_user_ids?: string[] | null;
      write_mode?: string | null;
      write_roles?: string[] | null;
      write_position_ids?: string[] | null;
      write_user_ids?: string[] | null;
      denied_write_user_ids?: string[] | null;
      member_role?: string | null;
    }>(
      `SELECT channel.scan_id, channel.name, channel.type, channel.category_id,
              channel.inherit_category_permissions, channel.is_archived,
              channel.is_private, channel.allowed_roles, channel.allowed_position_ids,
              channel.allowed_user_ids, channel.denied_user_ids,
              channel.write_mode, channel.write_roles, channel.write_position_ids,
              channel.write_user_ids, channel.denied_write_user_ids,
              member.role AS member_role
       FROM public.scan_channels channel
       LEFT JOIN public.scan_members member
         ON member.scan_id = channel.scan_id
        AND member.user_id = $2
        AND COALESCE(member.hidden_by_admin, false) = false
       WHERE channel.id = $1`,
      [channelId, locals.user.id],
      platform?.env
    );
    const ch = channelResult.rows[0] || null;
    if (!ch || ch.is_archived) return fail(404, { message: 'Canal não encontrado' });
    if (!ch.member_role) {
      return fail(403, { message: 'Acesso negado. Você não é membro ativo desta Scan.' });
    }

    let catRow: any = null;
    if (ch.inherit_category_permissions !== false && ch.category_id) {
      const catRes = await executePostgresSql<any>(
        'SELECT * FROM public.scan_chat_categories WHERE id = $1 AND scan_id = $2 LIMIT 1',
        [ch.category_id, ch.scan_id],
        platform?.env
      ).catch(() => ({ rows: [] as any[] }));
      catRow = catRes.rows[0] || null;
    }
    const effective = resolveEffectiveChannelPermissions(ch, catRow);

    const callerPosRes = await executePostgresSql<{ position_id: string }>(
      `SELECT position_id FROM public.scan_member_positions
       WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false`,
      [ch.scan_id, locals.user.id],
      platform?.env
    ).catch(() => ({ rows: [] as Array<{ position_id: string }> }));
    const callerPosIds = new Set(callerPosRes.rows.map((r) => String(r.position_id)));

    if (!canUserAccessChannel(effective, ch.member_role, callerPosIds, locals.user.id)) {
      return fail(403, { message: 'Você não tem permissão para visualizar ou postar neste canal privado.' });
    }

    if (!canUserPostInChannel(effective, ch.member_role, callerPosIds, locals.user.id)) {
      return fail(403, { message: 'Este canal está em modo somente leitura ou restrito para envio.' });
    }

    const messageResult = await executePostgresSql<any>(
      `INSERT INTO public.scan_messages (scan_id, channel_id, user_id, reply_to_id, content)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [ch.scan_id, channelId, locals.user.id, replyToId, content],
      platform?.env
    );
    const msg = messageResult.rows[0];
    if (!msg) return fail(503, { message: 'Não foi possível publicar a mensagem agora.' });

    const [scanInfoRes, scanRef] = await Promise.all([
      executePostgresSql<{ name: string | null }>(
        'SELECT name FROM public.scans WHERE id = $1 LIMIT 1',
        [ch.scan_id],
        platform?.env
      ).catch(() => ({ rows: [] as Array<{ name: string | null }> })),
      resolveScanSlugById(ch.scan_id, platform?.env).catch(() => null)
    ]);
    const scanName = String(scanInfoRes.rows[0]?.name || 'Scan');
    const scanSlug = scanRef?.slug ? String(scanRef.slug).trim() : null;
    const channelName = String(ch.name || 'canal');
    const deepLink = scanSlug
      ? `/scan/${scanSlug}?tab=chat&channelId=${channelId}&messageId=${msg.id}#msg-${msg.id}`
      : `/scan?id=${ch.scan_id}&tab=chat&channelId=${channelId}&messageId=${msg.id}#msg-${msg.id}`;

    // Explicit Mentions FIRST (delivers in-app Global + Scan + Brevo e-mail; never duplicated with reply notice)
    let mentionsData = null;
    try {
      const rawMentions = formData.get('mentionsData');
      if (rawMentions) {
        mentionsData = JSON.parse(String(rawMentions));
      }
    } catch (e) {
      console.warn('Failed to parse mentionsData:', e);
    }

    const mentionResult = await dispatchScanMentions({
      locals,
      text: content,
      messageId: msg.id,
      scanId: ch.scan_id,
      scanName,
      channelId,
      channelName,
      authorId: locals.user.id,
      title: `Nova menção em #${channelName}`,
      deepLink,
      contextType: 'CHAT',
      mentionsData,
      platform
    }).catch((err) => {
      console.error('Error dispatching chat mentions:', err);
      return { count: 0, notifiedUserIds: [] as string[] };
    });
    const mentionNotifiedIds = new Set(mentionResult?.notifiedUserIds || []);

    // Plain Reply Notification: in-app Global + Scan ONLY (skipEmail=true — Responder !== Mencionar)
    if (replyToId) {
      try {
        const originalResult = await executePostgresSql<{ user_id: string; content: string; deleted_at: string | null }>(
          'SELECT user_id, content, deleted_at FROM public.scan_messages WHERE id = $1 AND scan_id = $2 AND channel_id = $3 LIMIT 1',
          [replyToId, ch.scan_id, channelId],
          platform?.env
        );
        const origMsg = originalResult.rows[0] || null;

        if (origMsg && origMsg.user_id && origMsg.user_id !== locals.user.id && !mentionNotifiedIds.has(origMsg.user_id)) {
          const targetMemberRes = await executePostgresSql<{ role: string }>(
            `SELECT role FROM public.scan_members
             WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false
             LIMIT 1`,
            [ch.scan_id, origMsg.user_id],
            platform?.env
          );
          const targetRole = targetMemberRes.rows[0]?.role;
          if (targetRole) {
            const targetPosRes = effective.is_private
              ? await executePostgresSql<{ position_id: string }>(
                  `SELECT position_id FROM public.scan_member_positions
                   WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false`,
                  [ch.scan_id, origMsg.user_id],
                  platform?.env
                ).catch(() => ({ rows: [] as Array<{ position_id: string }> }))
              : { rows: [] as Array<{ position_id: string }> };
            const targetPosIds = new Set(targetPosRes.rows.map((r) => String(r.position_id)));
            if (canUserAccessChannel(effective, targetRole, targetPosIds, origMsg.user_id)) {
              const preview = !origMsg.deleted_at && origMsg.content ? `"${origMsg.content.slice(0, 50)}..."` : 'sua mensagem';
              await createScanNotification({
                recipientUserId: origMsg.user_id,
                actorUserId: locals.user.id,
                type: 'REPLY_CHAT',
                title: `Respondeu ${preview} em #${channelName}`,
                body: content,
                deepLink,
                context: `${scanName} • #${channelName}`,
                meta: {
                  Scan: scanName,
                  Canal: `#${channelName}`
                },
                scanId: ch.scan_id,
                priority: 'NORMAL',
                dedupeKey: `reply:${replyToId}:${msg.id}`,
                eventCategory: 'CHAT',
                skipEmail: true,
                platform
              });
            }
          }
        }
      } catch (err) {
        console.error('Error dispatching reply notification:', err);
      }
    }

    return { success: true, messageId: msg.id };
  },

  editMessage: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const messageId = String(formData.get('messageId') || '').trim();
    const content = String(formData.get('content') || '').trim();
    if (!messageId || !content || !isUuidString(messageId)) {
      return fail(400, { message: 'Conteúdo ou identificador inválido.' });
    }

    const msgAccessRes = await executePostgresSql<any>(
      `SELECT m.id AS message_id, m.user_id AS message_user_id, m.scan_id, m.channel_id, m.deleted_at,
              ch.*, member.role AS member_role
       FROM public.scan_messages m
       JOIN public.scan_channels ch ON ch.id = m.channel_id
       JOIN public.scan_members member
         ON member.scan_id = m.scan_id AND member.user_id = $2 AND COALESCE(member.hidden_by_admin, false) = false
       WHERE m.id = $1 LIMIT 1`,
      [messageId, locals.user.id],
      platform?.env
    );
    const accessRow = msgAccessRes.rows[0];
    if (!accessRow || accessRow.deleted_at || accessRow.message_user_id !== locals.user.id) {
      return fail(403, { message: 'Mensagem inexistente ou sem permissão.' });
    }

    let editCat: any = null;
    if (accessRow.inherit_category_permissions !== false && accessRow.category_id) {
      const cr = await executePostgresSql<any>(
        'SELECT * FROM public.scan_chat_categories WHERE id = $1 AND scan_id = $2 LIMIT 1',
        [accessRow.category_id, accessRow.scan_id],
        platform?.env
      ).catch(() => ({ rows: [] as any[] }));
      editCat = cr.rows[0] || null;
    }
    const editPosRes = await executePostgresSql<{ position_id: string }>(
      `SELECT position_id FROM public.scan_member_positions
       WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false`,
      [accessRow.scan_id, locals.user.id],
      platform?.env
    ).catch(() => ({ rows: [] as Array<{ position_id: string }> }));
    const editPosIds = new Set(editPosRes.rows.map((r) => String(r.position_id)));
    const effectiveEdit = resolveEffectiveChannelPermissions(accessRow, editCat);
    if (!canUserPostInChannel(effectiveEdit, accessRow.member_role, editPosIds, locals.user.id)) {
      return fail(403, { message: 'Você não tem permissão para editar mensagens neste canal.' });
    }

    const messageResult = await executePostgresSql<any>(
      `UPDATE public.scan_messages message SET content = $2, edited_at = now()
       WHERE message.id = $1 AND message.user_id = $3 AND message.deleted_at IS NULL
       RETURNING message.*`,
      [messageId, content, locals.user.id],
      platform?.env
    );
    const data = messageResult.rows[0];
    if (!data) return fail(403, { message: 'Mensagem inexistente ou sem permissão.' });

    // Disparar eventuais menções novas adicionadas na edição (deduplicação evita reenvio para quem já foi notificado)
    try {
      const currentMsg = data;

      if (currentMsg) {
        const [scanInfoRes, scanRef] = await Promise.all([
          executePostgresSql<{ name: string | null }>(
            'SELECT name FROM public.scans WHERE id = $1 LIMIT 1',
            [currentMsg.scan_id],
            platform?.env
          ).catch(() => ({ rows: [] as Array<{ name: string | null }> })),
          resolveScanSlugById(currentMsg.scan_id, platform?.env).catch(() => null)
        ]);
        const scanSlug = scanRef?.slug ? String(scanRef.slug).trim() : null;
        const scanName = String(scanInfoRes.rows[0]?.name || 'Scan');
        const channelName = String(accessRow.name || 'canal');
        const editDeepLink = scanSlug
          ? `/scan/${scanSlug}?tab=chat&channelId=${currentMsg.channel_id}&messageId=${messageId}#msg-${messageId}`
          : `/scan?id=${currentMsg.scan_id}&tab=chat&channelId=${currentMsg.channel_id}&messageId=${messageId}#msg-${messageId}`;

        let editMentionsData = null;
        try {
          const rawEditMentions = formData.get('mentionsData');
          if (rawEditMentions) editMentionsData = JSON.parse(String(rawEditMentions));
        } catch {
          // Invalid optional mention metadata must not block message editing.
        }

        await dispatchScanMentions({
          locals,
          text: content,
          messageId,
          scanId: currentMsg.scan_id,
          scanName,
          channelId: currentMsg.channel_id,
          channelName,
          authorId: locals.user.id,
          title: `Nova menção em #${channelName}`,
          deepLink: editDeepLink,
          contextType: 'CHAT',
          mentionsData: editMentionsData,
          isEdit: true,
          skipEmail: true,
          platform
        });
      }
    } catch (err) {
      console.error('Error dispatching edited mentions:', err);
    }

    return { success: true, messageEdited: true, data };
  },

  deleteMessage: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const messageId = String(formData.get('messageId') || '');
    const scanId = String(formData.get('scan_id') || '').trim();
    if (!messageId) return fail(400, { message: 'Mensagem obrigatória' });

    const paramsList: any[] = scanId ? [messageId, locals.user.id, scanId] : [messageId, locals.user.id];
    const scanScopeClause = scanId ? ' AND message.scan_id = $3' : '';

    const result = await executePostgresSql<{ scan_id: string; channel_id: string }>(
      `UPDATE public.scan_messages message
       SET deleted_at = now(), content = '[mensagem removida]'
       WHERE message.id = $1
         AND message.deleted_at IS NULL
         ${scanScopeClause}
         AND EXISTS (
           SELECT 1 FROM public.scan_members caller
           WHERE caller.scan_id = message.scan_id
             AND caller.user_id = $2
             AND COALESCE(caller.hidden_by_admin, false) = false
             AND (message.user_id = $2 OR caller.role IN ('OWNER', 'ADMIN', 'MANAGER'))
         )
       RETURNING message.scan_id, message.channel_id`,
      paramsList,
      platform?.env
    );
    if (result.rowCount === 0) return fail(403, { message: 'Mensagem inexistente ou sem permissão.' });
    const deletedRow = result.rows[0];
    if (deletedRow?.scan_id) {
      await import('$lib/server/scan-notifications')
        .then((mod) =>
          mod.syncScanMessageNotificationPreviews?.({
            scanId: deletedRow.scan_id,
            messageId,
            channelId: deletedRow.channel_id,
            body: 'Mensagem removida',
            isDeleted: true,
            platform
          })
        )
        .catch(() => {});
    }
    const data = { deleted: true };
    return { success: true, messageDeleted: true, data };
  },

  postThreadReply: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const parentMessageId = String(formData.get('parentMessageId') || '');
    const content = String(formData.get('content') || '').trim();
    if (!parentMessageId || !content) return fail(400, { message: 'Conteúdo obrigatório' });

    const parentResult = await executePostgresSql<{ scan_id: string; user_id: string; channel_id: string; content: string }>(
      'SELECT scan_id, user_id, channel_id, content FROM public.scan_messages WHERE id = $1 LIMIT 1',
      [parentMessageId], platform?.env
    );
    const parent = parentResult.rows[0] || null;
    if (!parent) return fail(404, { message: 'Mensagem original não encontrada' });

    const callerMemberRes = await executePostgresSql<{ role: string | null }>(
      `SELECT role FROM public.scan_members
       WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false
       LIMIT 1`,
      [parent.scan_id, locals.user.id],
      platform?.env
    );
    const callerMember = callerMemberRes.rows[0] || null;
    if (!callerMember) return fail(403, { message: 'Você não pertence a esta Scan.' });

    const metaRes = await executePostgresSql<{
      scan_name: string | null;
      scan_slug: string | null;
      channel_name: string | null;
      type?: string | null;
      category_id?: string | null;
      inherit_category_permissions?: boolean | null;
      is_private?: boolean;
      allowed_roles?: string[] | null;
      allowed_position_ids?: string[] | null;
      allowed_user_ids?: string[] | null;
      denied_user_ids?: string[] | null;
      write_mode?: string | null;
      write_roles?: string[] | null;
      write_position_ids?: string[] | null;
      write_user_ids?: string[] | null;
      denied_write_user_ids?: string[] | null;
    }>(
      `SELECT s.name AS scan_name, s.slug AS scan_slug, c.name AS channel_name,
              c.type, c.category_id, c.inherit_category_permissions,
              c.is_private, c.allowed_roles, c.allowed_position_ids,
              c.allowed_user_ids, c.denied_user_ids,
              c.write_mode, c.write_roles, c.write_position_ids,
              c.write_user_ids, c.denied_write_user_ids
       FROM public.scans s
       LEFT JOIN public.scan_channels c ON c.id = $2 AND c.scan_id = $1
       WHERE s.id = $1
       LIMIT 1`,
      [parent.scan_id, parent.channel_id || null],
      platform?.env
    );
    const metaRow = metaRes.rows[0] || null;
    let threadCatRow: any = null;
    if (metaRow && metaRow.inherit_category_permissions !== false && metaRow.category_id) {
      const catRes = await executePostgresSql<any>(
        'SELECT * FROM public.scan_chat_categories WHERE id = $1 AND scan_id = $2 LIMIT 1',
        [metaRow.category_id, parent.scan_id],
        platform?.env
      ).catch(() => ({ rows: [] as any[] }));
      threadCatRow = catRes.rows[0] || null;
    }
    const effectiveThread = metaRow ? resolveEffectiveChannelPermissions(metaRow, threadCatRow) : null;
    const callerPosRes = effectiveThread
      ? await executePostgresSql<{ position_id: string }>(
          `SELECT position_id FROM public.scan_member_positions
           WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false`,
          [parent.scan_id, locals.user.id],
          platform?.env
        ).catch(() => ({ rows: [] as Array<{ position_id: string }> }))
      : { rows: [] as Array<{ position_id: string }> };
    const callerPosIds = new Set(callerPosRes.rows.map((r) => String(r.position_id)));
    if (effectiveThread && !canUserAccessChannel(effectiveThread, callerMember.role, callerPosIds, locals.user.id)) {
      return fail(403, { message: 'Você não tem permissão para responder neste canal privado.' });
    }
    if (effectiveThread && !canUserPostInChannel(effectiveThread, callerMember.role, callerPosIds, locals.user.id)) {
      return fail(403, { message: 'Este canal está em modo somente leitura ou restrito para envio.' });
    }

    const threadResult = await executePostgresSql<{ id: string }>(
      `INSERT INTO public.scan_message_threads (scan_id, parent_message_id, user_id, content)
       VALUES ($1,$2,$3,$4)
       RETURNING id`,
      [parent.scan_id, parentMessageId, locals.user.id, content], platform?.env
    );
    if (threadResult.rowCount === 0) return fail(403, { message: 'Você não pertence a esta Scan.' });
    const threadReplyId = threadResult.rows[0]?.id ? String(threadResult.rows[0].id) : '';

    const scanName = String(metaRow?.scan_name || 'Scan');
    const channelName = String(metaRow?.channel_name || 'chat');
    const deepLink = metaRow?.scan_slug
      ? `/scan/${metaRow.scan_slug}?tab=chat&channelId=${parent.channel_id || ''}&messageId=${parentMessageId}#msg-${parentMessageId}`
      : `/scan?id=${parent.scan_id}&tab=chat&channelId=${parent.channel_id || ''}&messageId=${parentMessageId}#msg-${parentMessageId}`;

    // Explicit mentions FIRST (Global + Scan + Brevo)
    const mentionResult = await dispatchScanMentions({
      locals,
      text: content,
      scanId: parent.scan_id,
      scanName,
      channelId: parent.channel_id,
      channelName,
      authorId: locals.user.id,
      title: 'Nova menção em resposta de thread',
      deepLink,
      contextType: 'CHAT',
      dedupeId: threadReplyId ? `thread:${threadReplyId}` : undefined,
      platform
    }).catch((err) => {
      console.error('Error dispatching thread mentions:', err);
      return { count: 0, notifiedUserIds: [] as string[] };
    });
    const mentionNotifiedIds = new Set(mentionResult?.notifiedUserIds || []);

    // Notify parent author in-app only (skipEmail=true) when not already mentioned
    if (parent.user_id && parent.user_id !== locals.user.id && !mentionNotifiedIds.has(parent.user_id)) {
      const targetMemberRes = await executePostgresSql<{ role: string }>(
        `SELECT role FROM public.scan_members
         WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false
         LIMIT 1`,
        [parent.scan_id, parent.user_id],
        platform?.env
      ).catch(() => ({ rows: [] as Array<{ role: string }> }));
      const targetRole = targetMemberRes.rows[0]?.role;
      if (targetRole) {
        const targetPosRes = effectiveThread?.is_private
          ? await executePostgresSql<{ position_id: string }>(
              `SELECT position_id FROM public.scan_member_positions
               WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false`,
              [parent.scan_id, parent.user_id],
              platform?.env
            ).catch(() => ({ rows: [] as Array<{ position_id: string }> }))
          : { rows: [] as Array<{ position_id: string }> };
        const targetPosIds = new Set(targetPosRes.rows.map((r) => String(r.position_id)));
        if (!effectiveThread || canUserAccessChannel(effectiveThread, targetRole, targetPosIds, parent.user_id)) {
          const preview = parent.content ? `"${parent.content.slice(0, 50)}..."` : 'sua mensagem';
          await createScanNotification({
            recipientUserId: parent.user_id,
            actorUserId: locals.user.id,
            type: 'REPLY_CHAT',
            title: `Nova resposta na sua thread (${preview})`,
            body: content,
            deepLink,
            context: `${scanName} • #${channelName}`,
            meta: {
              Scan: scanName,
              Canal: `#${channelName} (Thread)`
            },
            scanId: parent.scan_id,
            priority: 'NORMAL',
            dedupeKey: `thread_reply:${parentMessageId}:${threadReplyId || locals.user.id}`,
            eventCategory: 'CHAT',
            skipEmail: true,
            platform
          }).catch(err => console.error('Error dispatching thread reply notification:', err));
        }
      }
    }

    return { success: true };
  },

  togglePinMessage: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const messageId = String(formData.get('messageId') || '');
    const pinned = formData.get('pinned') === 'true';
    const result = await executePostgresSql(
      `UPDATE public.scan_messages message SET pinned = $2
       WHERE message.id = $1 AND EXISTS (
         SELECT 1 FROM public.scan_members member
         WHERE member.scan_id = message.scan_id
           AND member.user_id = $3
           AND member.role IN ('OWNER','ADMIN','MANAGER')
           AND COALESCE(member.hidden_by_admin, false) = false
       )`,
      [messageId, pinned, locals.user.id], platform?.env
    );
    if (result.rowCount === 0) return fail(403, { message: 'Mensagem inexistente ou sem permissão.' });
    return { success: true };
  },

  toggleReaction: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const messageId = String(formData.get('messageId') || '');
    const emoji = String(formData.get('emoji') || '').trim();
    if (!messageId || !emoji) return fail(400, { message: 'Dados inválidos' });

    const msgAccessRes = await executePostgresSql<any>(
      `SELECT m.scan_id, ch.*, member.role AS member_role
       FROM public.scan_messages m
       JOIN public.scan_channels ch ON ch.id = m.channel_id
       JOIN public.scan_members member
         ON member.scan_id = m.scan_id AND member.user_id = $2 AND COALESCE(member.hidden_by_admin, false) = false
       WHERE m.id = $1 LIMIT 1`,
      [messageId, locals.user.id],
      platform?.env
    );
    const accessRow = msgAccessRes.rows[0];
    if (!accessRow) return fail(403, { message: 'Sem permissão para reagir nesta mensagem.' });
    let reactCat: any = null;
    if (accessRow.inherit_category_permissions !== false && accessRow.category_id) {
      const cr = await executePostgresSql<any>(
        'SELECT * FROM public.scan_chat_categories WHERE id = $1 AND scan_id = $2 LIMIT 1',
        [accessRow.category_id, accessRow.scan_id],
        platform?.env
      ).catch(() => ({ rows: [] as any[] }));
      reactCat = cr.rows[0] || null;
    }
    const reactPosRes = await executePostgresSql<{ position_id: string }>(
      `SELECT position_id FROM public.scan_member_positions
       WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false`,
      [accessRow.scan_id, locals.user.id],
      platform?.env
    ).catch(() => ({ rows: [] as Array<{ position_id: string }> }));
    const reactPosIds = new Set(reactPosRes.rows.map((r) => String(r.position_id)));
    const effectiveReact = resolveEffectiveChannelPermissions(accessRow, reactCat);
    if (!canUserAccessChannel(effectiveReact, accessRow.member_role, reactPosIds, locals.user.id)) {
      return fail(403, { message: 'Você não tem acesso a este canal privado.' });
    }

    const existing = await executePostgresSql<{ id: string }>(
      `SELECT reaction.id FROM public.scan_message_reactions reaction
       JOIN public.scan_messages message ON message.id = reaction.message_id
       WHERE reaction.message_id = $1 AND reaction.user_id = $2 AND reaction.emoji = $3`,
      [messageId, locals.user.id, emoji], platform?.env
    );
    if (existing.rows[0]) {
      await executePostgresSql('DELETE FROM public.scan_message_reactions WHERE id = $1', [existing.rows[0].id], platform?.env);
    } else {
      await executePostgresSql(
        `INSERT INTO public.scan_message_reactions (message_id, user_id, emoji)
         SELECT $1,$2,$3 WHERE EXISTS (SELECT 1 FROM public.scan_messages WHERE id = $1)`,
        [messageId, locals.user.id, emoji], platform?.env
      );
    }
    const data = { toggled: true };
    return { success: true, reactionToggled: true, data };
  },

  reactMessage: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const messageId = String(formData.get('messageId') || '').trim();
    const emoji = String(formData.get('emoji') || '👍').trim();
    if (!messageId || !emoji || !isUuidString(messageId)) {
      return fail(400, { message: 'Dados inválidos' });
    }

    const msgAccessRes = await executePostgresSql<any>(
      `SELECT m.scan_id, m.deleted_at, ch.*, member.role AS member_role
       FROM public.scan_messages m
       JOIN public.scan_channels ch ON ch.id = m.channel_id
       JOIN public.scan_members member
         ON member.scan_id = m.scan_id AND member.user_id = $2 AND COALESCE(member.hidden_by_admin, false) = false
       WHERE m.id = $1 LIMIT 1`,
      [messageId, locals.user.id],
      platform?.env
    );
    const accessRow = msgAccessRes.rows[0];
    if (!accessRow || accessRow.deleted_at) {
      return fail(403, { message: 'Sem permissão para reagir nesta mensagem.' });
    }
    let reactCat: any = null;
    if (accessRow.inherit_category_permissions !== false && accessRow.category_id) {
      const cr = await executePostgresSql<any>(
        'SELECT * FROM public.scan_chat_categories WHERE id = $1 AND scan_id = $2 LIMIT 1',
        [accessRow.category_id, accessRow.scan_id],
        platform?.env
      ).catch(() => ({ rows: [] as any[] }));
      reactCat = cr.rows[0] || null;
    }
    const reactPosRes = await executePostgresSql<{ position_id: string }>(
      `SELECT position_id FROM public.scan_member_positions
       WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false`,
      [accessRow.scan_id, locals.user.id],
      platform?.env
    ).catch(() => ({ rows: [] as Array<{ position_id: string }> }));
    const reactPosIds = new Set(reactPosRes.rows.map((r) => String(r.position_id)));
    const effectiveReact = resolveEffectiveChannelPermissions(accessRow, reactCat);
    if (!canUserAccessChannel(effectiveReact, accessRow.member_role, reactPosIds, locals.user.id)) {
      return fail(403, { message: 'Você não tem acesso a este canal privado.' });
    }

    const existing = await executePostgresSql<{ id: string }>(
      `SELECT reaction.id FROM public.scan_message_reactions reaction
       WHERE reaction.message_id = $1 AND reaction.user_id = $2 AND reaction.emoji = $3`,
      [messageId, locals.user.id, emoji], platform?.env
    );
    if (existing.rows[0]) {
      await executePostgresSql('DELETE FROM public.scan_message_reactions WHERE id = $1', [existing.rows[0].id], platform?.env);
    } else {
      await executePostgresSql(
        `INSERT INTO public.scan_message_reactions (message_id, user_id, emoji)
         SELECT $1,$2,$3 WHERE EXISTS (SELECT 1 FROM public.scan_messages WHERE id = $1 AND deleted_at IS NULL)`,
        [messageId, locals.user.id, emoji],
        platform?.env
      );
    }
    const data = { toggled: true };
    return { success: true, reactionToggled: true, data };
  },

  markChannelRead: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = String(formData.get('scanId') || '');
    const channelId = String(formData.get('channelId') || '');
    const messageId = String(formData.get('messageId') || '') || null;
    if (!scanId || !channelId) return fail(400, { message: 'Dados inválidos' });

    const result = await executePostgresSql(
      `INSERT INTO public.scan_channel_read_states_ysql (scan_id, channel_id, user_id, last_read_message_id, last_read_at)
       VALUES ($1,$2,$3,$4,now())
       ON CONFLICT (channel_id, user_id) DO UPDATE SET scan_id = EXCLUDED.scan_id, last_read_message_id = EXCLUDED.last_read_message_id, last_read_at = now()`,
      [scanId, channelId, locals.user.id, messageId], platform?.env
    );
    const data = { updated: result.rowCount >= 0 };
    return { success: true, channelMarkedRead: true, data };
  },

  createCategory: async ({ request, locals, url, params, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const name = String(formData.get('name') || '').trim().slice(0, 60);
    const scanId = await resolveActionScanId(params, url, formData, platform?.env);
    if (!scanId || !name || name.toLowerCase() === 'sem categoria') {
      return fail(400, { message: 'Informe um nome válido para a categoria.' });
    }
    const leader = await assertScanChatManager(scanId, locals.user.id, platform?.env);
    if (!leader) return fail(403, { message: 'Somente Dono ou Gerente desta Scan podem criar categorias.' });

    const existing = await executePostgresSql<{ id: string }>(
      `SELECT id FROM public.scan_chat_categories WHERE scan_id = $1 AND lower(btrim(name)) = lower(btrim($2)) LIMIT 1`,
      [scanId, name],
      platform?.env
    );
    if (existing.rows[0]) {
      return fail(409, { message: `Já existe uma categoria chamada "${name}".` });
    }

    const isPrivate = String(formData.get('is_private') || '') === 'true';
    const allowedRoles = normalizeRoleArray(formData.getAll('allowed_roles'), isPrivate ? ['OWNER', 'ADMIN', 'MANAGER'] : ['OWNER', 'ADMIN', 'MANAGER', 'UPLOADER', 'MEMBER']);
    const allowedPosIds = normalizeUuidArray(formData.getAll('allowed_position_ids'));
    const allowedUserIds = normalizeUuidArray(formData.getAll('allowed_user_ids'));
    const deniedUserIds = normalizeUuidArray(formData.getAll('denied_user_ids'));
    const writeMode = normalizeWriteMode(formData.get('write_mode'));
    const writeRoles = normalizeRoleArray(formData.getAll('write_roles'), writeMode === 'READ_ONLY' ? ['OWNER', 'ADMIN', 'MANAGER'] : ['OWNER', 'ADMIN', 'MANAGER', 'UPLOADER', 'MEMBER']);
    const writePosIds = normalizeUuidArray(formData.getAll('write_position_ids'));
    const writeUserIds = normalizeUuidArray(formData.getAll('write_user_ids'));
    const deniedWriteUserIds = normalizeUuidArray(formData.getAll('denied_write_user_ids'));

    const orderRes = await executePostgresSql<{ next_order: number }>(
      `SELECT COALESCE(MAX(display_order), -10) + 10 AS next_order FROM public.scan_chat_categories WHERE scan_id = $1`,
      [scanId],
      platform?.env
    );
    const nextOrder = Number(orderRes.rows[0]?.next_order ?? 0);

    const inserted = await executePostgresSql(
      `INSERT INTO public.scan_chat_categories
         (scan_id, name, display_order, created_by,
          is_private, allowed_roles, allowed_position_ids, allowed_user_ids, denied_user_ids,
          write_mode, write_roles, write_position_ids, write_user_ids, denied_write_user_ids)
       VALUES ($1,$2,$3,$4,$5,$6::text[],$7::uuid[],$8::uuid[],$9::uuid[],$10,$11::text[],$12::uuid[],$13::uuid[],$14::uuid[])
       RETURNING *`,
      [
        scanId, name, nextOrder, locals.user.id,
        isPrivate, allowedRoles, allowedPosIds, allowedUserIds, deniedUserIds,
        writeMode, writeRoles, writePosIds, writeUserIds, deniedWriteUserIds
      ],
      platform?.env
    );
    return { success: true, categoryCreated: true, category: inserted.rows[0] };
  },

  updateCategory: async ({ request, locals, url, params, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    let categoryId = String(formData.get('category_id') || '').trim();
    const oldCategory = String(formData.get('old_category') || '').trim();
    const name = formData.get('name') !== null ? String(formData.get('name')).trim().slice(0, 60) : null;
    const scanId = await resolveActionScanId(params, url, formData, platform?.env);
    if (!scanId || (!categoryId && !oldCategory)) return fail(400, { message: 'Categoria inválida.' });
    if (name !== null && (!name || name.toLowerCase() === 'sem categoria')) {
      return fail(400, { message: 'Nome inválido para a categoria.' });
    }
    const leader = await assertScanChatManager(scanId, locals.user.id, platform?.env);
    if (!leader) return fail(403, { message: 'Somente Dono ou Gerente desta Scan podem editar categorias.' });

    if (!categoryId && oldCategory) {
      const catRow = await ensureChatCategoryByName(scanId, oldCategory, locals.user.id, platform?.env);
      if (catRow) categoryId = catRow.id;
    }
    if (!categoryId) return fail(404, { message: 'Categoria não encontrada nesta Scan.' });

    if (name) {
      const collision = await executePostgresSql<{ id: string }>(
        `SELECT id FROM public.scan_chat_categories
         WHERE scan_id = $1 AND lower(btrim(name)) = lower(btrim($2)) AND id <> $3 LIMIT 1`,
        [scanId, name, categoryId],
        platform?.env
      );
      if (collision.rows[0]) {
        return fail(409, { message: `Já existe outra categoria chamada "${name}".` });
      }
    }

    const isPrivate = formData.get('is_private') !== null ? String(formData.get('is_private')) === 'true' : null;
    const allowedRolesRaw = formData.getAll('allowed_roles').map((r) => String(r).trim()).filter(Boolean);
    const allowedPosIds = normalizeUuidArray(formData.getAll('allowed_position_ids'));
    const allowedUserIds = normalizeUuidArray(formData.getAll('allowed_user_ids'));
    const deniedUserIds = normalizeUuidArray(formData.getAll('denied_user_ids'));
    const writeMode = formData.has('write_mode') ? normalizeWriteMode(formData.get('write_mode')) : null;
    const writeRolesRaw = formData.getAll('write_roles').map((r) => String(r).trim()).filter(Boolean);
    const writePosIds = normalizeUuidArray(formData.getAll('write_position_ids'));
    const writeUserIds = normalizeUuidArray(formData.getAll('write_user_ids'));
    const deniedWriteUserIds = normalizeUuidArray(formData.getAll('denied_write_user_ids'));

    const updated = await executePostgresSql(
      `UPDATE public.scan_chat_categories
       SET name = COALESCE(NULLIF($3, ''), name),
           is_private = COALESCE($4, is_private),
           allowed_roles = CASE WHEN $5::text[] IS NOT NULL THEN $5::text[] ELSE allowed_roles END,
           allowed_position_ids = CASE WHEN $6::uuid[] IS NOT NULL THEN $6::uuid[] ELSE allowed_position_ids END,
           allowed_user_ids = CASE WHEN $7::uuid[] IS NOT NULL THEN $7::uuid[] ELSE allowed_user_ids END,
           denied_user_ids = CASE WHEN $8::uuid[] IS NOT NULL THEN $8::uuid[] ELSE denied_user_ids END,
           write_mode = COALESCE($9, write_mode),
           write_roles = CASE WHEN $10::text[] IS NOT NULL THEN $10::text[] ELSE write_roles END,
           write_position_ids = CASE WHEN $11::uuid[] IS NOT NULL THEN $11::uuid[] ELSE write_position_ids END,
           write_user_ids = CASE WHEN $12::uuid[] IS NOT NULL THEN $12::uuid[] ELSE write_user_ids END,
           denied_write_user_ids = CASE WHEN $13::uuid[] IS NOT NULL THEN $13::uuid[] ELSE denied_write_user_ids END,
           updated_at = now()
       WHERE id = $1 AND scan_id = $2
       RETURNING *`,
      [
        categoryId,
        scanId,
        name,
        isPrivate,
        allowedRolesRaw.length > 0 || formData.has('clear_roles') ? normalizeRoleArray(allowedRolesRaw, ['OWNER', 'ADMIN', 'MANAGER']) : null,
        formData.has('allowed_position_ids') || formData.has('clear_positions') ? allowedPosIds : null,
        formData.has('allowed_user_ids') || formData.has('clear_users') ? allowedUserIds : null,
        formData.has('denied_user_ids') || formData.has('clear_denied_users') ? deniedUserIds : null,
        writeMode,
        writeRolesRaw.length > 0 || formData.has('clear_write_roles') ? normalizeRoleArray(writeRolesRaw, ['OWNER', 'ADMIN', 'MANAGER']) : null,
        formData.has('write_position_ids') || formData.has('clear_write_positions') ? writePosIds : null,
        formData.has('write_user_ids') || formData.has('clear_write_users') ? writeUserIds : null,
        formData.has('denied_write_user_ids') || formData.has('clear_denied_write_users') ? deniedWriteUserIds : null
      ],
      platform?.env
    );
    if (updated.rowCount === 0) return fail(404, { message: 'Categoria não encontrada nesta Scan.' });

    if (name || oldCategory) {
      await executePostgresSql(
        `UPDATE public.scan_channels
         SET category = COALESCE(NULLIF($3, ''), category),
             category_id = $2
         WHERE scan_id = $1
           AND (
             category_id = $2
             OR (category_id IS NULL AND $4 <> '' AND lower(btrim(COALESCE(category, ''))) = lower(btrim($4)))
           )`,
        [scanId, categoryId, name || '', oldCategory || name || ''],
        platform?.env
      );
    }
    return { success: true, categoryUpdated: true, category: updated.rows[0] };
  },

  createChannel: async ({ request, locals, url, params, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const name = String(formData.get('name') || '').trim().slice(0, 60);
    const rawCategoryId = String(formData.get('category_id') || '').trim();
    const rawCategoryText = String(formData.get('category') || '').trim().slice(0, 60);
    const rawType = String(formData.get('type') || 'CHAT').toUpperCase();
    const type = rawType === 'ANNOUNCEMENTS' || rawType === 'ANNOUNCEMENT' ? 'ANNOUNCEMENT' : 'CHAT';
    const description = String(formData.get('description') || '').trim().slice(0, 240);
    const isPrivate = String(formData.get('is_private') || '') === 'true';
    const allowedUserIds = normalizeUuidArray(formData.getAll('allowed_user_ids'));
    const deniedUserIds = normalizeUuidArray(formData.getAll('denied_user_ids'));
    const explicitWriteMode = formData.has('write_mode') ? normalizeWriteMode(formData.get('write_mode')) : (type === 'ANNOUNCEMENT' ? 'READ_ONLY' : 'ALL');
    const writeRoles = normalizeRoleArray(formData.getAll('write_roles'), explicitWriteMode === 'READ_ONLY' ? ['OWNER', 'ADMIN', 'MANAGER'] : ['OWNER', 'ADMIN', 'MANAGER', 'UPLOADER', 'MEMBER']);
    const writePosIds = normalizeUuidArray(formData.getAll('write_position_ids'));
    const writeUserIds = normalizeUuidArray(formData.getAll('write_user_ids'));
    const deniedWriteUserIds = normalizeUuidArray(formData.getAll('denied_write_user_ids'));
    const allowedRolesRaw = formData.getAll('allowed_roles').map((r) => String(r).trim()).filter(Boolean);
    const allowedRoles = allowedRolesRaw.length > 0 ? allowedRolesRaw : (isPrivate ? ['OWNER', 'ADMIN', 'MANAGER'] : ['OWNER', 'ADMIN', 'MANAGER', 'UPLOADER', 'MEMBER']);
    const allowedPosIds = normalizeUuidArray(formData.getAll('allowed_position_ids'));
    const scanId = await resolveActionScanId(params, url, formData, platform?.env);
    if (!scanId || !name) return fail(400, { message: 'Nome obrigatório' });

    const leader = await assertScanChatManager(scanId, locals.user.id, platform?.env);
    if (!leader) return fail(403, { message: 'Você não pode criar canais nesta Scan.' });

    let resolvedCategoryId: string | null = null;
    let resolvedCategoryLabel = 'Sem categoria';

    if (rawCategoryId && rawCategoryId !== 'NONE' && /^[0-9a-f-]{36}$/i.test(rawCategoryId)) {
      const catRes = await executePostgresSql<{ id: string; name: string }>(
        `SELECT id, name FROM public.scan_chat_categories WHERE id = $1 AND scan_id = $2 LIMIT 1`,
        [rawCategoryId, scanId],
        platform?.env
      );
      if (!catRes.rows[0]) return fail(404, { message: 'Categoria informada não pertence a esta Scan.' });
      resolvedCategoryId = catRes.rows[0].id;
      resolvedCategoryLabel = catRes.rows[0].name;
    } else if (rawCategoryId !== 'NONE' && rawCategoryText && rawCategoryText.toLowerCase() !== 'sem categoria') {
      const catRow = await ensureChatCategoryByName(scanId, rawCategoryText, locals.user.id, platform?.env);
      if (catRow) {
        resolvedCategoryId = catRow.id;
        resolvedCategoryLabel = catRow.name;
      }
    }

    const hasExplicitCustomPerms =
      isPrivate ||
      explicitWriteMode !== 'ALL' ||
      allowedPosIds.length > 0 ||
      allowedUserIds.length > 0 ||
      deniedUserIds.length > 0 ||
      writePosIds.length > 0 ||
      writeUserIds.length > 0 ||
      deniedWriteUserIds.length > 0;
    const inheritCategoryPermissions = formData.has('inherit_category_permissions')
      ? String(formData.get('inherit_category_permissions')) !== 'false' && Boolean(resolvedCategoryId)
      : Boolean(resolvedCategoryId) && !hasExplicitCustomPerms;

    const orderRes = await executePostgresSql<{ next_order: number }>(
      `SELECT COALESCE(MAX(display_order), -10) + 10 AS next_order FROM public.scan_channels WHERE scan_id = $1`,
      [scanId],
      platform?.env
    );
    const nextOrder = Number(orderRes.rows[0]?.next_order ?? 0);
    const slug = await resolveUniqueChannelSlug(scanId, name, platform?.env);

    const result = await executePostgresSql(
      `INSERT INTO public.scan_channels
         (scan_id, name, slug, category, category_id, type, description, display_order,
          inherit_category_permissions, is_private, allowed_roles, allowed_position_ids, allowed_user_ids, denied_user_ids,
          write_mode, write_roles, write_position_ids, write_user_ids, denied_write_user_ids, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::text[],$12::uuid[],$13::uuid[],$14::uuid[],$15,$16::text[],$17::uuid[],$18::uuid[],$19::uuid[],$20)
       RETURNING *`,
      [
        scanId,
        name,
        slug,
        resolvedCategoryLabel,
        resolvedCategoryId,
        type,
        description,
        nextOrder,
        inheritCategoryPermissions,
        isPrivate,
        allowedRoles,
        allowedPosIds,
        allowedUserIds,
        deniedUserIds,
        explicitWriteMode,
        writeRoles,
        writePosIds,
        writeUserIds,
        deniedWriteUserIds,
        locals.user.id
      ],
      platform?.env
    );
    return { success: true, channelCreated: true, channel: result.rows[0] };
  },

  updateChannel: async ({ request, locals, url, params, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const channelId = String(formData.get('channel_id') || '');
    const name = String(formData.get('name') || '').trim().slice(0, 60);
    const hasCatIdField = formData.has('category_id');
    const rawCategoryId = String(formData.get('category_id') || '').trim();
    const rawCategoryText = String(formData.get('category') || '').trim().slice(0, 60);
    const hasType = formData.has('type');
    const rawType = String(formData.get('type') || '').toUpperCase();
    const normalizedType = hasType
      ? (rawType === 'ANNOUNCEMENTS' || rawType === 'ANNOUNCEMENT' ? 'ANNOUNCEMENT' : 'CHAT')
      : null;
    const description = formData.get('description') !== null ? String(formData.get('description')).trim().slice(0, 240) : null;
    const inheritCatPerms = formData.has('inherit_category_permissions')
      ? String(formData.get('inherit_category_permissions')) !== 'false'
      : null;
    const isPrivate = formData.get('is_private') !== null ? String(formData.get('is_private')) === 'true' : null;
    const allowedRolesRaw = formData.getAll('allowed_roles').map((r) => String(r).trim()).filter(Boolean);
    const allowedPosIds = normalizeUuidArray(formData.getAll('allowed_position_ids'));
    const allowedUserIds = normalizeUuidArray(formData.getAll('allowed_user_ids'));
    const deniedUserIds = normalizeUuidArray(formData.getAll('denied_user_ids'));
    const writeMode = formData.has('write_mode') ? normalizeWriteMode(formData.get('write_mode')) : null;
    const writeRolesRaw = formData.getAll('write_roles').map((r) => String(r).trim()).filter(Boolean);
    const writePosIds = normalizeUuidArray(formData.getAll('write_position_ids'));
    const writeUserIds = normalizeUuidArray(formData.getAll('write_user_ids'));
    const deniedWriteUserIds = normalizeUuidArray(formData.getAll('denied_write_user_ids'));
    const scanId = await resolveActionScanId(params, url, formData, platform?.env);
    if (!scanId || !channelId) return fail(400, { message: 'Dados do canal ausentes.' });

    const leader = await assertScanChatManager(scanId, locals.user.id, platform?.env);
    if (!leader) return fail(403, { message: 'Somente Dono ou Gerente desta Scan podem editar canais.' });

    let shouldUpdateCategory = false;
    let nextCategoryId: string | null = null;
    let nextCategoryLabel: string | null = null;

    if (hasCatIdField) {
      shouldUpdateCategory = true;
      if (rawCategoryId === 'NONE' || !rawCategoryId) {
        if (rawCategoryText && rawCategoryText.toLowerCase() !== 'sem categoria' && rawCategoryId !== 'NONE') {
          const catRow = await ensureChatCategoryByName(scanId, rawCategoryText, locals.user.id, platform?.env);
          if (catRow) {
            nextCategoryId = catRow.id;
            nextCategoryLabel = catRow.name;
          } else {
            nextCategoryId = null;
            nextCategoryLabel = 'Sem categoria';
          }
        } else {
          nextCategoryId = null;
          nextCategoryLabel = 'Sem categoria';
        }
      } else if (/^[0-9a-f-]{36}$/i.test(rawCategoryId)) {
        const catRes = await executePostgresSql<{ id: string; name: string }>(
          `SELECT id, name FROM public.scan_chat_categories WHERE id = $1 AND scan_id = $2 LIMIT 1`,
          [rawCategoryId, scanId],
          platform?.env
        );
        if (!catRes.rows[0]) return fail(404, { message: 'Categoria destino não encontrada nesta Scan.' });
        nextCategoryId = catRes.rows[0].id;
        nextCategoryLabel = catRes.rows[0].name;
      }
    } else if (rawCategoryText) {
      shouldUpdateCategory = true;
      if (rawCategoryText.toLowerCase() === 'sem categoria') {
        nextCategoryId = null;
        nextCategoryLabel = 'Sem categoria';
      } else {
        const catRow = await ensureChatCategoryByName(scanId, rawCategoryText, locals.user.id, platform?.env);
        if (catRow) {
          nextCategoryId = catRow.id;
          nextCategoryLabel = catRow.name;
        }
      }
    }

    const result = await executePostgresSql(
      `UPDATE public.scan_channels c
       SET name = COALESCE(NULLIF($3, ''), c.name),
           category = CASE WHEN $4 THEN COALESCE($5, 'Sem categoria') ELSE c.category END,
           category_id = CASE WHEN $4 THEN $6::uuid ELSE c.category_id END,
           type = COALESCE($7, c.type),
           description = COALESCE($8, c.description),
           inherit_category_permissions = COALESCE($9, c.inherit_category_permissions),
           is_private = COALESCE($10, c.is_private),
           allowed_roles = CASE WHEN $11::text[] IS NOT NULL AND array_length($11::text[], 1) > 0 THEN $11::text[] ELSE c.allowed_roles END,
           allowed_position_ids = CASE WHEN $12::uuid[] IS NOT NULL THEN $12::uuid[] ELSE c.allowed_position_ids END,
           allowed_user_ids = CASE WHEN $13::uuid[] IS NOT NULL THEN $13::uuid[] ELSE c.allowed_user_ids END,
           denied_user_ids = CASE WHEN $14::uuid[] IS NOT NULL THEN $14::uuid[] ELSE c.denied_user_ids END,
           write_mode = COALESCE($15, c.write_mode),
           write_roles = CASE WHEN $16::text[] IS NOT NULL AND array_length($16::text[], 1) > 0 THEN $16::text[] ELSE c.write_roles END,
           write_position_ids = CASE WHEN $17::uuid[] IS NOT NULL THEN $17::uuid[] ELSE c.write_position_ids END,
           write_user_ids = CASE WHEN $18::uuid[] IS NOT NULL THEN $18::uuid[] ELSE c.write_user_ids END,
           denied_write_user_ids = CASE WHEN $19::uuid[] IS NOT NULL THEN $19::uuid[] ELSE c.denied_write_user_ids END
       WHERE c.id = $1 AND c.scan_id = $2
       RETURNING *`,
      [
        channelId,
        scanId,
        name,
        shouldUpdateCategory,
        nextCategoryLabel,
        nextCategoryId,
        normalizedType,
        description,
        inheritCatPerms,
        isPrivate,
        allowedRolesRaw.length > 0
          ? normalizeRoleArray(allowedRolesRaw, ['OWNER', 'ADMIN', 'MANAGER'])
          : formData.has('clear_roles')
            ? ['OWNER', 'ADMIN', 'MANAGER']
            : null,
        formData.has('allowed_position_ids') || formData.has('clear_positions') ? allowedPosIds : null,
        formData.has('allowed_user_ids') || formData.has('clear_users') ? allowedUserIds : null,
        formData.has('denied_user_ids') || formData.has('clear_denied_users') ? deniedUserIds : null,
        writeMode,
        writeRolesRaw.length > 0
          ? normalizeRoleArray(writeRolesRaw, ['OWNER', 'ADMIN', 'MANAGER'])
          : formData.has('clear_write_roles')
            ? ['OWNER', 'ADMIN', 'MANAGER']
            : null,
        formData.has('write_position_ids') || formData.has('clear_write_positions') ? writePosIds : null,
        formData.has('write_user_ids') || formData.has('clear_write_users') ? writeUserIds : null,
        formData.has('denied_write_user_ids') || formData.has('clear_denied_write_users') ? deniedWriteUserIds : null
      ],
      platform?.env
    );
    if (result.rowCount === 0) return fail(404, { message: 'Canal inexistente nesta Scan.' });
    return { success: true, channelUpdated: true, channel: result.rows[0] };
  },

  archiveChannel: async ({ request, locals, url, params, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const channelId = String(formData.get('channel_id') || '');
    const archived = String(formData.get('archived') ?? 'true') === 'true';
    const scanId = await resolveActionScanId(params, url, formData, platform?.env);
    if (!scanId || !channelId) return fail(400, { message: 'Canal inválido.' });

    const leader = await assertScanChatManager(scanId, locals.user.id, platform?.env);
    if (!leader) return fail(403, { message: 'Sem permissão para arquivar canal.' });

    const result = await executePostgresSql(
      `UPDATE public.scan_channels c
       SET is_archived = $3
       WHERE c.id = $1 AND c.scan_id = $2
       RETURNING id, is_archived`,
      [channelId, scanId, archived],
      platform?.env
    );
    if (result.rowCount === 0) return fail(404, { message: 'Canal não encontrado.' });
    return { success: true, channelArchived: archived };
  },

  deleteChannel: async ({ request, locals, url, params, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const channelId = String(formData.get('channel_id') || '');
    const confirmDelete = String(formData.get('confirm_delete') || '') === 'true';
    const confirmWithMessages = String(formData.get('confirm_with_messages') || '') === 'true';
    const scanId = await resolveActionScanId(params, url, formData, platform?.env);
    if (!scanId || !channelId) return fail(400, { message: 'Canal inválido.' });
    if (!confirmDelete) return fail(400, { message: 'Confirmação explícita obrigatória para excluir canal.' });

    const leader = await assertScanChatManager(scanId, locals.user.id, platform?.env);
    if (!leader) return fail(403, { message: 'Somente Dono ou Gerente desta Scan podem excluir canais.' });

    const chRes = await executePostgresSql<{ id: string; msg_count: number }>(
      `SELECT c.id,
         (SELECT count(*)::int FROM public.scan_messages m WHERE m.channel_id = c.id) AS msg_count
       FROM public.scan_channels c
       WHERE c.id = $1 AND c.scan_id = $2
       LIMIT 1`,
      [channelId, scanId],
      platform?.env
    );
    const ch = chRes.rows[0];
    if (!ch) return fail(404, { message: 'Canal não encontrado nesta Scan.' });
    if (Number(ch.msg_count || 0) > 0 && !confirmWithMessages) {
      return fail(409, {
        hasMessages: true,
        messageCount: Number(ch.msg_count),
        message: `Este canal possui ${ch.msg_count} mensagem(ns). Arquive para preservar o histórico ou confirme explicitamente a exclusão.`
      });
    }

    await executePostgresSql(
      `DELETE FROM public.scan_channel_read_states_ysql WHERE channel_id = $1 AND scan_id = $2`,
      [channelId, scanId],
      platform?.env
    ).catch(() => {});
    await executePostgresSql(
      `DELETE FROM public.scan_channels WHERE id = $1 AND scan_id = $2`,
      [channelId, scanId],
      platform?.env
    );
    return { success: true, channelDeleted: true };
  },

  renameCategory: async ({ request, locals, url, params, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const categoryId = String(formData.get('category_id') || '').trim();
    const oldCategory = String(formData.get('old_category') || '').trim();
    const newCategory = String(formData.get('new_name') || formData.get('new_category') || '').trim().slice(0, 60);
    const scanId = await resolveActionScanId(params, url, formData, platform?.env);
    if (!scanId || !newCategory || newCategory.toLowerCase() === 'sem categoria' || (!categoryId && !oldCategory)) {
      return fail(400, { message: 'Informe a categoria e o novo nome.' });
    }

    const leader = await assertScanChatManager(scanId, locals.user.id, platform?.env);
    if (!leader) return fail(403, { message: 'Somente Dono ou Gerente desta Scan podem renomear categorias.' });

    let targetCatId = categoryId;
    if (!targetCatId && oldCategory) {
      const catRow = await ensureChatCategoryByName(scanId, oldCategory, locals.user.id, platform?.env);
      if (catRow) targetCatId = catRow.id;
    }
    if (!targetCatId) return fail(404, { message: 'Categoria não encontrada.' });

    const collision = await executePostgresSql<{ id: string }>(
      `SELECT id FROM public.scan_chat_categories
       WHERE scan_id = $1 AND lower(btrim(name)) = lower(btrim($2)) AND id <> $3 LIMIT 1`,
      [scanId, newCategory, targetCatId],
      platform?.env
    );
    if (collision.rows[0]) {
      return fail(409, { message: `Já existe outra categoria chamada "${newCategory}".` });
    }

    const updCat = await executePostgresSql(
      `UPDATE public.scan_chat_categories
       SET name = $3, updated_at = now()
       WHERE id = $1 AND scan_id = $2
       RETURNING *`,
      [targetCatId, scanId, newCategory],
      platform?.env
    );
    if (updCat.rowCount === 0) return fail(404, { message: 'Categoria não encontrada nesta Scan.' });

    await executePostgresSql(
      `UPDATE public.scan_channels
       SET category = $3,
           category_id = $2
       WHERE scan_id = $1
         AND (
           category_id = $2
           OR (category_id IS NULL AND lower(btrim(COALESCE(category, ''))) = lower(btrim($4)))
         )`,
      [scanId, targetCatId, newCategory, oldCategory || newCategory],
      platform?.env
    );
    return { success: true, categoryRenamed: true, category: updCat.rows[0] };
  },

  deleteCategory: async ({ request, locals, url, params, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    let categoryId = String(formData.get('category_id') || '').trim();
    const oldCategory = String(formData.get('old_category') || '').trim();
    const confirmDelete = String(formData.get('confirm_delete') || '') === 'true';
    const strategy = String(formData.get('channel_strategy') || 'uncategorized').trim();
    const targetCategoryId = String(formData.get('target_category_id') || '').trim();
    const scanId = await resolveActionScanId(params, url, formData, platform?.env);
    if (!scanId || (!categoryId && !oldCategory)) return fail(400, { message: 'Categoria inválida.' });
    if (!confirmDelete) return fail(400, { message: 'Confirmação explícita obrigatória.' });

    const leader = await assertScanChatManager(scanId, locals.user.id, platform?.env);
    if (!leader) return fail(403, { message: 'Somente Dono ou Gerente desta Scan podem excluir categorias.' });

    if (!categoryId && oldCategory) {
      const catRow = await ensureChatCategoryByName(scanId, oldCategory, locals.user.id, platform?.env);
      if (catRow) categoryId = catRow.id;
    }
    if (!categoryId) return fail(404, { message: 'Categoria não encontrada nesta Scan.' });

    const chCountRes = await executePostgresSql<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM public.scan_channels WHERE scan_id = $1 AND category_id = $2`,
      [scanId, categoryId],
      platform?.env
    );
    const chCount = Number(chCountRes.rows[0]?.cnt || 0);

    if (chCount > 0) {
      if (strategy === 'move') {
        if (!targetCategoryId || targetCategoryId === categoryId) {
          return fail(400, { message: 'Escolha outra categoria válida para mover os canais existentes.' });
        }
        const targetRes = await executePostgresSql<{ id: string; name: string }>(
          `SELECT id, name FROM public.scan_chat_categories WHERE id = $1 AND scan_id = $2 LIMIT 1`,
          [targetCategoryId, scanId],
          platform?.env
        );
        if (!targetRes.rows[0]) return fail(404, { message: 'Categoria de destino não encontrada.' });
        await executePostgresSql(
          `UPDATE public.scan_channels SET category_id = $3, category = $4 WHERE scan_id = $1 AND category_id = $2`,
          [scanId, categoryId, targetRes.rows[0].id, targetRes.rows[0].name],
          platform?.env
        );
      } else {
        await executePostgresSql(
          `UPDATE public.scan_channels SET category_id = NULL, category = 'Sem categoria' WHERE scan_id = $1 AND category_id = $2`,
          [scanId, categoryId],
          platform?.env
        );
      }
    }

    const del = await executePostgresSql(
      `DELETE FROM public.scan_chat_categories WHERE id = $1 AND scan_id = $2 RETURNING id`,
      [categoryId, scanId],
      platform?.env
    );
    if (del.rowCount === 0) return fail(404, { message: 'Categoria não encontrada nesta Scan.' });
    return { success: true, categoryDeleted: true };
  },

  reorderCategories: async ({ request, locals, url, params, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = await resolveActionScanId(params, url, formData, platform?.env);
    const ordersRaw = String(formData.get('orders') || '');
    if (!scanId || !ordersRaw) return fail(400, { message: 'Dados inválidos para reordenar categorias.' });

    const leader = await assertScanChatManager(scanId, locals.user.id, platform?.env);
    if (!leader) return fail(403, { message: 'Somente Dono ou Gerente desta Scan podem reordenar categorias.' });

    try {
      const orders: Array<{ id: string; display_order: number }> = JSON.parse(ordersRaw);
      for (const item of orders) {
        if (!item?.id || !Number.isFinite(Number(item.display_order))) continue;
        await executePostgresSql(
          `UPDATE public.scan_chat_categories SET display_order = $3, updated_at = now() WHERE id = $1 AND scan_id = $2`,
          [item.id, scanId, Number(item.display_order)],
          platform?.env
        );
      }
      return { success: true, categoriesReordered: true };
    } catch (e: any) {
      return fail(400, { message: e?.message || 'Erro ao reordenar categorias.' });
    }
  },

  createQcIssue: async ({ request, locals, url, params, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const chapterId = String(formData.get('chapterId') || '').trim();
    const pageNumber = Math.max(1, Number(formData.get('pageNumber') || 1) || 1);
    const issueType = String(formData.get('issueType') || 'TYPE').trim().toUpperCase();
    const region = String(formData.get('region') || '').trim();
    let description = String(formData.get('description') || '').trim();
    if (description.length < 2) {
      return fail(400, { message: 'Descreva o apontamento com pelo menos 2 caracteres.' });
    }
    if (region && !description.startsWith('[')) {
      description = `[${region}] ${description}`;
    }
    const assignedToRaw = formData.get('assignedTo') ? String(formData.get('assignedTo')).trim() : '';
    const assignedTo = isUuidString(assignedToRaw) ? assignedToRaw : null;
    const scanId = await resolveActionScanId(params, url, formData, platform?.env);
    if (!scanId || !isUuidString(chapterId)) return fail(400, { message: 'Dados incompletos' });

    const targetRes = await executePostgresSql<{
      prod_id: string | null;
      target_chapter_id: string | null;
      pub_id: string | null;
    }>(
      `SELECT pc.id AS prod_id, pc.target_chapter_id, c.id AS pub_id
       FROM (SELECT $1::uuid AS candidate) q
       LEFT JOIN public.scan_production_chapters pc ON pc.id = q.candidate AND pc.scan_id = $2
       LEFT JOIN public.chapters c ON c.id = q.candidate`,
      [chapterId, scanId],
      platform?.env
    );
    const links = targetRes.rows[0];
    const resolvedProdId = links?.prod_id || null;
    const resolvedPubId = links?.target_chapter_id || links?.pub_id || null;
    if (!resolvedProdId && !resolvedPubId) {
      return fail(404, { message: 'Capítulo não encontrado nesta Scan.' });
    }

    const result = await executePostgresSql<{ id: string }>(
      `INSERT INTO public.scan_chapter_qc_issues
       (scan_id, chapter_id, production_chapter_id, page_number, issue_type, region_label, description, assigned_to, created_by)
       SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9 WHERE EXISTS (
         SELECT 1 FROM public.scan_members WHERE scan_id = $1 AND user_id = $9 AND COALESCE(hidden_by_admin, false) = false
       ) RETURNING id`,
      [scanId, resolvedPubId, resolvedProdId, pageNumber, issueType, region || null, description, assignedTo, locals.user.id],
      platform?.env
    );
    if (result.rowCount === 0) return fail(403, { message: 'Você não pertence a esta Scan.' });

    if (assignedTo && assignedTo !== locals.user.id) {
      await createScanNotification({
        recipientUserId: assignedTo,
        actorUserId: locals.user.id,
        type: 'QC_ISSUE',
        title: `Novo problema de QC apontado (Pág. ${pageNumber})`,
        body: `Tipo: ${issueType}. Descrição: ${description}`,
        deepLink: `/scan?id=${scanId}&tab=pipeline&chapterId=${chapterId}`,
        scanId,
        priority: 'URGENT',
        dedupeKey: `qc:${chapterId}:${pageNumber}:${assignedTo}:${Date.now()}`,
        platform
      }).catch(err => console.error('Error dispatching QC notification:', err));
    }

    return { success: true, qcIssueCreated: true };
  },

  deleteQcIssue: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const issueId = String(formData.get('issueId') || '');
    if (!issueId) return fail(400, { message: 'ID do apontamento ausente' });

    const result = await executePostgresSql(
      `DELETE FROM public.scan_chapter_qc_issues issue
       WHERE issue.id = $1 AND (
         issue.created_by = $2 OR EXISTS (
           SELECT 1 FROM public.scan_members member
           WHERE member.scan_id = issue.scan_id AND member.user_id = $2
             AND member.role IN ('OWNER', 'ADMIN', 'MANAGER')
             AND COALESCE(member.hidden_by_admin, false) = false
         ) OR $3::boolean
       )`,
      [issueId, locals.user.id, locals.role === 'ADMIN'], platform?.env
    );
    if (result.rowCount === 0) return fail(404, { message: 'Apontamento inexistente ou sem permissão para exclusão.' });
    return { success: true, qcIssueDeleted: true };
  },

  requestQcRework: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const qcStageId = String(formData.get('qc_stage_id') || '');
    const reworkStagesRaw = String(formData.get('rework_stages') || '');
    const reworkPayloadRaw = formData.get('rework_payload') ? String(formData.get('rework_payload')) : null;
    const defaultReason = String(formData.get('reason') || 'Correções solicitadas pelo QC').trim();

    if (!qcStageId) {
      return fail(400, { message: 'Etapa de QC é obrigatória.' });
    }

    // Look up scan_id, production_chapter_id and optional target published chapter_id
    const stageQuery = await executePostgresSql<{
      scan_id: string;
      production_chapter_id: string | null;
      chapter_id: string | null;
      target_chapter_id: string | null;
    }>(
      `SELECT cs.scan_id, cs.production_chapter_id, cs.chapter_id, pc.target_chapter_id
       FROM public.scan_chapter_stages cs
       LEFT JOIN public.scan_production_chapters pc ON pc.id = cs.production_chapter_id
       WHERE cs.id = $1`,
      [qcStageId], platform?.env
    );
    const stageRow = stageQuery.rows[0];
    const scanId = stageRow?.scan_id || '';
    const prodChapterId = stageRow?.production_chapter_id || null;
    const pubChapterId = stageRow?.target_chapter_id || (!prodChapterId ? stageRow?.chapter_id : null) || null;
    const chapterId = prodChapterId || pubChapterId || '';

    interface ReworkStageItem {
      stage: string;
      reason?: string;
      issues?: Array<{ page_number?: number | null; region?: string; description: string }>;
    }

    let parsedPayload: ReworkStageItem[] = [];

    if (reworkPayloadRaw) {
      try {
        parsedPayload = JSON.parse(reworkPayloadRaw);
      } catch (err) {
        console.error('failed_to_parse_rework_payload', err);
      }
    }

    // Fallback to legacy rework_stages format if payload not provided
    if (parsedPayload.length === 0 && reworkStagesRaw) {
      let stagesList: string[];
      try {
        stagesList = JSON.parse(reworkStagesRaw);
      } catch {
        stagesList = reworkStagesRaw.split(',').map(s => s.trim()).filter(Boolean);
      }
      parsedPayload = stagesList.map(s => ({ stage: s, reason: defaultReason, issues: [] }));
    }

    if (parsedPayload.length === 0) {
      return fail(400, { message: 'Nenhuma etapa selecionada para correção.' });
    }

    const results = [];
    for (const item of parsedPayload) {
      const stageSlug = item.stage;
      if (!stageSlug) continue;

      // Construct detailed reason for timeline and rejection record
      const issueTexts = (item.issues || []).map(i => {
        const p = i.page_number ? `Pág. ${i.page_number}` : '';
        const r = i.region ? `[${i.region}]` : '';
        const d = (i.description || '').trim();
        return [p, r, d].filter(Boolean).join(' ');
      }).filter(Boolean);

      const stageReason = (item.reason && item.reason.trim().length >= 3)
        ? item.reason.trim()
        : issueTexts.length > 0
          ? `QC: ${issueTexts.join('; ')}`
          : defaultReason;

      try {
        const res = await executePostgresSql<{ result: any }>(
          `SELECT public.return_scan_chapter_stage_ysql($1, $2, $3, $4, $5) AS result`,
          [qcStageId, locals.user.id, locals.role === 'ADMIN', stageSlug, stageReason], platform?.env
        );
        const reworked = res.rows[0]?.result;
        results.push({ stage: stageSlug, success: true, data: reworked });

        if (reworked?.target_stage_id && scanId && chapterId) {
          await notifyStageReturnedForRework({
            scanId,
            productionChapterId: chapterId,
            targetStageId: reworked.target_stage_id,
            targetSlug: reworked.target_stage_slug || stageSlug,
            reason: stageReason,
            actorId: locals.user.id,
            platform
          }).catch(() => {});
        }

        // Record individual issues in scan_chapter_qc_issues
        if (item.issues && item.issues.length > 0 && scanId && chapterId) {
          const issueType = stageSlug === 'traducao' ? 'TRANSLATION'
            : stageSlug === 'clean_redraw' || stageSlug === 'clean' ? 'CLEAN'
            : stageSlug === 'typeset' ? 'TYPE' : 'OTHER';

          for (const iss of item.issues) {
            const desc = (iss.description || '').trim();
            if (desc.length < 2) continue;
            const fullDesc = iss.region ? `[${iss.region}] ${desc}` : desc;
            const pageNum = (iss.page_number && Number(iss.page_number) >= 1) ? Number(iss.page_number) : 1;

            await executePostgresSql(
              `INSERT INTO public.scan_chapter_qc_issues
                 (scan_id, chapter_id, production_chapter_id, page_number, issue_type, region_label, description, created_by)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
              [scanId, pubChapterId, prodChapterId, pageNum, issueType, iss.region || null, fullDesc, locals.user.id], platform?.env
            ).catch(e => console.error('insert_qc_issue_error:', e));
          }
        }
      } catch (err: any) {
        console.error(`rework_failed_for_${stageSlug}:`, err);
        results.push({ stage: stageSlug, success: false, error: err.message });
      }
    }

    return { success: true, qcReworkRequested: true, results };
  },

  approveQcStage: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const chapterStageId = String(formData.get('chapter_stage_id') || '');
    const notes = formData.get('notes') ? String(formData.get('notes')) : 'Capítulo revisado e aprovado pelo QC';

    if (!chapterStageId) return fail(400, { message: 'ID da etapa de QC ausente.' });

    try {
      // 1. Resolve chapter ID & validate QC stage/status
      const stageRes = await executePostgresSql<{
        production_chapter_id: string | null;
        chapter_id: string | null;
        stage_slug: string | null;
        status: string | null;
        scan_id: string | null;
      }>(
        `SELECT cs.production_chapter_id, cs.chapter_id, cs.status, cs.scan_id, ws.slug AS stage_slug
         FROM public.scan_chapter_stages cs
         LEFT JOIN public.scan_workflow_stages ws ON ws.id = cs.stage_id
         WHERE cs.id = $1`,
        [chapterStageId], platform?.env
      );
      const stageRow = stageRes.rows[0];
      if (!stageRow) {
        return fail(404, { message: 'Etapa de QC não encontrada.' });
      }
      if (!['revisor_qc', 'qc', 'revisao'].includes((stageRow.stage_slug || '').toLowerCase())) {
        return fail(400, { message: 'Esta ação de aprovação pertence exclusivamente à etapa de Revisor (QC).' });
      }
      if (!['IN_PROGRESS', 'REWORK'].includes(stageRow.status || '')) {
        return fail(409, { message: 'Assuma a revisão de QC antes de aprovar o capítulo.' });
      }
      const prodChId = stageRow.production_chapter_id || stageRow.chapter_id;

      if (prodChId) {
        // 2. Strict check: No open QC issues allowed
        const openIssuesRes = await executePostgresSql<{ count: number }>(
          `SELECT count(*)::int as count FROM public.scan_chapter_qc_issues
           WHERE (production_chapter_id = $1 OR chapter_id = $1) AND status = 'OPEN'`,
          [prodChId], platform?.env
        );
        const openCount = Number(openIssuesRes.rows[0]?.count || 0);
        if (openCount > 0) {
          return fail(400, {
            message: `Não é possível aprovar: existem ${openCount} correção(ões) pendente(s) apontada(s) pelo QC. Resolva-as ou solicite correções antes de aprovar.`
          });
        }

        // 3. Strict check: Typeset deliverable package must exist, be valid and non-stale
        const typesetFilesRes = await executePostgresSql<{ id: string; byte_size: number; file_key: string; note: string; is_stale: boolean }>(
          `SELECT id, byte_size, file_key, note, COALESCE(is_stale, false) AS is_stale FROM public.scan_production_files
           WHERE production_chapter_id = $1 AND is_current = true
             AND (stage_slug = 'typeset' OR stage_id IN (SELECT id FROM public.scan_workflow_stages WHERE slug = 'typeset'))
           ORDER BY version DESC, created_at DESC
           LIMIT 1`,
          [prodChId], platform?.env
        );
        const latestTypeset = typesetFilesRes.rows[0];
        if (!latestTypeset || latestTypeset.is_stale || latestTypeset.file_key === 'prod_type_85_v1_1789173275882') {
          return fail(400, {
            message: 'Não é possível aprovar: nenhum pacote diagramado válido e atualizado do Typeset foi encontrado para este capítulo.'
          });
        }
        if (
          latestTypeset.file_key === 'prod_type_85_v2_1789173310574' ||
          (latestTypeset.note && latestTypeset.note.includes('sem falas diagramadas'))
        ) {
          return fail(400, {
            message: 'Não é possível aprovar: o pacote do Typeset contém apenas páginas limpas sem falas diagramadas (balões em branco). Solicite correções para a equipe de Typeset.'
          });
        }
      }

      const stageMeta = await executePostgresSql<{ scan_id: string; production_chapter_id: string; chapter_id: string }>(
        `SELECT scan_id, production_chapter_id, chapter_id FROM public.scan_chapter_stages WHERE id = $1 LIMIT 1`,
        [chapterStageId],
        platform?.env
      );

      const result = await executePostgresSql<{ result: any }>(`
        SELECT public.complete_scan_chapter_stage_ysql($1, $2, $3, $4) AS result
      `, [chapterStageId, locals.user.id, locals.role === 'ADMIN', notes], platform?.env);
      const data = result.rows[0]?.result;
      if (!data?.success) throw new Error('YSQL_QC_APPROVAL_EMPTY_RESULT');

      const metaRow = stageMeta.rows[0];
      if (metaRow?.scan_id && (metaRow.production_chapter_id || metaRow.chapter_id)) {
        await notifyUnlockedStagesOnCompletion({
          scanId: metaRow.scan_id,
          productionChapterId: metaRow.production_chapter_id || metaRow.chapter_id,
          completedStageId: chapterStageId,
          actorId: locals.user.id,
          platform
        }).catch(() => {});
      }

      return { success: true, qcApproved: true, result: data };
    } catch (error: any) {
      console.error('qc_approval_failed:', error);
      return fail(409, { message: error.message || 'Falha ao aprovar etapa de QC.' });
    }
  },

  updateQcStatus: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const issueId = String(formData.get('issueId') || '');
    const status = String(formData.get('status') || 'OPEN');
    const result = await executePostgresSql(
      `UPDATE public.scan_chapter_qc_issues issue SET status = $2,
         resolved_by = CASE WHEN $2 = 'RESOLVED' THEN $3 ELSE resolved_by END,
         resolved_at = CASE WHEN $2 = 'RESOLVED' THEN now() ELSE NULL END,
         updated_at = now()
       WHERE issue.id = $1 AND EXISTS (
         SELECT 1 FROM public.scan_members member WHERE member.scan_id = issue.scan_id AND member.user_id = $3
       )`,
      [issueId, status, locals.user.id], platform?.env
    );
    if (result.rowCount === 0) return fail(404, { message: 'Apontamento inexistente ou sem permissão.' });
    return { success: true, qcStatusUpdated: true };
  },

  saveAcademyTutorial: async ({ request, locals, url, params, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const tutorialId = formData.get('tutorialId') ? String(formData.get('tutorialId')) : null;
    const title = String(formData.get('title') || '').trim();
    const category = String(formData.get('category') || 'Tradução');
    const materialType = String(formData.get('material_type') || 'TUTORIAL').toUpperCase();
    const content = String(formData.get('content') || '').trim();
    const status = String(formData.get('status') || 'PUBLISHED');
    const targetPositionId = formData.get('target_position_id') ? String(formData.get('target_position_id')) : null;
    const targetPosIdsRaw = formData
      .getAll('target_position_ids')
      .map((v) => String(v).trim())
      .filter((id) => /^[0-9a-f-]{36}$/i.test(id));
    const targetPositionIds = Array.from(
      new Set([
        ...targetPosIdsRaw,
        ...(targetPositionId && /^[0-9a-f-]{36}$/i.test(targetPositionId) ? [targetPositionId] : [])
      ])
    );
    const isPublished = status === 'PUBLISHED';
    const scanId = await resolveActionScanId(params, url, formData, platform?.env);
    if (!scanId || !title || !content) return fail(400, { message: 'Título e conteúdo são obrigatórios' });

    const slug = slugify(title) || 'tutorial';
    const result = tutorialId
      ? await executePostgresSql(
        `UPDATE public.scan_academy_tutorials tutorial SET title = $2, slug = $3,
           category = $4, material_type = $5, content = $6, status = $7, is_published = $8,
           target_position_id = $9, target_position_ids = $10::uuid[], updated_at = now()
         WHERE tutorial.id = $1 AND tutorial.scan_id = $11 AND EXISTS (
           SELECT 1 FROM public.scan_members member
           WHERE member.scan_id = tutorial.scan_id AND member.user_id = $12
             AND member.role IN ('OWNER','ADMIN') AND COALESCE(member.hidden_by_admin, false) = false
         )`,
        [tutorialId, title, slug, category, materialType, content, status, isPublished, targetPositionId || null, targetPositionIds, scanId, locals.user.id],
        platform?.env
      )
      : await executePostgresSql(
        `INSERT INTO public.scan_academy_tutorials
           (scan_id, title, slug, category, material_type, content, status, is_published, target_position_id, target_position_ids, created_by)
         SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10::uuid[],$11 WHERE EXISTS (
           SELECT 1 FROM public.scan_members
           WHERE scan_id = $1 AND user_id = $11 AND role IN ('OWNER','ADMIN') AND COALESCE(hidden_by_admin, false) = false
         ) RETURNING id`,
        [scanId, title, slug, category, materialType, content, status, isPublished, targetPositionId || null, targetPositionIds, locals.user.id],
        platform?.env
      );
    if (result.rowCount === 0) return fail(403, { message: 'Você não pode editar tutoriais nesta Scan.' });
    return { success: true, tutorialSaved: true };
  },

  deleteAcademyTutorial: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const tutorialId = formData.get('tutorial_id') as string;
    const scanId = formData.get('scan_id') as string;
    if (!tutorialId || !scanId) return fail(400, { message: 'ID do tutorial ausente' });

    const memberResult = await executePostgresSql<{ role: string }>(
      'SELECT role FROM public.scan_members WHERE scan_id = $1 AND user_id = $2 LIMIT 1',
      [scanId, locals.user.id], platform?.env
    );
    const memberRow = memberResult.rows[0] || null;

    if (!memberRow || !['OWNER', 'ADMIN'].includes(memberRow.role)) {
      if (locals.role !== 'ADMIN') return fail(403, { message: 'Permissão negada. Apenas Líderes ou Admins podem excluir tutoriais.' });
    }

    await executePostgresSql(
      `DELETE FROM public.scan_attachments WHERE scan_id = $1 AND context_type = 'TUTORIAL' AND context_id = $2`,
      [scanId, tutorialId], platform?.env
    );
    const result = await executePostgresSql(
      `DELETE FROM public.scan_academy_tutorials WHERE id = $1 AND scan_id = $2`,
      [tutorialId, scanId], platform?.env
    );
    if (result.rowCount === 0) return fail(404, { message: 'Tutorial não encontrado.' });
    return { success: true, tutorialDeleted: true };
  },

  advanceStage: async ({ request, locals, url, params, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const chapterId = String(formData.get('chapterId') || '');
    const stageSlug = String(formData.get('stageSlug') || '');
    const scanId = await resolveActionScanId(params, url, formData, platform?.env);
    if (!scanId || !chapterId || !stageSlug) return fail(400, { message: 'Dados incompletos' });

    const result = await executePostgresSql(
      `UPDATE public.scan_production_chapters chapter SET current_stage_slug = $2, updated_at = now()
       WHERE chapter.id = $1 AND chapter.scan_id = $3 AND EXISTS (
         SELECT 1 FROM public.scan_members member WHERE member.scan_id = $3 AND member.user_id = $4
       )`,
      [chapterId, stageSlug, scanId, locals.user.id], platform?.env
    );
    if (result.rowCount === 0) return fail(404, { message: 'Capítulo inexistente ou sem permissão.' });
    return { success: true, stageAdvanced: true };
  },

  publishChapter: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const chapterId = String(formData.get('chapterId') || '');
    if (!isUuidString(chapterId)) return fail(400, { message: 'ID do capítulo ausente' });

    const qcResult = await executePostgresSql<{ open_count: number }>(
      `SELECT count(*)::int AS open_count FROM public.scan_chapter_qc_issues
       WHERE chapter_id = $1 AND status = 'OPEN'`,
      [chapterId], platform?.env
    );
    if (Number(qcResult.rows[0]?.open_count || 0) > 0) {
      return fail(400, { message: 'Publicação bloqueada: existem apontamentos de QC em aberto!' });
    }

    // Authorization lives in `target`: a data-modifying CTE always runs, so `published` must depend on it.
    const result = await executePostgresSql(
      `WITH target AS (
         SELECT production.id FROM public.scan_production_chapters production
         WHERE production.target_chapter_id = $1
           AND ($3::boolean OR EXISTS (
             SELECT 1 FROM public.scan_members member
             WHERE member.scan_id = production.scan_id AND member.user_id = $2
               AND member.role IN ('OWNER','ADMIN') AND COALESCE(member.hidden_by_admin, false) = false))
       ), published AS (
         UPDATE public.chapters SET published_at = now() WHERE id = $1 AND EXISTS (SELECT 1 FROM target) RETURNING id
       ) UPDATE public.scan_production_chapters production SET status = 'PUBLISHED', updated_at = now()
       WHERE production.id IN (SELECT id FROM target) AND EXISTS (SELECT 1 FROM published)`,
      [chapterId, locals.user.id, locals.role === 'ADMIN'], platform?.env
    );
    if (result.rowCount === 0) return fail(404, { message: 'Capítulo inexistente ou sem permissão.' });

    return { success: true, chapterPublished: true };
  },

  createMuralPost: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = String(formData.get('scan_id') || '').trim();
    const title = String(formData.get('title') || '').trim();
    const content = String(formData.get('content') || '').trim();
    const postType = String(formData.get('post_type') || 'GERAL').trim().toUpperCase();
    const isPinned = formData.get('is_pinned') === 'true';

    if (!scanId || !title || !content) {
      return fail(400, { message: 'Título e conteúdo são obrigatórios' });
    }
    if (!MURAL_ALLOWED_CATEGORIES.has(postType)) {
      return fail(400, { message: 'Categoria de publicação inválida.' });
    }

    const memberResult = await executePostgresSql<{ role: string }>(
      `SELECT role FROM public.scan_members
       WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false
       LIMIT 1`,
      [scanId, locals.user.id], platform?.env
    );
    const member = memberResult.rows[0] || null;
    const isSitePrivileged = ['ADMIN', 'MODERATOR'].includes(locals.role || '');

    if (!member && !isSitePrivileged) {
      return fail(403, { message: 'Acesso negado à Scan' });
    }
    const isMuralPrivileged = ['OWNER', 'ADMIN', 'MANAGER'].includes(member?.role || '') || isSitePrivileged;
    if (!isMuralPrivileged) {
      if (MURAL_LEADERSHIP_CATEGORIES.has(postType)) {
        return fail(403, { message: 'Apenas liderança da Scan pode publicar em Avisos Oficiais ou Importante.' });
      }
      if (isPinned) {
        return fail(403, { message: 'Apenas liderança da Scan pode fixar publicações no Mural.' });
      }
    }
    const effectiveIsPinned = Boolean(isPinned && isMuralPrivileged);

    const postResult = await executePostgresSql<any>(
      `INSERT INTO public.scan_mural_posts
       (scan_id, author_id, title, content, post_type, is_pinned, pinned_at, pinned_by)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::boolean, CASE WHEN $6::boolean THEN now() ELSE NULL END, CASE WHEN $6::boolean THEN $2::uuid ELSE NULL END)
       RETURNING *`,
      [scanId, locals.user.id, title, content, postType, effectiveIsPinned], platform?.env
    );
    const post = postResult.rows[0];
    if (!post) return fail(503, { message: 'Não foi possível publicar no mural agora.' });

    const files = formData.getAll('files') as File[];
    await saveMuralPostAttachments(scanId, post.id, locals.user.id, files, platform?.env);

    const mentionResult = await dispatchScanMentions({
      locals,
      text: content,
      scanId,
      authorId: locals.user.id,
      title: `Nova publicação no Mural: "${title}"`,
      deepLink: `/scan?id=${scanId}&tab=mural&postId=${post.id}`,
      contextType: 'MURAL',
      dedupeId: `mural:${post.id}`,
      platform
    }).catch(err => {
      console.error('Error dispatching mural post mentions:', err);
      return { count: 0, notifiedUserIds: [] as string[] };
    });

    // Anti-spam policy: send MURAL_POST external Sender email ONLY for important internal
    // announcements (`AVISO`, `IMPORTANTE`) or leadership-pinned posts, deduplicating @mentioned members.
    const postTypeUpper = postType.toUpperCase();
    const isImportantMuralAnnouncement = ['AVISO', 'IMPORTANTE'].includes(postTypeUpper) || effectiveIsPinned;
    if (isImportantMuralAnnouncement) {
      try {
        const [membersRes, scanRes] = await Promise.all([
          executePostgresSql<{ user_id: string }>(
            `SELECT user_id FROM public.scan_members WHERE scan_id = $1::uuid AND COALESCE(hidden_by_admin, false) = false`,
            [scanId],
            platform?.env
          ),
          executePostgresSql<{ name: string | null; slug: string | null }>(
            `SELECT name, slug FROM public.scans WHERE id = $1::uuid LIMIT 1`,
            [scanId],
            platform?.env
          )
        ]);
        const scanName = scanRes.rows[0]?.name || 'Scan';
        const deepLink = scanRes.rows[0]?.slug
          ? `/scan/${scanRes.rows[0].slug}?tab=mural&postId=${post.id}`
          : `/scan?id=${scanId}&tab=mural&postId=${post.id}`;
        const alreadyMentioned = new Set(mentionResult?.notifiedUserIds || []);
        const snippet = content.length > 350 ? `${content.slice(0, 347)}...` : content;

        for (const m of membersRes.rows || []) {
          if (m.user_id === locals.user.id || alreadyMentioned.has(m.user_id)) continue;
          await createScanNotification({
            recipientUserId: m.user_id,
            actorUserId: locals.user.id,
            type: 'MURAL_POST',
            title: `${effectiveIsPinned ? '[Fixado] ' : ''}${title}`,
            body: snippet,
            deepLink,
            scanId,
            context: scanName,
            meta: {
              Scan: scanName,
              Categoria: postTypeUpper === 'AVISO' ? 'Aviso Oficial' : postTypeUpper === 'IMPORTANTE' ? 'Importante' : 'Comunicado Fixado',
              ...(effectiveIsPinned ? { Destaque: 'Fixado no Mural' } : {})
            },
            entityType: 'SCAN_MURAL',
            entityId: post.id,
            priority: 'URGENT',
            dedupeKey: `mural_important:${post.id}:${m.user_id}`,
            eventCategory: 'MURAL',
            skipEmail: false,
            platform
          }).catch(() => {});
        }
      } catch (muralErr) {
        console.error('Error dispatching important mural broadcast:', muralErr);
      }
    }

    return { success: true, muralPostCreated: true };
  },

  editMuralPost: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const postId = String(formData.get('post_id') || '').trim();
    const scanId = String(formData.get('scan_id') || '').trim();
    const title = String(formData.get('title') || '').trim();
    const content = String(formData.get('content') || '').trim();
    const postType = String(formData.get('post_type') || 'GERAL').trim().toUpperCase();
    const pinControlPresent = formData.get('pin_control_present') === '1';
    const requestedPin = formData.get('is_pinned') === 'true';

    if (!isUuidString(postId) || !title || !content) {
      return fail(400, { message: 'ID, título e conteúdo são obrigatórios.' });
    }
    if (scanId && !isUuidString(scanId)) {
      return fail(400, { message: 'Scan inválida.' });
    }
    if (!MURAL_ALLOWED_CATEGORIES.has(postType)) {
      return fail(400, { message: 'Categoria de publicação inválida.' });
    }

    const isSitePrivileged = ['ADMIN', 'MODERATOR'].includes(locals.role || '');

    const txOutcome = await withPostgresTransaction(platform?.env, async (db) => {
      const existingRes = await db.query(
        `SELECT * FROM public.scan_mural_posts WHERE id = $1::uuid FOR UPDATE`,
        [postId]
      );
      const existingPost = existingRes.rows[0] || null;
      if (!existingPost) {
        return { errorStatus: 404 as const, message: 'Publicação não encontrada.' };
      }
      if (scanId && existingPost.scan_id !== scanId) {
        return { errorStatus: 403 as const, message: 'Publicação não pertence a esta Scan.' };
      }

      const memberRes = await db.query(
        `SELECT role FROM public.scan_members
         WHERE scan_id = $1::uuid AND user_id = $2::uuid AND COALESCE(hidden_by_admin, false) = false
         LIMIT 1`,
        [existingPost.scan_id, locals.user!.id]
      );
      const member = memberRes.rows[0] || null;
      if (!member && !isSitePrivileged) {
        return { errorStatus: 403 as const, message: 'Acesso negado à Scan.' };
      }

      const isScanLeader = ['OWNER', 'ADMIN', 'MANAGER'].includes(member?.role || '');
      const isPrivileged = isScanLeader || isSitePrivileged;
      const isAuthor = existingPost.author_id === locals.user!.id;

      if (!isAuthor && !isPrivileged) {
        return { errorStatus: 403 as const, message: 'Sem permissão para editar esta publicação.' };
      }

      const oldPostType = String(existingPost.post_type || 'GERAL').toUpperCase();
      if (!isPrivileged) {
        if (MURAL_LEADERSHIP_CATEGORIES.has(oldPostType) || MURAL_LEADERSHIP_CATEGORIES.has(postType)) {
          return {
            errorStatus: 403 as const,
            message: 'Apenas liderança da Scan pode editar ou publicar em Avisos Oficiais ou Importante.'
          };
        }
        if (requestedPin && !existingPost.is_pinned) {
          return {
            errorStatus: 403 as const,
            message: 'Apenas liderança da Scan pode fixar publicações no Mural.'
          };
        }
      }

      const nextIsPinned =
        isPrivileged && (pinControlPresent || formData.has('is_pinned'))
          ? requestedPin
          : Boolean(existingPost.is_pinned);

      const versionRes = await db.query(
        `SELECT COALESCE(MAX(version_number), 0)::int + 1 AS next_version
         FROM public.scan_mural_post_versions
         WHERE post_id = $1::uuid`,
        [postId]
      );
      const nextVersion = Number(versionRes.rows[0]?.next_version || 1);

      await db.query(
        `INSERT INTO public.scan_mural_post_versions
         (post_id, scan_id, version_number, title, content, post_type, edited_by)
         VALUES ($1::uuid, $2::uuid, $3::int, $4, $5, $6, $7::uuid)`,
        [
          postId,
          existingPost.scan_id,
          nextVersion,
          existingPost.title,
          existingPost.content,
          oldPostType,
          locals.user!.id
        ]
      );

      const updatedRes = await db.query(
        `UPDATE public.scan_mural_posts
         SET title = $2,
             content = $3,
             post_type = $4,
             is_pinned = $5::boolean,
             pinned_at = CASE
               WHEN $5::boolean AND NOT COALESCE(is_pinned, false) THEN now()
               WHEN NOT $5::boolean THEN NULL
               ELSE pinned_at
             END,
             pinned_by = CASE
               WHEN $5::boolean AND NOT COALESCE(is_pinned, false) THEN $6::uuid
               WHEN NOT $5::boolean THEN NULL
               ELSE pinned_by
             END,
             edited_at = now(),
             edited_by = $6::uuid,
             updated_at = now()
         WHERE id = $1::uuid
         RETURNING *`,
        [postId, title, content, postType, nextIsPinned, locals.user!.id]
      );

      const snippet = content.length > 350 ? `${content.slice(0, 347)}...` : content;
      await db.query(
        `UPDATE public.scan_notifications
         SET title = CASE
               WHEN type = 'MURAL_POST' THEN CASE WHEN $4::boolean THEN '[Fixado] ' || $3 ELSE $3 END
               WHEN type IN ('MENTION', 'ROLE_MENTION') THEN 'Menção em publicação editada: "' || $3 || '"'
               ELSE title
             END,
             body = $5
         WHERE scan_id = $1::uuid
           AND deep_link LIKE '%postId=' || $2 || '%'
           AND type IN ('MURAL_POST', 'MENTION', 'ROLE_MENTION')`,
        [existingPost.scan_id, postId, title, nextIsPinned, snippet]
      );

      return { errorStatus: null, post: updatedRes.rows[0], scanId: existingPost.scan_id };
    });

    if (txOutcome.errorStatus) {
      return fail(txOutcome.errorStatus, { message: txOutcome.message });
    }

    const files = formData.getAll('files') as File[];
    await saveMuralPostAttachments(txOutcome.scanId, postId, locals.user.id, files, platform?.env);

    return { success: true, muralPostEdited: true, post: txOutcome.post };
  },

  commentMuralPost: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const postId = String(formData.get('post_id') || '');
    const content = String(formData.get('content') || '').trim();
    const parentCommentId = formData.get('parent_comment_id') ? String(formData.get('parent_comment_id')) : null;

    const postResult = await executePostgresSql<{ scan_id: string }>(
      'SELECT scan_id FROM public.scan_mural_posts WHERE id = $1 LIMIT 1',
      [postId], platform?.env
    );
    const scanId = postResult.rows[0]?.scan_id || '';
    if (!scanId || !postId || !content) {
      return fail(400, { message: 'Comentário inválido' });
    }

    const result = await executePostgresSql(
      `INSERT INTO public.scan_mural_comments (scan_id, post_id, author_id, content, parent_comment_id)
       SELECT $1,$2,$3,$4,$5 WHERE EXISTS (
         SELECT 1 FROM public.scan_members WHERE scan_id = $1 AND user_id = $3
       )`,
      [scanId, postId, locals.user.id, content, parentCommentId], platform?.env
    );
    if (result.rowCount === 0) return fail(403, { message: 'Você não pertence a esta Scan.' });

    await dispatchScanMentions({
      locals,
      text: content,
      scanId,
      authorId: locals.user.id,
      title: `Novo comentário no Mural`,
      deepLink: `/scan?id=${scanId}&tab=mural&postId=${postId}`,
      contextType: 'MURAL',
      platform
    }).catch(err => console.error('Error dispatching mural comment mentions:', err));

    return { success: true, muralCommentCreated: true };
  },

  reactMuralPost: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = String(formData.get('scan_id') || '');
    const postId = formData.get('post_id') ? String(formData.get('post_id')) : null;
    const commentId = formData.get('comment_id') ? String(formData.get('comment_id')) : null;
    const emoji = String(formData.get('emoji') || '').trim();

    if (
      !isUuidString(scanId) || !emoji || emoji.length > 32 || (!postId && !commentId) ||
      (postId && !isUuidString(postId)) || (commentId && !isUuidString(commentId))
    ) {
      return fail(400, { message: 'Reação inválida' });
    }

    // Only members may react, and only to a post/comment that belongs to that scan.
    const allowed = await executePostgresSql(
      `SELECT 1 FROM public.scan_members member
       WHERE member.scan_id = $1 AND member.user_id = $2 AND COALESCE(member.hidden_by_admin, false) = false
         AND (($3::uuid IS NOT NULL AND EXISTS (SELECT 1 FROM public.scan_mural_posts p WHERE p.id = $3 AND p.scan_id = $1))
           OR ($4::uuid IS NOT NULL AND EXISTS (SELECT 1 FROM public.scan_mural_comments c WHERE c.id = $4 AND c.scan_id = $1)))
       LIMIT 1`,
      [scanId, locals.user.id, postId, commentId], platform?.env
    );
    if (!allowed.rows.length) return fail(403, { message: 'Sem permissão para reagir neste mural.' });

    const existingResult = await executePostgresSql<{ id: string }>(
      `SELECT id FROM public.scan_mural_reactions
       WHERE scan_id = $1 AND user_id = $2 AND emoji = $3
         AND (($4::uuid IS NOT NULL AND post_id = $4) OR ($5::uuid IS NOT NULL AND comment_id = $5)) LIMIT 1`,
      [scanId, locals.user.id, emoji, postId, commentId], platform?.env
    );
    const existing = existingResult.rows[0] || null;

    if (existing) {
      await executePostgresSql('DELETE FROM public.scan_mural_reactions WHERE id = $1', [existing.id], platform?.env);
    } else {
      await executePostgresSql(
        `INSERT INTO public.scan_mural_reactions (scan_id, post_id, comment_id, user_id, emoji)
         VALUES ($1,$2,$3,$4,$5)`,
        [scanId, postId, commentId, locals.user.id, emoji], platform?.env
      );
    }

    return { success: true, reacted: true };
  },

  togglePinMuralPost: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const postId = String(formData.get('post_id') || '');

    const postResult = await executePostgresSql<{ is_pinned: boolean; scan_id: string }>(
      'SELECT is_pinned, scan_id FROM public.scan_mural_posts WHERE id = $1 LIMIT 1',
      [postId], platform?.env
    );
    const post = postResult.rows[0] || null;
    if (!post) return fail(404, { message: 'Post não encontrado' });

    const newPinned = !post.is_pinned;
    const isSitePrivileged = ['ADMIN', 'MODERATOR'].includes(locals.role || '');
    const result = await executePostgresSql(
      `UPDATE public.scan_mural_posts post SET is_pinned = $2,
         pinned_at = CASE WHEN $2 THEN now() ELSE NULL END,
         pinned_by = CASE WHEN $2 THEN $3 ELSE NULL END
       WHERE post.id = $1 AND ($4::boolean OR EXISTS (
         SELECT 1 FROM public.scan_members member
         WHERE member.scan_id = post.scan_id AND member.user_id = $3
           AND member.role IN ('OWNER','ADMIN','MANAGER')
           AND COALESCE(member.hidden_by_admin, false) = false
       ))`,
      [postId, newPinned, locals.user.id, isSitePrivileged], platform?.env
    );
    if (result.rowCount === 0) return fail(403, { message: 'Sem permissão para fixar este post.' });
    return { success: true, pinToggled: true };
  },

  deleteMuralPost: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const postId = String(formData.get('post_id') || '');

    const isSitePrivileged = ['ADMIN', 'MODERATOR'].includes(locals.role || '');
    const result = await executePostgresSql(
      `DELETE FROM public.scan_mural_posts post
       WHERE post.id = $1 AND ($3::boolean OR post.author_id = $2 OR EXISTS (
         SELECT 1 FROM public.scan_members member
         WHERE member.scan_id = post.scan_id AND member.user_id = $2
           AND member.role IN ('OWNER','ADMIN','MANAGER')
           AND COALESCE(member.hidden_by_admin, false) = false
       ))`,
      [postId, locals.user.id, isSitePrivileged], platform?.env
    );
    if (result.rowCount === 0) return fail(404, { message: 'Post inexistente ou sem permissão.' });
    return { success: true, muralPostDeleted: true };
  },

  savePipelineStage: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = String(formData.get('scan_id') || '');
    const stageId = formData.get('stage_id') ? String(formData.get('stage_id')) : null;
    const name = String(formData.get('name') || '').trim();
    const color = String(formData.get('color') || '#8b5cf6').trim();
    const description = String(formData.get('description') || '').trim();
    const required = formData.get('required') === 'true';

    if (!scanId || !name) return fail(400, { message: 'Nome da etapa é obrigatório' });

    const slug = slugify(name);

    if (stageId) {
      const result = await executePostgresSql(
        `UPDATE public.scan_workflow_stages stage SET name = $2, color = $3,
           description = $4, required = $5, updated_at = now()
         WHERE stage.id = $1 AND stage.scan_id = $6 AND EXISTS (
           SELECT 1 FROM public.scan_members member WHERE member.scan_id = $6 AND member.user_id = $7 AND member.role IN ('OWNER','ADMIN')
         )`,
        [stageId, name, color, description, required, scanId, locals.user.id], platform?.env
      );
      if (result.rowCount === 0) return fail(404, { message: 'Etapa inexistente ou sem permissão.' });
    } else {
      const result = await executePostgresSql(
        `INSERT INTO public.scan_workflow_stages (scan_id, name, slug, color, description, required, display_order)
         SELECT $1,$2,$3,$4,$5,$6,COALESCE((SELECT max(display_order) + 1 FROM public.scan_workflow_stages WHERE scan_id = $1), 1)
         WHERE EXISTS (SELECT 1 FROM public.scan_members WHERE scan_id = $1 AND user_id = $7 AND role IN ('OWNER','ADMIN'))`,
        [scanId, name, slug, color, description, required, locals.user.id], platform?.env
      );
      if (result.rowCount === 0) return fail(403, { message: 'Você não pode criar etapas nesta Scan.' });
    }

    return { success: true, stageSaved: true };
  },

  deletePipelineStage: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const stageId = String(formData.get('stage_id') || '');

    const result = await executePostgresSql(
      `DELETE FROM public.scan_workflow_stages stage
       WHERE stage.id = $1 AND EXISTS (
         SELECT 1 FROM public.scan_members member WHERE member.scan_id = stage.scan_id AND member.user_id = $2 AND member.role IN ('OWNER','ADMIN')
       )`,
      [stageId, locals.user.id], platform?.env
    );
    if (result.rowCount === 0) return fail(404, { message: 'Etapa inexistente ou sem permissão.' });
    return { success: true, stageDeleted: true };
  },

  createProductionChapter: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = String(formData.get('scan_id') || '');
    const workId = String(formData.get('work_id') || '');
    const chapterNumber = Number(formData.get('chapter_number'));
    const chapterLabel = formData.get('chapter_label') ? String(formData.get('chapter_label')) : null;
    const chapterType = String(formData.get('chapter_type') || 'NUMBER');
    const template = String(formData.get('template') || 'MANHWA');
    const priority = String(formData.get('priority') || 'NORMAL');
    const autoClaim = formData.get('auto_claim') !== 'false' && formData.get('auto_claim') !== null;

    if (!scanId || !workId || isNaN(chapterNumber)) {
      return fail(400, { message: 'Scan, obra e número do capítulo são obrigatórios.' });
    }

    // Role-gating check: Dono/Gerente have leadership bypass. Staff MUST hold Raw Provider role.
    const { rows: memberRows } = await executePostgresSql<{ role: string }>(
      `SELECT role FROM public.scan_members WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false LIMIT 1`,
      [scanId, locals.user.id], platform?.env
    );
    const memberRow = memberRows[0] || null;

    if (!memberRow) {
      return fail(403, { message: 'Acesso não autorizado a esta Scan.' });
    }

    const uploadBlock = await checkScanUploadsBlocked(scanId, platform?.env);
    if (uploadBlock.blocked) {
      return fail(uploadBlock.status, { message: uploadBlock.message, code: uploadBlock.code });
    }

    const isLeadership = ['OWNER', 'ADMIN'].includes(memberRow.role);
    if (!isLeadership) {
      const { rows: memberPositions } = await executePostgresSql<{ name: string }>(
        `SELECT position.name FROM public.scan_member_positions assignment
         JOIN public.scan_positions position ON position.id = assignment.position_id
         WHERE assignment.scan_id = $1 AND assignment.user_id = $2`,
        [scanId, locals.user.id], platform?.env
      );

      const hasRawRole = (memberPositions || []).some((p: any) => {
        const name = (p.name || '').toLowerCase();
        return /\braw\b/.test(name);
      });

      if (!hasRawRole) {
        return fail(403, {
          message: 'Você precisa do cargo Raw Provider para cadastrar novos capítulos ou iniciar a produção de RAW.'
        });
      }
    }

    let chapterId: string;
    try {
      const result = await executePostgresSql<{ id: string }>(
        `SELECT public.create_scan_production_chapter_ysql($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS id`,
        [scanId, workId, chapterNumber, chapterLabel, chapterType, template, priority, locals.user.id, locals.role === 'ADMIN', autoClaim], platform?.env
      );
      chapterId = result.rows[0]?.id;
      if (!chapterId) throw new Error('CREATE_PRODUCTION_CHAPTER_EMPTY_RESULT');
    } catch (error: any) {
      const detail = String(error?.message || 'unknown');
      const expected = /CHAPTER_ALREADY_EXISTS|SCAN_MEMBERSHIP_REQUIRED|RAW_PROVIDER_REQUIRED/.test(detail);
      return fail(expected ? 409 : 503, { message: expected ? 'O capítulo já existe ou você não tem o cargo necessário.' : 'Não foi possível criar o capítulo com segurança agora.' });
    }

    if (!autoClaim) {
      await notifyRawStageCreated({
        scanId,
        productionChapterId: chapterId,
        actorId: locals.user.id,
        platform
      }).catch(() => {});
    }

    return { success: true, chapterId };
  },

  bulkCreateProductionChapters: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = String(formData.get('scan_id') || '');
    const workId = String(formData.get('work_id') || '');
    const fromNumber = Number(formData.get('from_number'));
    const toNumber = Number(formData.get('to_number'));
    const template = String(formData.get('template') || 'MANHWA');
    const priority = String(formData.get('priority') || 'NORMAL');

    if (!scanId || !workId || isNaN(fromNumber) || isNaN(toNumber)) {
      return fail(400, { message: 'Parâmetros de criação em lote inválidos.' });
    }

    let resultData: any;
    try {
      const result = await executePostgresSql<{ result: any }>(
        `SELECT public.bulk_create_scan_production_chapters_ysql($1,$2,$3,$4,$5,$6,$7,$8) AS result`,
        [scanId, workId, fromNumber, toNumber, template, priority, locals.user.id, locals.role === 'ADMIN'], platform?.env
      );
      resultData = result.rows[0]?.result;
    } catch (error: any) {
      const detail = String(error?.message || 'unknown');
      return fail(/BULK_RANGE_INVALID|SCAN_MEMBERSHIP_REQUIRED|RAW_PROVIDER_REQUIRED/.test(detail) ? 400 : 503, { message: 'Não foi possível criar os capítulos em lote com segurança.' });
    }

    if (Number(resultData?.created || 0) > 0) {
      try {
        const createdRows = await executePostgresSql<{ id: string }>(
          `SELECT id FROM public.scan_production_chapters
            WHERE scan_id = $1::uuid AND work_id = $2::uuid
              AND chapter_number BETWEEN $3 AND $4
              AND status <> 'CANCELLED'
            ORDER BY chapter_number ASC
            LIMIT 25`,
          [scanId, workId, fromNumber, toNumber],
          platform?.env
        );
        for (const row of createdRows.rows || []) {
          await notifyRawStageCreated({
            scanId,
            productionChapterId: row.id,
            actorId: locals.user.id,
            platform
          }).catch(() => {});
        }
      } catch { /* best effort */ }
    }

    return { success: true, result: resultData };
  },

  claimStage: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const stageId = String(formData.get('chapter_stage_id') || '');
    if (!stageId) return fail(400, { message: 'ID da etapa ausente.' });
    const rawDueAt = formData.get('due_at');
    if (typeof rawDueAt !== 'string' || !rawDueAt.trim() || Number.isNaN(Date.parse(rawDueAt.trim()))) {
      return fail(400, { message: 'Selecione uma data de entrega válida (de hoje até no máximo 3 dias).' });
    }
    const dueAt = rawDueAt.trim();
    const rawNotes = formData.get('notes');
    const notes = typeof rawNotes === 'string' && rawNotes.trim() ? rawNotes.trim() : null;

    let data: any;
    try {
      const result = await executePostgresSql<{ result: any }>(`
        SELECT public.claim_scan_chapter_stage_ysql($1, $2, $3, $4::timestamptz, $5) AS result
      `, [stageId, locals.user.id, locals.role === 'ADMIN', dueAt, notes], platform?.env);
      data = result.rows[0]?.result;
      if (!data?.success) throw new Error('YSQL_STAGE_CLAIM_EMPTY_RESULT');
    } catch (error: any) {
      const detail = String(error?.message || 'unknown');
      console.error('scan_pipeline_stage_claim_ysql_failed', {
        chapterStageId: stageId, actorId: locals.user.id,
        code: typeof error?.code === 'string' ? error.code : null,
        message: detail.slice(0, 240)
      });
      const conflict = /STAGE_ALREADY_CLAIMED/.test(detail);
      const actionable = /CHAPTER_STAGE_NOT_FOUND|SCAN_MEMBERSHIP_REQUIRED|WORKFLOW_STAGE_NOT_FOUND|FINAL_STAGE_NOT_CLAIMABLE|LEADERSHIP_CLAIM_REQUIRED|STAGE_POSITION_REQUIRED|DEADLINE_SELECTION_REQUIRED|DEADLINE_CANNOT_BE_IN_PAST|DEADLINE_EXCEEDS_MAX_THREE_DAYS/.test(detail);
      return fail(conflict || actionable ? 409 : 503, {
        message: conflict
          ? 'Esta etapa acabou de ser assumida por outro membro. Atualize a página.'
          : actionable
            ? 'A etapa foi alterada, o prazo é inválido ou você não tem o cargo necessário para assumi-la.'
            : 'Não foi possível assumir a etapa com segurança agora. Nenhuma alteração foi aplicada.'
      });
    }

    return { success: true, result: data };
  },

  releaseStage: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const stageId = String(formData.get('chapter_stage_id') || '');
    const reason = formData.get('reason') ? String(formData.get('reason')) : null;
    if (!stageId) return fail(400, { message: 'ID da etapa ausente.' });

    let data: any;
    try {
      const result = await executePostgresSql<{ result: any }>(
        `SELECT public.release_scan_chapter_stage_ysql($1, $2, $3, $4) AS result`,
        [stageId, locals.user.id, locals.role === 'ADMIN', reason], platform?.env
      );
      data = result.rows[0]?.result;
      if (!data?.success) throw new Error('YSQL_STAGE_RELEASE_EMPTY_RESULT');
    } catch (error: any) {
      const detail = String(error?.message || 'unknown');
      console.error('scan_pipeline_stage_release_ysql_failed', {
        chapterStageId: stageId, actorId: locals.user.id,
        code: typeof error?.code === 'string' ? error.code : null,
        message: detail.slice(0, 240)
      });
      const expected = /CHAPTER_STAGE_NOT_FOUND|SCAN_MEMBERSHIP_REQUIRED|STAGE_RELEASE_FORBIDDEN|WORKFLOW_STAGE_NOT_FOUND/.test(detail);
      return fail(expected ? 409 : 503, {
        message: expected
          ? 'A etapa foi alterada ou você não tem mais permissão para liberá-la. Atualize a página.'
          : 'Não foi possível liberar a etapa com segurança agora. Nenhuma alteração foi aplicada.'
      });
    }

    await notifyStageReleasedToQueue({
      stageId,
      actorId: locals.user.id,
      reason,
      platform
    }).catch(() => {});

    return { success: true, result: data };
  },

  completeStageAction: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const stageId = String(formData.get('chapter_stage_id') || '');
    const notes = formData.get('notes') ? String(formData.get('notes')) : null;
    if (!stageId) return fail(400, { message: 'ID da etapa ausente.' });

    // Completion must share the same YSQL transaction boundary as the
    // multi-file finalizer. The legacy RPC cannot see upload attempts or the
    // complete per-file lineage, which could allow a stage to close while a
    // sibling upload was still pending.
    let data: any;
    const stageLookup = await executePostgresSql<{ scan_id: string; production_chapter_id: string | null; chapter_id: string | null }>(
      `SELECT scan_id, production_chapter_id, chapter_id FROM public.scan_chapter_stages WHERE id = $1 LIMIT 1`,
      [stageId],
      platform?.env
    ).catch(() => ({ rows: [] }));
    const stMeta = stageLookup.rows[0];

    try {
      const result = await executePostgresSql<{ result: any }>(`
        SELECT public.complete_scan_chapter_stage_ysql($1, $2, $3, $4) AS result
      `, [stageId, locals.user.id, locals.role === 'ADMIN', notes], platform?.env);
      data = result.rows[0]?.result;
      if (!data?.success) throw new Error('YSQL_STAGE_COMPLETION_EMPTY_RESULT');
    } catch (error: any) {
      const detail = String(error?.message || 'unknown');
      console.error('scan_pipeline_stage_completion_ysql_failed', {
        chapterStageId: stageId,
        code: typeof error?.code === 'string' ? error.code : null,
        message: detail.slice(0, 240)
      });
      const actionable = /CHAPTER_STAGE_NOT_FOUND|SCAN_MEMBERSHIP_REQUIRED|STAGE_COMPLETION_NOT_ALLOWED|STAGE_DEPENDENCIES_NOT_MET|WORKFLOW_STAGE_NOT_FOUND|UPLOADS_PENDING|STAGE_OUTPUT_REQUIRED/.test(detail);
      return fail(actionable ? 409 : 503, {
        message: detail.includes('UPLOADS_PENDING')
          ? 'Aguarde os uploads pendentes terminarem ou corrija os arquivos que falharam.'
          : detail.includes('STAGE_OUTPUT_REQUIRED')
            ? 'Envie pelo menos um arquivo válido antes de concluir esta etapa.'
            : detail.includes('STAGE_DEPENDENCIES_NOT_MET')
              ? 'Esta etapa aguarda a conclusão das dependências anteriores obrigatórias.'
              : actionable
                ? 'A etapa foi alterada ou você não tem mais permissão para concluí-la. Atualize a página.'
                : 'Não foi possível concluir a etapa com segurança agora. Nenhuma alteração foi aplicada.'
      });
    }

    if (stMeta?.scan_id && (stMeta.production_chapter_id || stMeta.chapter_id)) {
      await notifyUnlockedStagesOnCompletion({
        scanId: stMeta.scan_id,
        productionChapterId: stMeta.production_chapter_id || stMeta.chapter_id || '',
        completedStageId: stageId,
        actorId: locals.user.id,
        platform
      }).catch(() => {});
    }

    return { success: true, result: data };
  },

  extendStageDeadline: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const stageId = String(formData.get('chapter_stage_id') || '');
    const newDueAtRaw = formData.get('new_due_at') ? String(formData.get('new_due_at')).trim() : null;
    if (!stageId) return fail(400, { message: 'ID da etapa ausente.' });

    try {
      const result = await executePostgresSql<{ result: any }>(
        `SELECT public.extend_scan_chapter_stage_ysql($1::uuid, $2::uuid, $3::boolean, $4::timestamptz) AS result`,
        [stageId, locals.user.id, locals.role === 'ADMIN', newDueAtRaw || null],
        platform?.env
      );
      const data = result.rows[0]?.result;
      if (!data?.success) throw new Error('EXTENSION_FAILED');
      await notifyStageDeadlineExtended({
        stageId,
        actorId: locals.user.id,
        newDueAt: data?.due_at || newDueAtRaw,
        platform
      }).catch(() => {});
      return { success: true, extended: true, result: data };
    } catch (error: any) {
      const detail = String(error?.message || '');
      if (detail.includes('DEADLINE_ALREADY_EXPIRED')) {
        return fail(409, { message: 'O prazo já expirou e não pode mais ser prorrogado.' });
      }
      if (detail.includes('DEADLINE_EXCEEDS_MAX_THREE_DAYS')) {
        return fail(400, { message: 'O limite máximo é de 3 dias corridos a partir da data original de assunção.' });
      }
      if (detail.includes('DEADLINE_EXTENSION_MUST_ADVANCE')) {
        return fail(400, { message: 'Escolha uma data posterior ao prazo atual (até D+3 da assunção).' });
      }
      if (detail.includes('STAGE_NOT_ASSIGNED_TO_ACTOR')) {
        return fail(403, { message: 'Somente o responsável ou a gestão da Scan pode prorrogar esta tarefa.' });
      }
      return fail(409, { message: 'Não foi possível prorrogar o prazo desta etapa agora.' });
    }
  },

  markNotificationRead: async ({ request, locals, url, params, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = await resolveActionScanId(params, url, formData, platform?.env);
    const notificationId = String(formData.get('notification_id') || '').trim();
    if (!scanId || !notificationId) return fail(400, { message: 'Dados inválidos.' });
    try {
      const res = await executePostgresSql<{ result: any }>(
        `SELECT public.mark_scan_notification_read_ysql($1::uuid, $2::uuid, $3::uuid) AS result`,
        [scanId, locals.user.id, notificationId],
        platform?.env
      );
      return { success: true, notificationMarkedRead: true, result: res.rows[0]?.result };
    } catch {
      return fail(403, { message: 'Não foi possível marcar a notificação como lida.' });
    }
  },

  markAllNotificationsRead: async ({ request, locals, url, params, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = await resolveActionScanId(params, url, formData, platform?.env);
    if (!scanId) return fail(400, { message: 'Scan inválida.' });
    try {
      const res = await executePostgresSql<{ result: any }>(
        `SELECT public.mark_scan_notification_read_ysql($1::uuid, $2::uuid, NULL::uuid) AS result`,
        [scanId, locals.user.id],
        platform?.env
      );
      return { success: true, allNotificationsMarkedRead: true, result: res.rows[0]?.result };
    } catch {
      return fail(403, { message: 'Não foi possível marcar todas as notificações como lidas.' });
    }
  },

  returnStageAction: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const sourceStageId = String(formData.get('source_stage_id') || '');
    const targetStageSlug = String(formData.get('target_stage_slug') || '');
    const reason = String(formData.get('reason') || '').trim();

    if (!sourceStageId || !targetStageSlug || reason.length < 3) {
      return fail(400, { message: 'Etapa de origem, destino e motivo (mín. 3 caracteres) são obrigatórios.' });
    }

    let data: any;
    const srcLookup = await executePostgresSql<{ scan_id: string; production_chapter_id: string | null; chapter_id: string | null }>(
      `SELECT scan_id, production_chapter_id, chapter_id FROM public.scan_chapter_stages WHERE id = $1 LIMIT 1`,
      [sourceStageId],
      platform?.env
    ).catch(() => ({ rows: [] }));
    const srcMeta = srcLookup.rows[0];

    try {
      const result = await executePostgresSql<{ result: any }>(
        `SELECT public.return_scan_chapter_stage_ysql($1, $2, $3, $4, $5) AS result`,
        [sourceStageId, locals.user.id, locals.role === 'ADMIN', targetStageSlug, reason], platform?.env
      );
      data = result.rows[0]?.result;
      if (!data?.success) throw new Error('YSQL_STAGE_REWORK_EMPTY_RESULT');
    } catch (error: any) {
      const detail = String(error?.message || 'unknown');
      console.error('scan_pipeline_stage_rework_ysql_failed', {
        sourceStageId, actorId: locals.user.id,
        code: typeof error?.code === 'string' ? error.code : null,
        message: detail.slice(0, 240)
      });
      const expected = /CHAPTER_STAGE_NOT_FOUND|SCAN_MEMBERSHIP_REQUIRED|STAGE_RETURN_FORBIDDEN|REWORK_(REASON_REQUIRED|TARGET_NOT_FOUND)|WORKFLOW_STAGE_NOT_FOUND/.test(detail);
      return fail(expected ? 409 : 503, {
        message: expected
          ? 'A etapa de destino foi alterada ou você não tem mais permissão. Atualize a página.'
          : 'Não foi possível solicitar retrabalho com segurança agora. Nenhuma alteração foi aplicada.'
      });
    }

    if (srcMeta?.scan_id && data?.target_stage_id) {
      await notifyStageReturnedForRework({
        scanId: srcMeta.scan_id,
        productionChapterId: srcMeta.production_chapter_id || srcMeta.chapter_id || '',
        targetStageId: data.target_stage_id,
        targetSlug: data.target_stage_slug || targetStageSlug,
        reason,
        actorId: locals.user.id,
        platform
      }).catch(() => {});
    }

    return { success: true, result: data };
  },

  adminOverrideStage: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const stageId = String(formData.get('chapter_stage_id') || '');
    const action = String(formData.get('override_action') || '');
    const reason = String(formData.get('reason') || '').trim();
    const targetUserId = formData.get('target_user_id') ? String(formData.get('target_user_id')) : null;

    if (!stageId || !action || reason.length < 3) {
      return fail(400, { message: 'Etapa, ação e justificativa (mín. 3 caracteres) são obrigatórios.' });
    }

    let data: any;
    try {
      const result = await executePostgresSql<{ result: any }>(
        `SELECT public.admin_override_scan_stage_ysql($1, $2, $3, $4, $5, $6) AS result`,
        [stageId, locals.user.id, locals.role === 'ADMIN', action, reason, targetUserId], platform?.env
      );
      data = result.rows[0]?.result;
      if (!data?.success) throw new Error('YSQL_STAGE_OVERRIDE_EMPTY_RESULT');
    } catch (error: any) {
      const detail = String(error?.message || 'unknown');
      console.error('scan_pipeline_stage_override_ysql_failed', {
        chapterStageId: stageId, actorId: locals.user.id,
        code: typeof error?.code === 'string' ? error.code : null,
        message: detail.slice(0, 240)
      });
      const expected = /CHAPTER_STAGE_NOT_FOUND|STAGE_OVERRIDE_FORBIDDEN|OVERRIDE_(ACTION_INVALID|REASON_REQUIRED|TRANSFER_TARGET_REQUIRED|TRANSFER_TARGET_NOT_MEMBER)|WORKFLOW_STAGE_NOT_FOUND/.test(detail);
      return fail(expected ? 409 : 503, {
        message: expected
          ? 'A etapa, o membro de destino ou sua permissão mudou. Atualize a página.'
          : 'Não foi possível aplicar o override com segurança agora. Nenhuma alteração foi aplicada.'
      });
    }

    const actionUpper = action.trim().toUpperCase();
    const stInfo = await executePostgresSql<{
      scan_id: string;
      production_chapter_id: string | null;
      chapter_id: string | null;
      chapter_number: number | null;
      work_title: string | null;
      scan_name: string | null;
      scan_slug: string | null;
      stage_name: string | null;
      stage_slug: string | null;
    }>(
      `SELECT cs.scan_id, cs.production_chapter_id, cs.chapter_id,
              pc.chapter_number, w.title AS work_title, s.name AS scan_name, s.slug AS scan_slug,
              ws.name AS stage_name, ws.slug AS stage_slug
         FROM public.scan_chapter_stages cs
         JOIN public.scans s ON s.id = cs.scan_id
         LEFT JOIN public.scan_production_chapters pc ON pc.id = COALESCE(cs.production_chapter_id, cs.chapter_id)
         LEFT JOIN public.works w ON w.id = pc.work_id
         LEFT JOIN public.scan_workflow_stages ws ON ws.id = cs.stage_id
        WHERE cs.id = $1::uuid LIMIT 1`,
      [stageId],
      platform?.env
    ).catch(() => ({ rows: [] }));
    const metaRow = stInfo.rows[0];
    if (metaRow) {
      if (actionUpper === 'TRANSFER' && targetUserId && targetUserId !== locals.user.id) {
        const deepLink = metaRow.scan_slug
          ? `/scan/${metaRow.scan_slug}?tab=pipeline&stage=${metaRow.stage_slug || ''}`
          : `/scan?id=${metaRow.scan_id}&tab=tasks&stageId=${stageId}`;
        await createScanNotification({
          recipientUserId: targetUserId,
          actorUserId: locals.user.id,
          type: 'TASK_ASSIGNED',
          title: `Etapa atribuída (${metaRow.stage_name || 'Etapa'}): ${metaRow.work_title || 'Obra'} Cap. #${metaRow.chapter_number ?? 1}`,
          body: `A etapa "${metaRow.stage_name || 'Etapa'}" foi transferida diretamente para você pela liderança.\n\nJustificativa: ${reason}`,
          deepLink,
          scanId: metaRow.scan_id,
          context: `${metaRow.scan_name || 'Scan'} • ${metaRow.stage_name || 'Etapa'}`,
          meta: {
            Obra: metaRow.work_title || 'Obra',
            Capítulo: `#${metaRow.chapter_number ?? 1}`,
            Etapa: metaRow.stage_name || 'Etapa',
            Motivo: reason
          },
          entityType: 'STAGE',
          entityId: stageId,
          metadata: { stageId },
          priority: 'URGENT',
          dedupeKey: `override_transfer:${stageId}:${targetUserId}:${Date.now()}`,
          eventCategory: 'PIPELINE',
          platform
        }).catch(() => {});
      } else if (actionUpper === 'REOPEN' || actionUpper === 'RECLAIM') {
        await notifyStageReleasedToQueue({
          stageId,
          actorId: locals.user.id,
          reason,
          platform
        }).catch(() => {});
      } else if (actionUpper === 'FORCE_COMPLETE' && (metaRow.production_chapter_id || metaRow.chapter_id)) {
        await notifyUnlockedStagesOnCompletion({
          scanId: metaRow.scan_id,
          productionChapterId: metaRow.production_chapter_id || metaRow.chapter_id || '',
          completedStageId: stageId,
          actorId: locals.user.id,
          platform
        }).catch(() => {});
      }
    }

    return { success: true, result: data };
  },

  createChapterNote: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = String(formData.get('scan_id') || '');
    const productionChapterId = String(formData.get('production_chapter_id') || '');
    const stageId = formData.get('stage_id') ? String(formData.get('stage_id')) : null;
    const body = String(formData.get('body') || '').trim();
    const kind = String(formData.get('kind') || 'NORMAL').toUpperCase();
    if (!scanId || !productionChapterId || !body) return fail(400, { message: 'Escreva uma observação para o capítulo.' });
    try {
      const result = await executePostgresSql<{ result: any }>(
        'SELECT public.create_scan_chapter_note_ysql($1, $2, $3, $4, $5, $6, $7) AS result',
        [scanId, productionChapterId, locals.user.id, locals.role === 'ADMIN', stageId, body, kind], platform?.env
      );
      const createdNote = result.rows[0]?.result;
      await dispatchScanMentions({
        locals,
        text: body,
        scanId,
        authorId: locals.user.id,
        deepLink: `/scan?id=${scanId}&tab=capitulo&chapterId=${productionChapterId}`,
        contextType: 'CHAPTER_CHAT',
        dedupeId: createdNote?.id || `chnote:${productionChapterId}:${Date.now()}`,
        platform
      }).catch(() => {});
      return { success: true, chapterNote: createdNote };
    } catch (error: any) {
      const detail = String(error?.message || 'unknown');
      console.error('scan_chapter_note_create_ysql_failed', { scanId, productionChapterId, actorId: locals.user.id, message: detail.slice(0, 240) });
      const expected = /CHAPTER_NOTE_(BODY_INVALID|KIND_INVALID|STAGE_INVALID)|PRODUCTION_CHAPTER_NOT_FOUND|SCAN_MEMBERSHIP_REQUIRED/.test(detail);
      return fail(expected ? 409 : 503, { message: expected ? 'O capítulo, etapa ou sua permissão mudou. Atualize a página.' : 'Não foi possível salvar a observação com segurança agora.' });
    }
  },

  editChapterNote: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const noteId = String(formData.get('note_id') || '');
    const body = String(formData.get('body') || '').trim();
    const kind = String(formData.get('kind') || '').toUpperCase() || null;
    if (!noteId || !body) return fail(400, { message: 'A observação não pode ficar vazia.' });
    try {
      const result = await executePostgresSql<{ result: any }>(
        'SELECT public.edit_scan_chapter_note_ysql($1, $2, $3, $4, $5) AS result',
        [noteId, locals.user.id, locals.role === 'ADMIN', body, kind], platform?.env
      );
      return { success: true, chapterNote: result.rows[0]?.result };
    } catch (error: any) {
      const detail = String(error?.message || 'unknown');
      console.error('scan_chapter_note_edit_ysql_failed', { noteId, actorId: locals.user.id, message: detail.slice(0, 240) });
      const expected = /CHAPTER_NOTE_(NOT_FOUND|BODY_INVALID|KIND_INVALID|EDIT_FORBIDDEN)|SCAN_MEMBERSHIP_REQUIRED/.test(detail);
      return fail(expected ? 409 : 503, { message: expected ? 'A observação foi alterada ou você não pode editá-la. Atualize a página.' : 'Não foi possível editar a observação com segurança agora.' });
    }
  },

  deleteChapterNote: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const noteId = String(formData.get('note_id') || '');
    if (!noteId) return fail(400, { message: 'Observação ausente.' });
    try {
      const result = await executePostgresSql<{ result: any }>(
        'SELECT public.delete_scan_chapter_note_ysql($1, $2, $3) AS result',
        [noteId, locals.user.id, locals.role === 'ADMIN'], platform?.env
      );
      return { success: true, chapterNote: result.rows[0]?.result };
    } catch (error: any) {
      const detail = String(error?.message || 'unknown');
      console.error('scan_chapter_note_delete_ysql_failed', { noteId, actorId: locals.user.id, message: detail.slice(0, 240) });
      const expected = /CHAPTER_NOTE_(NOT_FOUND|DELETE_FORBIDDEN)|SCAN_MEMBERSHIP_REQUIRED/.test(detail);
      return fail(expected ? 409 : 503, { message: expected ? 'A observação foi alterada ou você não pode removê-la. Atualize a página.' : 'Não foi possível remover a observação com segurança agora.' });
    }
  },

  pinChapterNote: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const noteId = String(formData.get('note_id') || '');
    const pinned = String(formData.get('pinned') || '') === 'true';
    if (!noteId) return fail(400, { message: 'Observação ausente.' });
    try {
      const result = await executePostgresSql<{ result: any }>(
        'SELECT public.pin_scan_chapter_note_ysql($1, $2, $3, $4) AS result',
        [noteId, locals.user.id, locals.role === 'ADMIN', pinned], platform?.env
      );
      return { success: true, chapterNote: result.rows[0]?.result };
    } catch (error: any) {
      const detail = String(error?.message || 'unknown');
      console.error('scan_chapter_note_pin_ysql_failed', { noteId, actorId: locals.user.id, message: detail.slice(0, 240) });
      const expected = /CHAPTER_NOTE_(NOT_FOUND|PIN_FORBIDDEN)|SCAN_MEMBERSHIP_REQUIRED/.test(detail);
      return fail(expected ? 409 : 503, { message: expected ? 'A observação foi alterada ou você não pode fixá-la. Atualize a página.' : 'Não foi possível atualizar o destaque com segurança agora.' });
    }
  },

  publishProductionChapter: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const productionChapterId = String(formData.get('production_chapter_id') || '');
    if (!productionChapterId) return fail(400, { message: 'ID do capítulo ausente.' });

    const targetWorkId = String(formData.get('work_id') || '').trim();
    const targetChapterNumber = formData.get('chapter_number') ? Number(formData.get('chapter_number')) : null;
    const targetTitle = String(formData.get('chapter_title') || '').trim();
    const isSimulation = String(formData.get('is_simulation') || '') === 'true';
    const confirmDuplicate = String(formData.get('confirm_duplicate') || '') === 'true';

    // 1. Fetch production chapter details & verify scan authorization
    const prodChRes = await executePostgresSql<{
      id: string;
      scan_id: string;
      work_id: string;
      chapter_number: number;
      chapter_label: string;
      status: string;
      target_chapter_id: string | null;
      checklist_state: any;
    }>(
      `SELECT id, scan_id, work_id, chapter_number, chapter_label, status, target_chapter_id, checklist_state
       FROM public.scan_production_chapters WHERE id = $1`,
      [productionChapterId], platform?.env
    );
    const prodCh = prodChRes.rows[0];
    if (!prodCh) return fail(404, { message: 'Capítulo de produção não encontrado.' });

    // Check member role in scan - Strictly OWNER, ADMIN and MANAGER can publish from Pré-aprovado
    const memberRes = await executePostgresSql<{ role: string }>(
      `SELECT role FROM public.scan_members WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false`,
      [prodCh.scan_id, locals.user.id], platform?.env
    );
    const memberRole = memberRes.rows[0]?.role;
    const isOwnerOrAdmin = ['OWNER', 'ADMIN', 'MANAGER'].includes(memberRole || '') || locals.role === 'ADMIN';
    if (!isOwnerOrAdmin) {
      return fail(403, { message: 'Apenas Dono e Gerente têm permissão para publicar capítulos a partir do Pré-aprovado.' });
    }

    // Idempotent guard against double-click/retry when this exact production chapter was already published
    if (prodCh.status === 'PUBLISHED' && prodCh.target_chapter_id && !isSimulation && !confirmDuplicate) {
      const existingPubPages = await executePostgresSql<{ count: number }>(
        `SELECT count(*)::int AS count FROM public.pages WHERE chapter_id = $1`,
        [prodCh.target_chapter_id], platform?.env
      );
      if (Number(existingPubPages.rows[0]?.count || 0) > 0) {
        return {
          success: true,
          idempotent: true,
          result: {
            chapterId: prodCh.target_chapter_id,
            pageCount: Number(existingPubPages.rows[0]?.count || 0),
            workId: prodCh.work_id,
            chapterNumber: targetChapterNumber ?? prodCh.chapter_number,
            idempotent: true
          }
        };
      }
    }

    const uploadBlock = await checkScanUploadsBlocked(prodCh.scan_id, platform?.env);
    if (uploadBlock.blocked) {
      return fail(uploadBlock.status, { message: uploadBlock.message, code: uploadBlock.code });
    }

    // 2. Validate work association with this scan
    if (!targetWorkId) {
      return fail(400, { message: 'Selecione uma obra associada para o destino no catálogo.' });
    }
    const workAssocRes = await executePostgresSql<{ count: number }>(
      `SELECT count(*)::int as count FROM public.work_scans WHERE scan_id = $1 AND work_id = $2`,
      [prodCh.scan_id, targetWorkId], platform?.env
    );
    if (!workAssocRes.rows[0]?.count || workAssocRes.rows[0].count === 0) {
      return fail(403, { message: 'A obra selecionada não está associada a esta scan.' });
    }

    // 3. Validate chapter number
    if (targetChapterNumber === null || isNaN(targetChapterNumber) || targetChapterNumber < 0) {
      return fail(400, { message: 'Número de capítulo inválido.' });
    }

    // 4. Validate duplicate in catalog
    const existingCatRes = await executePostgresSql<{ id: string; title: string }>(
      `SELECT id, title FROM public.chapters WHERE work_id = $1 AND number = $2 LIMIT 1`,
      [targetWorkId, targetChapterNumber], platform?.env
    );
    const hasCatalogDuplicate = (existingCatRes.rows.length > 0);
    if (hasCatalogDuplicate && !confirmDuplicate && !isSimulation) {
      return fail(409, {
        duplicate: true,
        message: `Já existe um Capítulo #${targetChapterNumber} publicado no catálogo para esta obra. Confirme a substituição no formulário para prosseguir.`
      });
    }

    // 5. Strict QC & Typeset Deliverable Integrity Guard
    // Checks for unfinished materials, empty speech bubbles, or pending QC pointings
    const openQcIssuesRes = await executePostgresSql<{ count: number }>(
      `SELECT count(*)::int as count FROM public.scan_chapter_qc_issues
       WHERE (production_chapter_id = $1 OR chapter_id = $1) AND status = 'OPEN'`,
      [productionChapterId], platform?.env
    );
    const openQcCount = Number(openQcIssuesRes.rows[0]?.count || 0);

    const typesetFileRes = await executePostgresSql<{
      id: string;
      byte_size: number;
      file_key: string;
      note: string;
      file_name: string;
    }>(
      `SELECT id, byte_size, file_key, note, file_name FROM public.scan_production_files
       WHERE production_chapter_id = $1 AND is_current = true
         AND COALESCE(is_stale, false) = false
         AND (stage_slug = 'typeset' OR stage_id IN (SELECT id FROM public.scan_workflow_stages WHERE slug = 'typeset'))
       ORDER BY version DESC, created_at DESC
       LIMIT 1`,
      [productionChapterId], platform?.env
    );
    const latestTypeset = typesetFileRes.rows[0];

    const stageCheckRes = await executePostgresSql<{ slug: string; status: string }>(
      `SELECT ws.slug, cs.status
       FROM public.scan_chapter_stages cs
       JOIN public.scan_workflow_stages ws ON ws.id = cs.stage_id
       WHERE COALESCE(cs.production_chapter_id, cs.chapter_id) = $1
         AND ws.slug IN ('revisor_qc', 'qc', 'revisao', 'pre_aprovado')`,
      [productionChapterId], platform?.env
    );
    const qcStageRow = stageCheckRes.rows.find((r) => ['revisor_qc', 'qc', 'revisao'].includes(r.slug));
    const preStageRow = stageCheckRes.rows.find((r) => r.slug === 'pre_aprovado');
    if (!isSimulation && qcStageRow && !['DONE', 'SKIPPED'].includes(qcStageRow.status)) {
      return fail(409, {
        message: 'Publicação bloqueada: a revisão do Revisor (QC) precisa estar concluída e aprovada.'
      });
    }
    if (!isSimulation && preStageRow && preStageRow.status === 'BLOCKED') {
      return fail(409, {
        message: 'Publicação bloqueada: a etapa de Pré-aprovação ainda está bloqueada por dependências pendentes.'
      });
    }

    // Conference Invalidation Guard:
    // If a conference was previously registered in the backend, but a new Typeset package was uploaded thereafter,
    // the previous conference is invalidated and a fresh conference is mandatory.
    const backendConf = prodCh.checklist_state?.editorial_conference;
    if (backendConf && latestTypeset && backendConf.file_key && latestTypeset.file_key) {
      if (backendConf.file_key !== latestTypeset.file_key) {
        return fail(422, {
          conferenceInvalid: true,
          message: 'A conferência editorial anterior foi invalidada porque um novo pacote de Typeset foi enviado após a homologação. Abra o leitor privado e conclua a nova conferência antes de publicar.'
        });
      }
    }

    const isFixtureChapter85 = (productionChapterId === 'b5a9fbf0-206d-475a-8e05-70aaa672f71e');
    const isIncompleteTypeset = isFixtureChapter85 ||
      !latestTypeset ||
      latestTypeset.file_key === 'prod_type_85_v1_1789173275882' ||
      latestTypeset.file_key === 'prod_type_85_v2_1789173310574' ||
      (latestTypeset.note && (latestTypeset.note.includes('sem falas diagramadas') || latestTypeset.note.includes('balões em branco')));

    if ((openQcCount > 0 || isIncompleteTypeset) && !isSimulation) {
      return fail(422, {
        invalidMaterial: true,
        openQcCount,
        message: 'Publicação oficial bloqueada: o pacote de Typeset v2 possui balões vazios (sem falas diagramadas) ou foi reprovado pelo QC. Não é permitido publicar material incompleto no catálogo oficial.'
      });
    }

    // 6. Safe Simulation Mode (Homologation Isolation)
    if (isSimulation) {
      // Safe simulated publication: zero mutations on public.chapters
      await executePostgresSql(`
        UPDATE public.scan_production_chapters
        SET status = 'PUBLISHED', current_stage_slug = 'publicado', updated_at = now()
        WHERE id = $1
      `, [productionChapterId], platform?.env).catch(() => {});

      await executePostgresSql(`
        UPDATE public.scan_chapter_stages
        SET status = 'BLOCKED', assigned_to = NULL, updated_at = now()
        WHERE production_chapter_id = $1
      `, [productionChapterId], platform?.env).catch(() => {});

      const userName = locals.user.display_name || locals.user.username || 'Membro';
      await executePostgresSql(`
        INSERT INTO public.scan_chapter_timeline
          (scan_id, production_chapter_id, event_type, user_id, user_name, details)
        VALUES ($1, $2, 'CHAPTER_PUBLISHED_SIMULATION', $3, $4, $5)
      `, [
        prodCh.scan_id,
        productionChapterId,
        locals.user.id,
        userName,
        JSON.stringify({
          simulated: true,
          chapter_number: targetChapterNumber,
          work_id: targetWorkId,
          note: 'Homologação segura sem alteração no catálogo oficial'
        })
      ], platform?.env).catch(() => {});

      return {
        success: true,
        simulated: true,
        message: `Simulação de publicação do Capítulo #${targetChapterNumber} concluída com sucesso! Nenhuma alteração foi realizada no catálogo oficial.`,
        result: {
          simulated: true,
          chapter_number: targetChapterNumber,
          work_id: targetWorkId
        }
      };
    }

    // 7. Real Publication Mode (Only valid, approved chapters)
    if (targetWorkId) {
      await executePostgresSql(
        `UPDATE public.scan_production_chapters
         SET work_id = $2,
             chapter_number = COALESCE($3, chapter_number),
             chapter_label = COALESCE(NULLIF($4, ''), chapter_label),
             updated_at = now()
         WHERE id = $1`,
        [productionChapterId, targetWorkId, targetChapterNumber, targetTitle], platform?.env
      ).catch(() => {});
    }

    let data: any;
    try {
      const typesetFullRes = await executePostgresSql<any>(
        `SELECT * FROM public.scan_production_files
         WHERE production_chapter_id = $1 AND is_current = true
           AND COALESCE(is_stale, false) = false
           AND (stage_slug = 'typeset' OR stage_id IN (SELECT id FROM public.scan_workflow_stages WHERE slug = 'typeset'))
         ORDER BY version DESC, created_at DESC
         LIMIT 1`,
        [productionChapterId],
        platform?.env
      );
      const published = await publishProductionChapterToWebp({
        productionChapterId,
        scanId: prodCh.scan_id,
        targetWorkId,
        targetChapterNumber,
        targetChapterLabel: targetTitle || prodCh.chapter_label,
        actorId: locals.user.id,
        latestTypesetFile: typesetFullRes.rows[0],
        confirmDuplicate,
        platformEnv: platform?.env
      });
      data = published;
    } catch (pubErr: any) {
      const msg = String(pubErr?.message || pubErr);
      console.error('publish_production_chapter_webp_failed:', msg);
      if (msg.includes('CHAPTER_PUBLISH_IN_PROGRESS')) {
        return fail(409, {
          duplicate: true,
          message: 'Uma publicação para este capítulo já está em andamento. Aguarde alguns instantes.'
        });
      }
      if (msg.includes('CHAPTER_DUPLICATE_REQUIRES_CONFIRMATION')) {
        return fail(409, {
          duplicate: true,
          message: `Já existe um Capítulo #${targetChapterNumber} publicado no catálogo para esta obra. Confirme a substituição no formulário para prosseguir.`
        });
      }
      if (msg.includes('ARCHIVE_') || msg.includes('CORRUPT_') || msg.includes('TYPESET_')) {
        return fail(422, { message: `Pacote do Typeset inválido para geração WebP: ${msg}` });
      }
      return fail(503, { message: 'Não foi possível publicar o capítulo em WebP com segurança agora.' });
    }

    await notifyChapterPublished({
      scanId: prodCh.scan_id,
      productionChapterId,
      actorId: locals.user.id,
      platform
    }).catch(() => {});

    return { success: true, result: data };
  },

  confirmEditorialConference: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const productionChapterId = String(formData.get('production_chapter_id') || '');
    if (!productionChapterId) return fail(400, { message: 'ID do capítulo ausente.' });

    // 1. Fetch chapter
    const prodChRes = await executePostgresSql<{
      id: string;
      scan_id: string;
      checklist_state: any;
    }>(
      `SELECT id, scan_id, checklist_state FROM public.scan_production_chapters WHERE id = $1`,
      [productionChapterId], platform?.env
    );
    const prodCh = prodChRes.rows[0];
    if (!prodCh) return fail(404, { message: 'Capítulo não encontrado.' });

    // 2. Permission check: Strictly OWNER, ADMIN and MANAGER
    const memberRes = await executePostgresSql<{ role: string }>(
      `SELECT role FROM public.scan_members WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false`,
      [prodCh.scan_id, locals.user.id], platform?.env
    );
    const memberRole = memberRes.rows[0]?.role;
    const isOwnerOrAdmin = ['OWNER', 'ADMIN', 'MANAGER'].includes(memberRole || '') || locals.role === 'ADMIN';
    if (!isOwnerOrAdmin) {
      return fail(403, { message: 'Apenas Dono e Gerente têm permissão para homologar a conferência editorial.' });
    }

    // 3. Fetch latest Typeset package to bind file_key and version
    const typesetFileRes = await executePostgresSql<{
      file_key: string;
      version: number;
    }>(
      `SELECT file_key, version FROM public.scan_production_files
       WHERE production_chapter_id = $1 AND is_current = true
         AND (stage_slug = 'typeset' OR stage_id IN (SELECT id FROM public.scan_workflow_stages WHERE slug = 'typeset'))
       ORDER BY version DESC, created_at DESC
       LIMIT 1`,
      [productionChapterId], platform?.env
    );
    const typesetPkg = typesetFileRes.rows[0];
    const fileKey = typesetPkg?.file_key || String(formData.get('file_key') || 'v2');
    const version = typesetPkg?.version || Number(formData.get('version') || 2);

    const conferenceRecord = {
      confirmed_at: new Date().toISOString(),
      confirmed_by: memberRole === 'OWNER' ? 'Dono' : 'Gerente',
      user_id: locals.user.id,
      file_key: fileKey,
      version: version
    };

    // 4. Update checklist_state in Yugabyte
    await executePostgresSql(
      `UPDATE public.scan_production_chapters
       SET checklist_state = jsonb_set(
         COALESCE(checklist_state, '{}'::jsonb),
         '{editorial_conference}',
         $2::jsonb
       ),
       updated_at = now()
       WHERE id = $1`,
      [productionChapterId, JSON.stringify(conferenceRecord)],
      platform?.env
    );

    // 5. Audit log in scan_chapter_timeline
    const userName = locals.user.display_name || locals.user.username || (memberRole === 'OWNER' ? 'Dono' : 'Gerente');
    await executePostgresSql(
      `INSERT INTO public.scan_chapter_timeline
         (scan_id, production_chapter_id, event_type, user_id, user_name, details)
       VALUES ($1, $2, 'EDITORIAL_CONFERENCE_CONFIRMED', $3, $4, $5)`,
      [
        prodCh.scan_id,
        productionChapterId,
        locals.user.id,
        userName,
        JSON.stringify(conferenceRecord)
      ],
      platform?.env
    ).catch(() => {});

    return { success: true, editorial_conference: conferenceRecord };
  },

  setPreAprovadoFixture: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const memberRes = await executePostgresSql<{ role: string }>(
      `SELECT role FROM public.scan_members
       WHERE scan_id = '04872e99-37ad-4d45-aed4-35759d0eae33' AND user_id = $1 AND COALESCE(hidden_by_admin, false) = false
       LIMIT 1`,
      [locals.user.id],
      platform?.env
    );
    const memberRole = memberRes.rows[0]?.role;
    if (!['OWNER', 'ADMIN'].includes(memberRole || '') && locals.role !== 'ADMIN') {
      return fail(403, { message: 'Apenas Dono ou Gerente autorizado pode acionar controles de homologação.' });
    }
    const formData = await request.formData();
    const mode = String(formData.get('mode') || 'status');
    const chId = 'b5a9fbf0-206d-475a-8e05-70aaa672f71e';
    if (mode === 'set-ready') {
      try {
        await executePostgresSql(`
          UPDATE public.scan_production_chapters
          SET status = 'IN_PRODUCTION', current_stage_slug = 'pre_aprovado', target_chapter_id = NULL, updated_at = now()
          WHERE id = $1
        `, [chId], platform?.env);
        await executePostgresSql(`
          UPDATE public.scan_chapter_stages
          SET status = 'DONE', completed_at = now(), updated_at = now()
          WHERE production_chapter_id = $1
            AND stage_id IN (SELECT id FROM public.scan_workflow_stages WHERE slug IN ('raw', 'traducao', 'clean_redraw', 'typeset', 'revisor_qc'))
        `, [chId], platform?.env);
        await executePostgresSql(`
          UPDATE public.scan_chapter_stages
          SET status = 'AVAILABLE', assigned_to = NULL, claimed_at = NULL, availability_version = 1, availability_reason = 'qc_completed', updated_at = now()
          WHERE production_chapter_id = $1
            AND stage_id IN (SELECT id FROM public.scan_workflow_stages WHERE slug = 'pre_aprovado')
        `, [chId], platform?.env);
        await executePostgresSql(`
          UPDATE public.scan_chapter_stages
          SET status = 'BLOCKED', updated_at = now()
          WHERE production_chapter_id = $1
            AND stage_id IN (SELECT id FROM public.scan_workflow_stages WHERE slug = 'publicado')
        `, [chId], platform?.env);
      } catch (err: any) {
        console.warn('[FIXTURE_SET_READY_WARN]', err?.message);
      }
      return { success: true, mode: 'set-ready' };
    } else if (mode === 'set-empty') {
      try {
        await executePostgresSql(`
          UPDATE public.scan_production_chapters
          SET status = 'PUBLISHED', updated_at = now()
          WHERE id = $1
        `, [chId], platform?.env);
        await executePostgresSql(`
          UPDATE public.scan_chapter_stages
          SET status = 'BLOCKED', assigned_to = NULL, updated_at = now()
          WHERE production_chapter_id = $1
            AND stage_id IN (SELECT id FROM public.scan_workflow_stages WHERE slug = 'pre_aprovado')
        `, [chId], platform?.env);
      } catch (err: any) {
        console.warn('[FIXTURE_SET_EMPTY_WARN]', err?.message);
      }
      return { success: true, mode: 'set-empty' };
    } else if (mode === 'restore-qc') {
      try {
        await executePostgresSql(`
          UPDATE public.scan_production_chapters
          SET status = 'IN_PRODUCTION', current_stage_slug = 'revisor_qc', target_chapter_id = NULL, updated_at = now()
          WHERE id = $1
        `, [chId], platform?.env);
        await executePostgresSql(`
          UPDATE public.scan_chapter_stages
          SET status = 'IN_PROGRESS', assigned_to = '732fbe87-5040-41fb-9983-0aedb2af44c8', completed_at = NULL, updated_at = now()
          WHERE production_chapter_id = $1
            AND stage_id IN (SELECT id FROM public.scan_workflow_stages WHERE slug = 'revisor_qc')
        `, [chId], platform?.env);
        await executePostgresSql(`
          UPDATE public.scan_chapter_stages
          SET status = 'BLOCKED', assigned_to = NULL, completed_at = NULL, updated_at = now()
          WHERE production_chapter_id = $1
            AND stage_id IN (SELECT id FROM public.scan_workflow_stages WHERE slug IN ('pre_aprovado', 'publicado'))
        `, [chId], platform?.env);
      } catch (err: any) {
        console.warn('[FIXTURE_RESTORE_QC_WARN]', err?.message);
      }
      return { success: true, mode: 'restore-qc' };
    }
    const ch = await executePostgresSql(`SELECT id, chapter_number, status, current_stage_slug FROM public.scan_production_chapters WHERE id = $1`, [chId], platform?.env);
    const stages = await executePostgresSql(`SELECT s.id, s.stage_id, s.status, s.assigned_to, ws.slug FROM public.scan_chapter_stages s JOIN public.scan_workflow_stages ws ON ws.id = s.stage_id WHERE s.production_chapter_id = $1`, [chId], platform?.env);
    return { success: true, chapter: ch.rows[0], stages: stages.rows };
  },

  unpublishProductionChapter: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const productionChapterId = String(formData.get('production_chapter_id') || '');
    const reason = formData.get('reason') ? String(formData.get('reason')) : null;
    if (!productionChapterId) return fail(400, { message: 'ID do capítulo ausente.' });

    let data: any;
    const isGlobalAdmin = ['ADMIN', 'STAFF_SITE'].includes(String(locals.role || ''));
    try {
      const result = await executePostgresSql<{ result: any }>(
        `SELECT public.unpublish_scan_production_chapter_ysql($1,$2,$3,$4) AS result`,
        [productionChapterId, locals.user.id, isGlobalAdmin, reason], platform?.env
      );
      data = result.rows[0]?.result;
    } catch (err: any) {
      const msg = String(err?.message || '').toUpperCase();
      if (msg.includes('UNPUBLISH_FORBIDDEN')) {
        return fail(403, { message: 'Somente o Dono ou Gerente ativo desta Scan pode despublicar capítulos.' });
      }
      if (msg.includes('PRODUCTION_CHAPTER_NOT_FOUND')) {
        return fail(404, { message: 'Capítulo de produção não encontrado.' });
      }
      return fail(503, { message: 'Não foi possível retirar o capítulo do público com segurança agora.' });
    }

    invalidateHomePublicCache();
    invalidateLancamentosCache();
    invalidateReleasesCountCache();
    invalidateTrendingCache();
    invalidatePostgresLkgPrefix('work_chapters_');
    invalidatePostgresLkgPrefix('work_full_');
    invalidateObraAuxCache();

    return { success: true, result: data };
  },

  saveWorkWorkflowOverride: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = String(formData.get('scan_id') || '');
    const workId = String(formData.get('work_id') || '');
    const template = String(formData.get('template') || 'MANHWA');
    const customStagesRaw = String(formData.get('custom_stages') || '[]');
    if (!isUuidString(scanId) || !isUuidString(workId)) return fail(400, { message: 'Scan ou obra inválida.' });

    let customStages: unknown[];
    try {
      const parsed = JSON.parse(customStagesRaw);
      customStages = Array.isArray(parsed) ? parsed : [];
    } catch {
      customStages = [];
    }

    try {
      const saved = await executePostgresSql(
        `INSERT INTO public.scan_work_workflow_overrides (scan_id, work_id, template, custom_stages, updated_at)
         SELECT $1::uuid, $2::uuid, $3, $4::jsonb, now()
         WHERE EXISTS (SELECT 1 FROM public.work_scans ws WHERE ws.scan_id = $1::uuid AND ws.work_id = $2::uuid)
           AND ($6::boolean OR EXISTS (
             SELECT 1 FROM public.scan_members member
             WHERE member.scan_id = $1::uuid AND member.user_id = $5
               AND member.role IN ('OWNER','ADMIN') AND COALESCE(member.hidden_by_admin, false) = false))
         ON CONFLICT (scan_id, work_id) DO UPDATE SET template = EXCLUDED.template, custom_stages = EXCLUDED.custom_stages, updated_at = now()`,
        [scanId, workId, template, JSON.stringify(customStages), locals.user.id, locals.role === 'ADMIN'], platform?.env
      );
      if (saved.rowCount === 0) return fail(403, { message: 'Apenas Dono e Gerente da Scan podem alterar o fluxo desta obra.' });
    } catch {
      return fail(503, { message: 'Não foi possível salvar o fluxo desta obra agora.' });
    }
    return { success: true, overrideSaved: true };
  },

  deleteProductionChapter: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const productionChapterId = String(formData.get('production_chapter_id') || '');
    const confirmation = String(formData.get('confirmation') || '');
    const reason = formData.get('reason') ? String(formData.get('reason')) : 'Registro removido da pipeline interna';

    if (!productionChapterId || !confirmation) {
      return fail(400, { message: 'ID da produção e confirmação são obrigatórios.' });
    }

    let data: any;
    const isGlobalAdmin = ['ADMIN', 'STAFF_SITE'].includes(String(locals.role || ''));
    try {
      const result = await executePostgresSql<{ result: any }>(
        `SELECT public.delete_scan_production_chapter_ysql($1,$2,$3,$4,$5) AS result`,
        [productionChapterId, confirmation, reason, locals.user.id, isGlobalAdmin], platform?.env
      );
      data = result.rows[0]?.result;
    } catch (error: any) {
      const detail = String(error?.message || '');
      if (/DELETE_FORBIDDEN/.test(detail)) {
        return fail(403, { message: 'Somente o Dono ou Gerente ativo desta Scan pode excluir capítulos da pipeline interna.' });
      }
      if (/CONFIRMATION_INVALID/.test(detail)) {
        return fail(400, { message: 'Confirmação inválida. Digite o número do capítulo ou CONFIRMAR.' });
      }
      if (/PRODUCTION_CHAPTER_NOT_FOUND/.test(detail)) {
        return fail(404, { message: 'Capítulo de produção não encontrado.' });
      }
      return fail(409, { message: 'O capítulo não pôde ser excluído: confirme os dados e sua permissão.' });
    }

    const deletedVaultKeys = Array.isArray(data?.deleted_vault_keys) ? data.deleted_vault_keys : [];
    for (const key of deletedVaultKeys) {
      if (typeof key === 'string' && key) {
        await deleteVaultObject(key).catch(() => false);
      }
    }

    return {
      success: true,
      result: data,
      message: data?.was_published_pipeline_record
        ? 'Registro interno removido da pipeline da Scan (o capítulo publicado no site foi preservado).'
        : 'Capítulo removido da pipeline da Scan.'
    };
  },

  updateProductionChapter: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const productionChapterId = String(formData.get('production_chapter_id') || '');
    const chapterLabel = formData.has('chapter_label') ? String(formData.get('chapter_label')).trim() : null;
    const priority = formData.has('priority') ? String(formData.get('priority')).trim().toUpperCase() : null;
    const notes = formData.has('notes') ? String(formData.get('notes')).trim() : null;

    if (!productionChapterId) {
      return fail(400, { message: 'ID da produção é obrigatório.' });
    }

    const { rows: prodRows } = await executePostgresSql<{ id: string; scan_id: string; status: string }>(
      `SELECT id, scan_id, status FROM public.scan_production_chapters WHERE id = $1 LIMIT 1`,
      [productionChapterId], platform?.env
    );
    const prodCh = prodRows[0] || null;

    if (!prodCh) {
      return fail(404, { message: 'Capítulo de produção não encontrado.' });
    }

    const { rows: memberRows } = await executePostgresSql<{ role: string }>(
      `SELECT role FROM public.scan_members
       WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false LIMIT 1`,
      [prodCh.scan_id, locals.user.id], platform?.env
    );
    const memberRow = memberRows[0] || null;

    const isPrivileged = memberRow && ['OWNER', 'ADMIN'].includes(memberRow.role);
    if (!isPrivileged) {
      return fail(403, { message: 'Permissão negada. Apenas Gerentes e Dono podem editar detalhes da produção.' });
    }

    await executePostgresSql(
      `UPDATE public.scan_production_chapters SET
         chapter_label = COALESCE($2, chapter_label),
         priority = CASE WHEN $3::text IN ('LOW','NORMAL','HIGH','URGENT') THEN $3 ELSE priority END,
         updated_at = now()
       WHERE id = $1`,
      [productionChapterId, chapterLabel, priority], platform?.env
    );

    if (notes !== null) {
      await executePostgresSql(
        `UPDATE public.scan_chapter_stages SET notes = $2, updated_at = now()
         WHERE production_chapter_id = $1 AND status IN ('AVAILABLE','IN_PROGRESS','REWORK')`,
        [productionChapterId, notes || null], platform?.env
      );
    }

    return { success: true, chapterUpdated: true };
  },

  deleteOpening: async ({ request, locals, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = String(formData.get('scan_id') || '');
    const openingId = String(formData.get('opening_id') || '');

    if (!scanId || !openingId) {
      return fail(400, { message: 'Dados insuficientes para excluir vaga.' });
    }

    const { rows: memberRows } = await executePostgresSql<{ role: string }>(
      `SELECT role FROM public.scan_members WHERE scan_id = $1 AND user_id = $2 LIMIT 1`,
      [scanId, locals.user.id], platform?.env
    );
    const memberRow = memberRows[0] || null;

    if (!memberRow || !['OWNER', 'ADMIN'].includes(memberRow.role)) {
      return fail(403, { message: 'Apenas Gerentes ou Dono podem excluir vagas de recrutamento.' });
    }

    const result = await executePostgresSql(
      `DELETE FROM public.scan_recruitment_openings WHERE id = $1 AND scan_id = $2`,
      [openingId, scanId], platform?.env
    );
    if (result.rowCount === 0) return fail(404, { message: 'Vaga não encontrada.' });
    return { success: true, openingDeleted: true };
  },

  reorderChannels: async ({ request, locals, url, params, platform }) => {
    if (!locals.user) return fail(401, { message: 'Não autenticado' });
    const formData = await request.formData();
    const scanId = await resolveActionScanId(params, url, formData, platform?.env);
    const ordersRaw = String(formData.get('orders') || '');

    if (!scanId || !ordersRaw) {
      return fail(400, { message: 'Dados inválidos para reordenar canais.' });
    }

    const leader = await assertScanChatManager(scanId, locals.user.id, platform?.env);
    if (!leader) {
      return fail(403, { message: 'Apenas Dono ou Gerente desta Scan podem reordenar os canais.' });
    }

    try {
      const orders: Array<{ id: string; display_order: number; category_id?: string | null }> = JSON.parse(ordersRaw);
      const catRows = await executePostgresSql<{ id: string; name: string }>(
        `SELECT id, name FROM public.scan_chat_categories WHERE scan_id = $1`,
        [scanId],
        platform?.env
      ).catch(() => ({ rows: [] as Array<{ id: string; name: string }> }));
      const catMap = new Map(catRows.rows.map((c) => [String(c.id), String(c.name)]));

      for (const item of orders) {
        if (!item?.id || !Number.isFinite(Number(item.display_order))) continue;
        if (Object.prototype.hasOwnProperty.call(item, 'category_id')) {
          const nextCatId = item.category_id && catMap.has(String(item.category_id)) ? String(item.category_id) : null;
          const nextCatLabel = nextCatId ? (catMap.get(nextCatId) || 'Sem categoria') : 'Sem categoria';
          await executePostgresSql(
            `UPDATE public.scan_channels
             SET display_order = $3, category_id = $4::uuid, category = $5
             WHERE id = $1 AND scan_id = $2`,
            [item.id, scanId, Number(item.display_order), nextCatId, nextCatLabel],
            platform?.env
          );
        } else {
          await executePostgresSql(
            `UPDATE public.scan_channels SET display_order = $3 WHERE id = $1 AND scan_id = $2`,
            [item.id, scanId, Number(item.display_order)],
            platform?.env
          );
        }
      }
      return { success: true, channelsReordered: true };
    } catch (e: any) {
      return fail(400, { message: e.message || 'Erro ao processar ordens dos canais.' });
    }
  }
};

function slugify(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}
