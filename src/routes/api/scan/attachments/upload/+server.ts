import { json } from '@sveltejs/kit';
import { executeYugabyteSql } from '$lib/server/yugabyte';
import { writeVaultBuffer, deleteVaultObject } from '$lib/server/private-vault';
import { validateAttachmentFile } from '$lib/server/archive-inspector';
import {
  canUserAccessChannel,
  canUserPostInChannel,
  resolveEffectiveChannelPermissions
} from '$lib/server/scan-chat-admin';
import crypto from 'node:crypto';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_VIDEO_BYTES = 200 * 1024 * 1024;
const MAX_GENERAL_ATTACHMENT_BYTES = 50 * 1024 * 1024;

export const POST = async ({ locals, request, platform }: any) => {
  if (!locals.user) {
    return json({ error: 'Não autenticado' }, { status: 401 });
  }

  const formData = await request.formData();
  const scanId = formData.get('scan_id')?.toString() || '';
  const contextType = (formData.get('context_type')?.toString() || 'MURAL_POST').toUpperCase();
  const contextId = formData.get('context_id')?.toString() || '';
  const file = formData.get('file');

  if (!UUID.test(scanId) || !contextId) {
    return json({ error: 'scan_id e context_id válidos são obrigatórios' }, { status: 400 });
  }

  if (!file || !(file instanceof Blob)) {
    return json({ error: 'Nenhum arquivo enviado' }, { status: 400 });
  }

  const isGlobalAdmin = locals.role === 'ADMIN';
  if (!isGlobalAdmin) {
    const member =
      (
        await executeYugabyteSql<{ role: string }>(
          `SELECT role FROM public.scan_members
           WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false
           LIMIT 1`,
          [scanId, locals.user.id],
          platform?.env
        )
      ).rows[0] || null;

    if (!member) {
      return json({ error: 'Acesso não autorizado a esta Scan' }, { status: 403 });
    }

    if (contextType === 'SCAN_CHAT' && UUID.test(contextId)) {
      const chRes = await executeYugabyteSql<any>(
        `SELECT * FROM public.scan_channels WHERE id = $1 AND scan_id = $2 LIMIT 1`,
        [contextId, scanId],
        platform?.env
      );
      const ch = chRes.rows[0];
      if (!ch) {
        return json({ error: 'Canal de chat não encontrado nesta Scan.' }, { status: 404 });
      }
      let cat: any = null;
      if (ch.inherit_category_permissions !== false && ch.category_id) {
        const cr = await executeYugabyteSql<any>(
          `SELECT * FROM public.scan_chat_categories WHERE id = $1 AND scan_id = $2 LIMIT 1`,
          [ch.category_id, scanId],
          platform?.env
        ).catch(() => ({ rows: [] as any[] }));
        cat = cr.rows[0] || null;
      }
      const posRes = await executeYugabyteSql<{ position_id: string }>(
        `SELECT position_id FROM public.scan_member_positions
         WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false`,
        [scanId, locals.user.id],
        platform?.env
      ).catch(() => ({ rows: [] as Array<{ position_id: string }> }));
      const posIds = new Set(posRes.rows.map((r) => String(r.position_id)));
      const effective = resolveEffectiveChannelPermissions(ch, cat);
      if (!canUserAccessChannel(effective, member.role, posIds, locals.user.id)) {
        return json({ error: 'Sem acesso a este canal privado.' }, { status: 403 });
      }
      if (!canUserPostInChannel(effective, member.role, posIds, locals.user.id)) {
        return json({ error: 'Sem permissão para enviar arquivos neste canal.' }, { status: 403 });
      }
    }
  }

  const rawFilename = (file as File).name || 'arquivo';
  const ext = rawFilename.includes('.') ? rawFilename.slice(rawFilename.lastIndexOf('.')).toLowerCase() : '';
  const isVideo = ['.mp4', '.webm', '.mov', '.m4v'].includes(ext) || (file.type || '').startsWith('video/');
  const maxAllowed = isVideo ? MAX_VIDEO_BYTES : MAX_GENERAL_ATTACHMENT_BYTES;

  if (file.size === 0) {
    return json({ error: 'Arquivo vazio (0 bytes).' }, { status: 422 });
  }
  if (file.size > maxAllowed) {
    return json(
      {
        error: `Arquivo excede o limite de ${Math.round(maxAllowed / (1024 * 1024))} MB.`
      },
      { status: 413 }
    );
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const inspection = await validateAttachmentFile({
    fileName: rawFilename,
    mimeType: file.type || 'application/octet-stream',
    bytes,
    maxBytes: maxAllowed
  });
  if (!inspection.ok) {
    return json({ error: inspection.message, code: inspection.code }, { status: 422 });
  }

  const safeFilename =
    rawFilename
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .toLowerCase() || 'anexo';

  const storageRef = `attachments/${scanId}/${contextType}/${crypto.randomUUID()}-${safeFilename}`;
  const written = await writeVaultBuffer(storageRef, bytes);

  try {
    const attachmentResult = await executeYugabyteSql<any>(
      `INSERT INTO public.scan_attachments
        (scan_id, context_type, context_id, uploaded_by, original_filename, safe_filename,
         mime_type, size, checksum, storage_reference, storage_provider)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'PRIVATE_VAULT')
       RETURNING *`,
      [
        scanId,
        contextType,
        contextId,
        locals.user.id,
        rawFilename,
        safeFilename,
        inspection.resolvedMime,
        written.byteSize,
        written.sha256,
        storageRef
      ],
      platform?.env
    );

    const attachment = attachmentResult.rows[0];
    if (!attachment) {
      await deleteVaultObject(storageRef).catch(() => {});
      return json({ error: 'Falha ao salvar metadados do anexo.' }, { status: 503 });
    }

    return json({
      success: true,
      attachment
    });
  } catch (err) {
    await deleteVaultObject(storageRef).catch(() => {});
    console.error('scan_attachment_upload_error:', err);
    return json({ error: 'Erro ao registrar anexo no banco de dados.' }, { status: 503 });
  }
};
