import { json } from '@sveltejs/kit';
import { executeYugabyteSql } from '$lib/server/yugabyte';
import { deleteTelegramObject, resolveBotDownloadClient } from '$lib/server/storage-router';
import { buildVaultFileResponse, deleteVaultObject } from '$lib/server/private-vault';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function ysql<T>(platform: any, query: string, params: any[] = []) {
  return executeYugabyteSql<T>(query, params, platform?.env);
}

function logYsqlFailure(operation: string, error: any) {
  console.error('scan_pipeline_file_ysql_failed', {
    operation,
    code: typeof error?.code === 'string' ? error.code : null,
    message: String(error?.message || 'unknown').slice(0, 240)
  });
}

async function canAccessScan(platform: any, scanId: string, userId: string, isGlobalAdmin: boolean) {
  try {
    const member = await ysql<{ role: string }>(
      platform,
      `SELECT role FROM public.scan_members
       WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false
       LIMIT 1`,
      [scanId, userId]
    );
    if (member.rows[0]) return { allowed: true, role: member.rows[0].role };
  } catch (err) {
    logYsqlFailure('membership_lookup', err);
  }
  if (isGlobalAdmin) return { allowed: true, role: 'ADMIN' };
  return { allowed: false, role: null };
}

function streamTelegramChunks(
  chunks: Array<{ chunkIndex: number; fileId: string; byteSize: number }>,
  botRef: string,
  platform?: any
): ReadableStream<Uint8Array> {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const client = resolveBotDownloadClient(botRef);

  const pipingPromise = (async () => {
    try {
      for (const chunk of chunks) {
        const stream = await client.download(chunk.fileId);
        await stream.pipeTo(writable, { preventClose: true });
      }
      await writable.close();
    } catch (err) {
      await writable.abort(err).catch(() => {});
    }
  })();

  if (platform?.context?.waitUntil) {
    platform.context.waitUntil(pipingPromise);
  }

  return readable;
}

export const GET = async ({ locals, params, url, request, platform }) => {
  if (!UUID.test(params.id)) return json({ error: 'ID inválido' }, { status: 404 });
  if (!locals.user) return json({ error: 'Autenticação necessária' }, { status: 401 });

  let file: any;
  try {
    const lookup = await ysql<any>(
      platform,
      `SELECT file.*, stage.name AS stage_name, stage.slug AS workflow_stage_slug
       FROM public.scan_production_files file
       LEFT JOIN public.scan_workflow_stages stage ON stage.id = file.stage_id
       WHERE file.id = $1
       LIMIT 1`,
      [params.id]
    );
    file = lookup.rows[0];
  } catch (error) {
    logYsqlFailure('lookup', error);
  }

  if (!file) return json({ error: 'Arquivo não encontrado' }, { status: 404 });

  try {
    const access = await canAccessScan(platform, file.scan_id, locals.user.id, locals.role === 'ADMIN');
    if (!access.allowed) {
      return json({ error: 'Acesso negado. Este arquivo é estritamente restrito aos membros desta Scan.' }, { status: 403 });
    }
  } catch (error) {
    logYsqlFailure('membership_lookup', error);
    return json({ error: 'Não foi possível validar sua permissão agora.' }, { status: 503 });
  }

  if (url.searchParams.get('meta') === '1') {
    return json({
      id: file.id,
      filename: file.file_name,
      size: file.byte_size,
      mimeType: file.mime_type,
      sha256: file.sha256 || null,
      provider: file.provider,
      version: file.version,
      isCurrent: file.is_current,
      stage: file.stage_name,
      stageSlug: file.stage_slug || file.workflow_stage_slug,
      scanId: file.scan_id,
      createdAt: file.created_at,
      status: 'AUTHORIZED'
    });
  }

  const inline = url.searchParams.get('download') === '0';

  if (file.provider === 'PRIVATE_VAULT' && file.file_key) {
    return buildVaultFileResponse({
      storageKey: file.file_key,
      fileName: file.file_name || 'arquivo',
      mimeType: file.mime_type || 'application/octet-stream',
      inline,
      rangeHeader: request.headers.get('range')
    });
  }

  const disposition = inline ? 'inline' : 'attachment';
  const safeFilename = (file.file_name || 'arquivo').replace(/["\r\n\\]/g, '_');
  const encodedFilename = encodeURIComponent(file.file_name || 'arquivo').replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

  const telegramFileId = file.telegram_file_id || (file.provider === 'TELEGRAM' ? file.file_key : null);
  if (!telegramFileId) {
    return json(
      {
        error: 'Arquivo não possui chave de armazenamento disponível para download.',
        details: { provider: file.provider, fileKey: file.file_key }
      },
      { status: 404 }
    );
  }

  const headers: Record<string, string> = {
    'Content-Type': file.mime_type || 'application/octet-stream',
    'Content-Disposition': `${disposition}; filename="${safeFilename}"; filename*=UTF-8''${encodedFilename}`,
    'Cache-Control': 'private, no-store, no-transform',
    'X-Content-Type-Options': 'nosniff'
  };
  if (file.byte_size && Number.isFinite(Number(file.byte_size))) {
    headers['Content-Length'] = String(file.byte_size);
  }

  try {
    const botRef = file.bot_reference || 'PRODUCTION_STORAGE';
    if (typeof telegramFileId === 'string' && telegramFileId.trim().startsWith('[')) {
      const parsed = JSON.parse(telegramFileId);
      const chunks = Array.isArray(parsed) ? parsed.sort((a: any, b: any) => a.chunkIndex - b.chunkIndex) : [];
      const stream = streamTelegramChunks(chunks, botRef, platform);
      return new Response(stream, { status: 200, headers });
    }

    const client = resolveBotDownloadClient(botRef);
    const stream = await client.download(telegramFileId);
    return new Response(stream, { status: 200, headers });
  } catch (error: any) {
    console.error('scan_pipeline_file_telegram_download_failed', { message: String(error?.message || 'unknown').slice(0, 240) });
    return json(
      {
        error: 'Não foi possível iniciar o download agora.',
        details: { reason: error?.message || 'telegram_download_failed' }
      },
      { status: 502 }
    );
  }
};

export const DELETE = async ({ locals, params, platform }) => {
  if (!UUID.test(params.id)) return json({ error: 'ID inválido' }, { status: 404 });
  if (!locals.user) return json({ error: 'Autenticação necessária' }, { status: 401 });

  try {
    const found = await ysql<any>(
      platform,
      `SELECT file.id, file.scan_id, file.production_chapter_id, file.stage_id, file.stage_slug,
              file.file_name, file.file_key, file.uploaded_by, file.is_current,
              COALESCE(attempt.provider, file.provider) AS storage_provider,
              COALESCE(attempt.bot_reference, file.bot_reference) AS storage_bot_reference,
              attempt.telegram_message_id, attempt.telegram_chat_id
       FROM public.scan_production_files file
       LEFT JOIN public.scan_pipeline_upload_attempts attempt ON attempt.file_id = file.id
       WHERE file.id = $1 LIMIT 1`,
      [params.id]
    );
    const file = found.rows[0];
    if (!file) return json({ error: 'Arquivo não encontrado' }, { status: 404 });

    const access = await canAccessScan(platform, file.scan_id, locals.user.id, locals.role === 'ADMIN');
    if (!access.allowed) return json({ error: 'Acesso não autorizado' }, { status: 403 });
    const mayRemove =
      locals.role === 'ADMIN' || ['OWNER', 'ADMIN'].includes(access.role || '') || file.uploaded_by === locals.user.id;
    if (!mayRemove) {
      return json({ error: 'Apenas quem enviou o arquivo ou a liderança da Scan pode removê-lo.' }, { status: 403 });
    }

    const member = await ysql<{ username: string | null; display_name: string | null }>(
      platform,
      'SELECT username, display_name FROM public.members WHERE id = $1 LIMIT 1',
      [locals.user.id]
    );
    const actorName = member.rows[0]?.display_name || member.rows[0]?.username || 'Membro';
    const withdrawn = await ysql<{ result: any }>(
      platform,
      `SELECT public.withdraw_scan_pipeline_file_ysql($1, $2, $3, $4) AS result`,
      [file.id, locals.user.id, locals.role === 'ADMIN', actorName]
    );
    if (file.storage_provider === 'PRIVATE_VAULT' && file.file_key) {
      await deleteVaultObject(file.file_key).catch(() => {});
    } else if (
      file.storage_provider === 'TELEGRAM' &&
      file.storage_bot_reference &&
      file.telegram_message_id &&
      file.telegram_chat_id
    ) {
      await deleteTelegramObject(file.storage_bot_reference, file.telegram_chat_id, file.telegram_message_id).catch(
        (cleanupError) => logYsqlFailure('withdraw_telegram_cleanup', cleanupError)
      );
    }
    return json(withdrawn.rows[0]?.result || { success: true });
  } catch (error) {
    logYsqlFailure('withdraw', error);
    const conflict = /FILE_WITHDRAW_NOT_ALLOWED|CHAPTER_STAGE_NOT_FOUND/.test(String((error as any)?.message || ''));
    return json(
      {
        error: conflict
          ? 'O arquivo ou a etapa mudou antes da remoção. Atualize a lista.'
          : 'Não foi possível remover o arquivo da entrega.'
      },
      { status: conflict ? 409 : 503 }
    );
  }
};
