import { json } from '@sveltejs/kit';
import { executeYugabyteSql } from '$lib/server/yugabyte';
import { buildVaultFileResponse, statVaultObject } from '$lib/server/private-vault';

export const GET = async ({ locals, params, url, request, platform }: any) => {
  if (!/^[0-9a-f-]{36}$/i.test(params.id)) {
    return json({ error: 'ID de anexo inválido' }, { status: 404 });
  }

  if (!locals.user) {
    return json({ error: 'Autenticação necessária' }, { status: 401 });
  }

  const lookup = await executeYugabyteSql<any>(
    `SELECT * FROM public.scan_attachments WHERE id = $1 LIMIT 1`,
    [params.id],
    platform?.env
  );
  const attachment = lookup.rows[0] || null;

  if (!attachment) {
    return json({ error: 'Anexo não encontrado' }, { status: 404 });
  }

  const isGlobalAdmin = locals.role === 'ADMIN';
  if (!isGlobalAdmin) {
    const member =
      (
        await executeYugabyteSql<{ role: string }>(
          `SELECT role FROM public.scan_members
           WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false
           LIMIT 1`,
          [attachment.scan_id, locals.user.id],
          platform?.env
        )
      ).rows[0] || null;

    if (!member) {
      return json(
        {
          error: 'Acesso negado. Este arquivo é estritamente restrito aos membros desta Scan.'
        },
        { status: 403 }
      );
    }
  }

  if (url.searchParams.get('meta') === '1') {
    const existsInVault =
      attachment.storage_provider === 'PRIVATE_VAULT' && attachment.storage_reference
        ? (await statVaultObject(attachment.storage_reference)).exists
        : false;
    return json({
      id: attachment.id,
      filename: attachment.original_filename,
      size: attachment.size,
      mimeType: attachment.mime_type,
      contextType: attachment.context_type,
      scanId: attachment.scan_id,
      createdAt: attachment.created_at,
      storageProvider: attachment.storage_provider,
      bytesAvailable: existsInVault,
      status: existsInVault ? 'AUTHORIZED' : 'LEGACY_BYTES_UNAVAILABLE'
    });
  }

  const isDownload = url.searchParams.get('download') === '1';

  if (attachment.storage_provider === 'PRIVATE_VAULT' && attachment.storage_reference) {
    const stat = await statVaultObject(attachment.storage_reference);
    if (stat.exists) {
      return buildVaultFileResponse({
        storageKey: attachment.storage_reference,
        fileName: attachment.original_filename || attachment.safe_filename || 'anexo',
        mimeType: attachment.mime_type || 'application/octet-stream',
        inline: !isDownload,
        rangeHeader: request.headers.get('range')
      });
    }
  }

  return json(
    {
      error: 'LEGACY_ATTACHMENT_BYTES_UNAVAILABLE',
      message: 'Os bytes históricos deste anexo migrado não existem no armazenamento privado atual.',
      id: attachment.id,
      filename: attachment.original_filename,
      storageProvider: attachment.storage_provider
    },
    { status: 404 }
  );
};
