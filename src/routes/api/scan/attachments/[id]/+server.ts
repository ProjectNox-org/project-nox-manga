import { json } from '@sveltejs/kit';
import { executePostgresSql } from '$lib/server/postgres';
import { buildVaultFileResponse, statVaultObject } from '$lib/server/private-vault';
import {
  canUserAccessChannel,
  resolveEffectiveChannelPermissions
} from '$lib/server/scan-chat-admin';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const GET = async ({ locals, params, url, request, platform }: any) => {
  if (!/^[0-9a-f-]{36}$/i.test(params.id)) {
    return json({ error: 'ID de anexo inválido' }, { status: 404 });
  }

  if (!locals.user) {
    return json({ error: 'Autenticação necessária' }, { status: 401 });
  }

  const lookup = await executePostgresSql<any>(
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
        await executePostgresSql<{ role: string }>(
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

    if (
      String(attachment.context_type || '').toUpperCase() === 'SCAN_CHAT' &&
      UUID.test(String(attachment.context_id || ''))
    ) {
      const chRes = await executePostgresSql<any>(
        `SELECT * FROM public.scan_channels WHERE id = $1 AND scan_id = $2 LIMIT 1`,
        [attachment.context_id, attachment.scan_id],
        platform?.env
      );
      const ch = chRes.rows[0];
      if (!ch) {
        return json({ error: 'Canal do anexo não encontrado.' }, { status: 404 });
      }
      let cat: any = null;
      if (ch.inherit_category_permissions !== false && ch.category_id) {
        const cr = await executePostgresSql<any>(
          `SELECT * FROM public.scan_chat_categories WHERE id = $1 AND scan_id = $2 LIMIT 1`,
          [ch.category_id, attachment.scan_id],
          platform?.env
        ).catch(() => ({ rows: [] as any[] }));
        cat = cr.rows[0] || null;
      }
      const posRes = await executePostgresSql<{ position_id: string }>(
        `SELECT position_id FROM public.scan_member_positions
         WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false`,
        [attachment.scan_id, locals.user.id],
        platform?.env
      ).catch(() => ({ rows: [] as Array<{ position_id: string }> }));
      const posIds = new Set(posRes.rows.map((r) => String(r.position_id)));
      const effective = resolveEffectiveChannelPermissions(ch, cat);
      if (!canUserAccessChannel(effective, member.role, posIds, locals.user.id)) {
        return json(
          { error: 'Acesso negado. Você não tem permissão neste canal privado.' },
          { status: 403 }
        );
      }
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
