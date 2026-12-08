import { json } from '@sveltejs/kit';
import { deleteTelegramObject } from '$lib/server/storage-router';
import { checkScanUploadsBlocked } from '$lib/server/scan-maintenance';
import { executePostgresSql } from '$lib/server/postgres';
import {
  assembleChunkSession,
  cleanupChunkSession,
  deleteVaultObject,
  initChunkUploadSession,
  writeChunkPart,
  writeVaultBuffer
} from '$lib/server/private-vault';
import { validateStageDeliverable } from '$lib/server/archive-inspector';
import crypto from 'node:crypto';

const MAX_PIPELINE_SIZE = 524_288_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isUuid(value: string | null | undefined): value is string {
  return Boolean(value && UUID.test(value));
}

function sanitizeFilename(rawFilename: string): string {
  return rawFilename
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .toLowerCase();
}

function logYsqlFailure(operation: string, error: any) {
  console.error('scan_pipeline_ysql_failed', {
    operation,
    code: typeof error?.code === 'string' ? error.code : null,
    message: String(error?.message || 'unknown').slice(0, 240)
  });
}

async function ysql<T>(platform: any, query: string, params: any[] = []) {
  return executePostgresSql<T>(query, params, platform?.env);
}

async function checkScanAccess(platform: any, scanId: string, userId: string, isGlobalAdmin: boolean) {
  const result = await ysql<{ role: string }>(
    platform,
    `SELECT role FROM public.scan_members
     WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false
     LIMIT 1`,
    [scanId, userId]
  );
  if (result.rows[0]) {
    return { allowed: true, role: result.rows[0].role };
  }
  if (isGlobalAdmin) return { allowed: true, role: 'ADMIN' };
  return { allowed: false, role: null };
}

async function verifyDestinationAndAssignment(options: {
  platform: any;
  scanId: string;
  productionChapterId: string;
  stageId: string;
  userId: string;
  isGlobalAdmin: boolean;
}) {
  const { platform, scanId, productionChapterId, stageId, userId, isGlobalAdmin } = options;
  const [access, chapterResult, stageResult] = await Promise.all([
    checkScanAccess(platform, scanId, userId, isGlobalAdmin),
    ysql<{ id: string; work_id: string }>(
      platform,
      'SELECT id, work_id FROM public.scan_production_chapters WHERE id = $1 AND scan_id = $2 LIMIT 1',
      [productionChapterId, scanId]
    ),
    ysql<{ id: string; slug: string; name: string }>(
      platform,
      'SELECT id, slug, name FROM public.scan_workflow_stages WHERE id = $1 AND scan_id = $2 LIMIT 1',
      [stageId, scanId]
    )
  ]);

  if (!access.allowed) return { ok: false as const, status: 403, error: 'Acesso não autorizado a esta Scan' };
  const chapter = chapterResult.rows[0];
  const stage = stageResult.rows[0];
  if (!chapter) return { ok: false as const, status: 404, error: 'Capítulo não encontrado nesta Scan' };
  if (!stage) return { ok: false as const, status: 404, error: 'Etapa não encontrada nesta Scan' };

  if (!isGlobalAdmin && !['OWNER', 'ADMIN'].includes(access.role || '')) {
    const chapterStage = await ysql<{ assigned_to: string | null; status: string }>(
      platform,
      `SELECT assigned_to, status
       FROM public.scan_chapter_stages
       WHERE scan_id = $1 AND stage_id = $2
         AND (production_chapter_id = $3 OR chapter_id = $3)
       ORDER BY CASE WHEN production_chapter_id = $3 THEN 0 ELSE 1 END
       LIMIT 1`,
      [scanId, stageId, productionChapterId]
    );
    const current = chapterStage.rows[0];
    if (!current || current.assigned_to !== userId || !['IN_PROGRESS', 'REWORK'].includes(current.status)) {
      return { ok: false as const, status: 403, error: 'Assuma esta etapa antes de enviar ou alterar arquivos.' };
    }
  }

  return { ok: true as const, access, chapter, stage };
}

async function finalizePipelinePayload(options: {
  platform: any;
  uploadId: string;
  scanId: string;
  productionChapterId: string;
  stageId: string;
  stageSlug: string;
  userId: string;
  isGlobalAdmin: boolean;
  rawFilename: string;
  mimeType: string;
  note: string;
  replacementId: string | null;
  bytes: Uint8Array;
}) {
  const {
    platform,
    uploadId,
    scanId,
    productionChapterId,
    stageId,
    stageSlug,
    userId,
    isGlobalAdmin,
    rawFilename,
    mimeType,
    note,
    replacementId,
    bytes
  } = options;

  const failAttempt = async (message: string, status = 422, errorCode?: string) => {
    await ysql(
      platform,
      `UPDATE public.scan_pipeline_upload_attempts
       SET status = 'FAILED', error_code = $2, updated_at = now()
       WHERE id = $1 AND status <> 'SUCCEEDED'`,
      [uploadId, errorCode || null]
    ).catch(() => {});
    return json({ error: message, code: errorCode || 'UPLOAD_FAILED', uploadId }, { status });
  };

  // Validate content & magic bytes BEFORE saving to vault or DB
  const validation = await validateStageDeliverable({
    stageSlug,
    fileName: rawFilename,
    mimeType,
    bytes
  });
  if (!validation.ok) {
    return failAttempt(validation.message, 422, validation.code);
  }

  let deliveryKey: string = crypto.randomUUID();
  let replacedArtifact: { provider: string | null; fileKey: string | null; botRef: string | null; msgId: string | null; chatId: string | null } | undefined;

  if (replacementId) {
    const replacement = await ysql<{
      delivery_key: string | null;
      file_key: string | null;
      provider: string | null;
      bot_reference: string | null;
      telegram_message_id: string | null;
      telegram_chat_id: string | null;
    }>(
      platform,
      `SELECT file.delivery_key,
              file.file_key,
              COALESCE(attempt.provider, file.provider) AS provider,
              COALESCE(attempt.bot_reference, file.bot_reference) AS bot_reference,
              attempt.telegram_message_id,
              attempt.telegram_chat_id
       FROM public.scan_production_files file
       LEFT JOIN public.scan_pipeline_upload_attempts attempt ON attempt.file_id = file.id
       WHERE file.id = $1 AND file.scan_id = $2 AND file.production_chapter_id = $3
         AND file.stage_id = $4 AND file.is_current = true
       LIMIT 1`,
      [replacementId, scanId, productionChapterId, stageId]
    );
    if (!replacement.rows[0]?.delivery_key) {
      return failAttempt('O arquivo a substituir não está mais disponível.', 409, 'REPLACEMENT_NOT_CURRENT');
    }
    deliveryKey = replacement.rows[0].delivery_key;
    replacedArtifact = {
      provider: replacement.rows[0].provider,
      fileKey: replacement.rows[0].file_key,
      botRef: replacement.rows[0].bot_reference,
      msgId: replacement.rows[0].telegram_message_id,
      chatId: replacement.rows[0].telegram_chat_id
    };
  }

  const safeFilename = sanitizeFilename(rawFilename);
  const artifactKey = `production/${scanId}/${productionChapterId}/${stageSlug}/${deliveryKey}/${uploadId}-${safeFilename}`;
  let vaultSaved = false;

  try {
    const written = await writeVaultBuffer(artifactKey, bytes);
    vaultSaved = true;

    await ysql(
      platform,
      `UPDATE public.scan_pipeline_upload_attempts
       SET provider = 'PRIVATE_VAULT', bot_reference = 'PRIVATE_VAULT', byte_size = $2, updated_at = now()
       WHERE id = $1 AND status <> 'SUCCEEDED'`,
      [uploadId, written.byteSize]
    );

    const nameResult = await ysql<{ display_name: string | null; username: string | null }>(
      platform,
      'SELECT display_name, username FROM public.members WHERE id = $1 LIMIT 1',
      [userId]
    );
    const actorName = nameResult.rows[0]?.display_name || nameResult.rows[0]?.username || 'Membro';

    const result = await ysql<{ file: any }>(
      platform,
      `SELECT to_jsonb(finalized) AS file
       FROM public.finalize_scan_pipeline_file_ysql($1, $2, $3, $4, $5, $6::jsonb) AS finalized`,
      [
        uploadId,
        replacementId,
        userId,
        isGlobalAdmin,
        actorName,
        JSON.stringify({
          scan_id: scanId,
          production_chapter_id: productionChapterId,
          stage_id: stageId,
          delivery_key: deliveryKey,
          file_name: rawFilename,
          byte_size: written.byteSize,
          mime_type: mimeType || 'application/octet-stream',
          file_key: artifactKey,
          storage_pool_id: null,
          storage_shard_id: null,
          bot_reference: 'PRIVATE_VAULT',
          telegram_file_id: null,
          sha256: written.sha256,
          provider: 'PRIVATE_VAULT',
          note
        })
      ]
    );

    const currentFile = result.rows[0]?.file;
    if (!currentFile) throw new Error('YSQL_FINALIZER_NO_FILE');

    if (replacedArtifact) {
      if (replacedArtifact.provider === 'TELEGRAM' && replacedArtifact.botRef && replacedArtifact.msgId && replacedArtifact.chatId) {
        await deleteTelegramObject(replacedArtifact.botRef, replacedArtifact.chatId, replacedArtifact.msgId).catch((err) => {
          logYsqlFailure('replacement_telegram_cleanup', err);
        });
      }
    }

    return json({
      success: true,
      file: currentFile,
      version: currentFile.version,
      uploadId,
      deliveryKey: currentFile.delivery_key,
      pageCount: validation.pageCount ?? null
    });
  } catch (error: any) {
    if (vaultSaved) {
      await deleteVaultObject(artifactKey).catch(() => {});
    }
    const conflict = /REPLACEMENT_NOT_CURRENT|STAGE_NO_LONGER_ACCEPTS_UPLOAD|STAGE_ASSIGNMENT_CHANGED|UPLOAD_ATTEMPT_NOT_FINALIZABLE/.test(
      String(error?.message || '')
    );
    logYsqlFailure('upload_finalize', error);
    return failAttempt(
      conflict
        ? 'A etapa ou o arquivo foi atualizado por outra pessoa. Atualize a lista antes de tentar novamente.'
        : 'Não foi possível concluir o registro da entrega com segurança.',
      conflict ? 409 : 503,
      conflict ? 'CONCURRENT_UPDATE' : 'FINALIZE_FAILED'
    );
  }
}

export const POST = async ({ locals, request, platform }) => {
  if (!locals.user) return json({ error: 'Não autenticado' }, { status: 401 });
  const isGlobalAdmin = locals.role === 'ADMIN';

  const contentType = request.headers.get('content-type') || '';

  // JSON chunk control mode: init / complete / abort
  if (contentType.includes('application/json')) {
    let body: any;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'Payload JSON inválido' }, { status: 400 });
    }
    const mode = String(body?.mode || body?.action || '');
    const scanId = String(body?.scan_id || '');
    const productionChapterId = String(body?.production_chapter_id || '');
    const stageId = String(body?.stage_id || '');

    if (!isUuid(scanId) || !isUuid(productionChapterId) || !isUuid(stageId)) {
      return json({ error: 'scan_id, production_chapter_id e stage_id válidos são obrigatórios' }, { status: 400 });
    }

    const check = await verifyDestinationAndAssignment({
      platform,
      scanId,
      productionChapterId,
      stageId,
      userId: locals.user.id,
      isGlobalAdmin
    });
    if (!check.ok) return json({ error: check.error }, { status: check.status });

    if (mode !== 'abort') {
      const uploadBlock = await checkScanUploadsBlocked(scanId, platform?.env);
      if (uploadBlock.blocked) {
        return json({ error: uploadBlock.message, code: uploadBlock.code }, { status: uploadBlock.status });
      }
    }

    if (mode === 'init') {
      const fileName = String(body?.file_name || 'arquivo');
      const byteSize = Number(body?.byte_size || 0);
      if (byteSize <= 0) return json({ error: 'O arquivo enviado está vazio (0 bytes).' }, { status: 422 });
      if (byteSize > MAX_PIPELINE_SIZE) {
        return json({ error: 'Arquivo excede o limite máximo permitido de 500 MB.' }, { status: 413 });
      }
      const uploadId = isUuid(body?.upload_id) ? body.upload_id : crypto.randomUUID();
      await initChunkUploadSession(uploadId);
      await ysql(
        platform,
        `INSERT INTO public.scan_pipeline_upload_attempts
          (id, scan_id, production_chapter_id, stage_id, user_id, file_name, byte_size, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'UPLOADING')
         ON CONFLICT (id) DO NOTHING`,
        [uploadId, scanId, productionChapterId, stageId, locals.user.id, fileName, byteSize]
      );
      return json({ success: true, uploadId });
    }

    if (mode === 'abort') {
      const uploadId = String(body?.upload_id || '');
      if (!isUuid(uploadId)) return json({ error: 'upload_id inválido' }, { status: 400 });
      await cleanupChunkSession(uploadId);
      await ysql(
        platform,
        `UPDATE public.scan_pipeline_upload_attempts SET status = 'CANCELLED', updated_at = now()
         WHERE id = $1 AND user_id = $2 AND status <> 'SUCCEEDED'`,
        [uploadId, locals.user.id]
      );
      return json({ success: true });
    }

    if (mode === 'complete') {
      const uploadId = String(body?.upload_id || '');
      const totalChunks = Number(body?.total_chunks || 0);
      const rawFilename = String(body?.file_name || 'arquivo');
      const mimeType = String(body?.mime_type || 'application/octet-stream');
      const note = String(body?.note || '');
      const replacementId = isUuid(body?.replace_file_id) ? body.replace_file_id : null;
      if (!isUuid(uploadId) || totalChunks < 1) {
        return json({ error: 'Parâmetros de conclusão inválidos' }, { status: 400 });
      }
      let assembled: Uint8Array;
      try {
        assembled = await assembleChunkSession(uploadId, totalChunks);
      } catch (err: any) {
        return json({ error: `Falha ao montar partes do arquivo: ${err?.message || 'incompleto'}` }, { status: 422 });
      }
      return finalizePipelinePayload({
        platform,
        uploadId,
        scanId,
        productionChapterId,
        stageId,
        stageSlug: check.stage.slug,
        userId: locals.user.id,
        isGlobalAdmin,
        rawFilename,
        mimeType,
        note,
        replacementId,
        bytes: assembled
      });
    }

    return json({ error: 'Modo de upload inválido' }, { status: 400 });
  }

  // Standard multipart/form-data (single file OR single chunk part)
  const formData = await request.formData();
  const mode = formData.get('mode')?.toString() || formData.get('action')?.toString() || 'single';
  const scanId = formData.get('scan_id')?.toString();
  const productionChapterId = formData.get('production_chapter_id')?.toString();
  const stageId = formData.get('stage_id')?.toString();
  const note = formData.get('note')?.toString() || '';
  const replacementId = formData.get('replace_file_id')?.toString() || null;
  const requestedUploadId = formData.get('upload_id')?.toString() || null;
  const file = formData.get('file');

  if (!isUuid(scanId) || !isUuid(productionChapterId) || !isUuid(stageId)) {
    return json({ error: 'scan_id, production_chapter_id e stage_id válidos são obrigatórios' }, { status: 400 });
  }
  if (replacementId && !isUuid(replacementId)) {
    return json({ error: 'Arquivo a substituir inválido' }, { status: 400 });
  }

  const check = await verifyDestinationAndAssignment({
    platform,
    scanId,
    productionChapterId,
    stageId,
    userId: locals.user.id,
    isGlobalAdmin
  });
  if (!check.ok) return json({ error: check.error }, { status: check.status });

  const uploadBlock = await checkScanUploadsBlocked(scanId, platform?.env);
  if (uploadBlock.blocked) {
    return json({ error: uploadBlock.message, code: uploadBlock.code }, { status: uploadBlock.status });
  }

  if (!file || !(file instanceof Blob)) {
    return json({ error: 'Nenhum arquivo enviado' }, { status: 400 });
  }

  if (mode === 'chunk') {
    if (!isUuid(requestedUploadId)) {
      return json({ error: 'upload_id inválido para envio em partes' }, { status: 400 });
    }
    const chunkIndex = Number(formData.get('chunk_index') ?? -1);
    const attemptRes = await ysql<{ user_id: string; status: string }>(
      platform,
      `SELECT user_id, status FROM public.scan_pipeline_upload_attempts WHERE id = $1 AND scan_id = $2 LIMIT 1`,
      [requestedUploadId, scanId]
    );
    const att = attemptRes.rows[0];
    if (!att || (att.user_id !== locals.user.id && !isGlobalAdmin) || att.status === 'SUCCEEDED' || att.status === 'CANCELLED') {
      return json({ error: 'Sessão de upload em partes inválida ou encerrada.' }, { status: 409 });
    }
    const chunkBytes = new Uint8Array(await file.arrayBuffer());
    await writeChunkPart(requestedUploadId, chunkIndex, chunkBytes);
    return json({ success: true, uploadId: requestedUploadId, chunkIndex, receivedBytes: chunkBytes.byteLength });
  }

  if (file.size === 0) {
    return json({ error: 'O arquivo enviado está vazio (0 bytes).', code: 'EMPTY_FILE' }, { status: 422 });
  }
  if (file.size > MAX_PIPELINE_SIZE) {
    return json({
      error: `Arquivo excede o limite máximo permitido de 500 MB (${(file.size / (1024 * 1024)).toFixed(1)} MB enviado).`
    }, { status: 413 });
  }

  const rawFilename = (file as File).name || 'arquivo';
  const uploadId = isUuid(requestedUploadId) ? requestedUploadId : crypto.randomUUID();

  try {
    const existing = await ysql<{
      id: string;
      scan_id: string;
      production_chapter_id: string;
      stage_id: string;
      user_id: string;
      status: string;
      file_id: string | null;
    }>(
      platform,
      `SELECT id, scan_id, production_chapter_id, stage_id, user_id, status, file_id
       FROM public.scan_pipeline_upload_attempts WHERE id = $1 LIMIT 1`,
      [uploadId]
    );
    const previous = existing.rows[0];
    if (previous) {
      const sameDestination =
        previous.scan_id === scanId &&
        previous.production_chapter_id === productionChapterId &&
        previous.stage_id === stageId;
      if (!sameDestination || (previous.user_id !== locals.user.id && !isGlobalAdmin)) {
        return json({ error: 'Tentativa de upload não autorizada' }, { status: 403 });
      }
      if (previous.status === 'SUCCEEDED' && previous.file_id) {
        const finished = await ysql<any>(
          platform,
          'SELECT * FROM public.scan_production_files WHERE id = $1 LIMIT 1',
          [previous.file_id]
        );
        if (finished.rows[0]) {
          return json({
            success: true,
            file: finished.rows[0],
            version: finished.rows[0].version,
            uploadId,
            idempotent: true
          });
        }
      }
    } else {
      await ysql(
        platform,
        `INSERT INTO public.scan_pipeline_upload_attempts
          (id, scan_id, production_chapter_id, stage_id, user_id, file_name, byte_size, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'UPLOADING')`,
        [uploadId, scanId, productionChapterId, stageId, locals.user.id, rawFilename, file.size]
      );
    }
  } catch (error) {
    logYsqlFailure('upload_attempt_prepare', error);
    return json({ error: 'Não foi possível preparar o upload. Tente novamente.' }, { status: 503 });
  }

  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch (error) {
    logYsqlFailure('upload_file_read', error);
    return json({ error: 'Não foi possível ler o arquivo selecionado.' }, { status: 400 });
  }

  return finalizePipelinePayload({
    platform,
    uploadId,
    scanId,
    productionChapterId,
    stageId,
    stageSlug: check.stage.slug,
    userId: locals.user.id,
    isGlobalAdmin,
    rawFilename,
    mimeType: file.type || 'application/octet-stream',
    note,
    replacementId,
    bytes
  });
};

export const DELETE = async ({ locals, url, platform }) => {
  if (!locals.user) return json({ error: 'Não autenticado' }, { status: 401 });
  const uploadId = url.searchParams.get('upload_id');
  if (!isUuid(uploadId)) return json({ error: 'Upload inválido' }, { status: 400 });

  try {
    const attemptResult = await ysql<{
      id: string;
      scan_id: string;
      user_id: string;
      status: string;
      provider: string | null;
      bot_reference: string | null;
      telegram_message_id: string | null;
      telegram_chat_id: string | null;
    }>(
      platform,
      `SELECT id, scan_id, user_id, status, provider, bot_reference,
              telegram_message_id, telegram_chat_id
       FROM public.scan_pipeline_upload_attempts WHERE id = $1 LIMIT 1`,
      [uploadId]
    );
    const attempt = attemptResult.rows[0];
    if (!attempt) return json({ error: 'Upload não encontrado' }, { status: 404 });

    const access = await checkScanAccess(platform, attempt.scan_id, locals.user.id, locals.role === 'ADMIN');
    if (!access.allowed || (attempt.user_id !== locals.user.id && locals.role !== 'ADMIN')) {
      return json({ error: 'Acesso não autorizado' }, { status: 403 });
    }
    if (attempt.status === 'SUCCEEDED') {
      return json({ error: 'Uploads concluídos não podem ser descartados por esta ação.' }, { status: 409 });
    }

    await cleanupChunkSession(uploadId);
    await ysql(
      platform,
      `UPDATE public.scan_pipeline_upload_attempts SET status = 'CANCELLED', updated_at = now()
       WHERE id = $1 AND status <> 'SUCCEEDED'`,
      [uploadId]
    );
    if (attempt.provider === 'TELEGRAM' && attempt.bot_reference && attempt.telegram_message_id && attempt.telegram_chat_id) {
      await deleteTelegramObject(attempt.bot_reference, attempt.telegram_chat_id, attempt.telegram_message_id).catch((err) => {
        logYsqlFailure('upload_cancel_telegram_compensation', err);
      });
    }
    return json({ success: true });
  } catch (error) {
    logYsqlFailure('upload_discard', error);
    return json({ error: 'Não foi possível descartar o upload.' }, { status: 503 });
  }
};
