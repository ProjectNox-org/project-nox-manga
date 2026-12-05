import { json } from '@sveltejs/kit';
import crypto from 'node:crypto';
import { isSiteStaffRole } from '$lib/role-labels';
import { executeYugabyteSql } from '$lib/server/yugabyte';
import { writeVaultBuffer, deleteVaultObject } from '$lib/server/private-vault';
import { validateAttachmentFile } from '$lib/server/archive-inspector';
import { invalidateAdminTicketsCache } from '$lib/server/admin-cache';
import { UUID_RE, REPORT_ATTACHMENT_MAX_BYTES, attachmentTypeAllowed, auditReport } from '$lib/server/report-tickets';

// M20: staff attach evidence to a content report. Bytes go to the private vault (never the DB); the type comes
// from magic bytes and must match the extension, so a renamed executable or a fake .png is rejected.
export const POST = async ({ locals, params, request, platform }: any) => {
  if (!locals.user || !isSiteStaffRole(locals.role)) {
    return json({ error: 'Seu cargo não pode anexar arquivos a tickets.' }, { status: 403 });
  }
  if (!UUID_RE.test(params.id)) return json({ error: 'ID de ticket inválido.' }, { status: 400 });
  const env = platform?.env;

  const exists = await executeYugabyteSql(
    `SELECT 1 FROM public.reports WHERE id = $1 AND deleted_at IS NULL AND target_type NOT IN ('COMMENT', 'USER')`,
    [params.id],
    env
  );
  if (!exists.rows[0]) return json({ error: 'Ticket não encontrado.' }, { status: 404 });

  const form = await request.formData().catch(() => null);
  const file = form?.get('file');
  if (!file || !(file instanceof Blob)) return json({ error: 'Escolha um arquivo para anexar.' }, { status: 400 });
  const name = ((file as File).name || 'anexo').slice(0, 255);
  if (file.size === 0) return json({ error: 'O arquivo está vazio.' }, { status: 422 });
  if (file.size > REPORT_ATTACHMENT_MAX_BYTES) {
    return json({ error: 'O arquivo passa do limite de 10 MB.' }, { status: 413 });
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const inspection = await validateAttachmentFile({
    fileName: name,
    mimeType: file.type || 'application/octet-stream',
    bytes,
    maxBytes: REPORT_ATTACHMENT_MAX_BYTES
  });
  if (!inspection.ok || !attachmentTypeAllowed(name, inspection.detectedKind)) {
    return json(
      { error: 'Tipo de arquivo não aceito. Envie imagem (PNG, JPG, WebP, GIF), PDF ou texto (.txt) com a extensão correta.' },
      { status: 422 }
    );
  }

  const safe = name.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-zA-Z0-9._-]/g, '_').toLowerCase();
  const ref = `reports/${params.id}/${crypto.randomUUID()}-${safe}`;
  const written = await writeVaultBuffer(ref, bytes);
  try {
    const { rows } = await executeYugabyteSql(
      `INSERT INTO public.report_attachments (report_id, uploaded_by, original_filename, mime_type, size, checksum, storage_reference)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, original_filename, mime_type, size, checksum, created_at`,
      [params.id, locals.user.id, name, inspection.resolvedMime, written.byteSize, written.sha256, ref],
      env
    );
    await auditReport(env, locals.user.id, 'report_attachment_add', params.id, {
      attachment_id: rows[0].id,
      file: name,
      size: written.byteSize
    });
    invalidateAdminTicketsCache();
    return json({ attachment: rows[0] });
  } catch (e: any) {
    // The metadata row failed: drop the orphan bytes we just wrote.
    await deleteVaultObject(ref).catch(() => {});
    console.error('[REPORT_ATTACHMENT_FAIL]', e?.message || e);
    return json({ error: 'Não foi possível salvar o anexo agora. Tente de novo.' }, { status: 503 });
  }
};
