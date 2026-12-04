import { json } from '@sveltejs/kit';
import { isSiteStaffRole } from '$lib/role-labels';
import { executeYugabyteSql } from '$lib/server/yugabyte';
import { buildVaultFileResponse, statVaultObject } from '$lib/server/private-vault';
import { UUID_RE } from '$lib/server/report-tickets';

// M20: report attachments are staff-only and always served as a download, so a PDF/image never renders in the panel origin.
export const GET = async ({ locals, params, request, platform }: any) => {
  if (!locals.user || !isSiteStaffRole(locals.role)) {
    return json({ error: 'Seu cargo não tem acesso a anexos de tickets.' }, { status: 403 });
  }
  if (!UUID_RE.test(params.aid)) return json({ error: 'ID de anexo inválido.' }, { status: 400 });
  const { rows } = await executeYugabyteSql(
    `SELECT original_filename, mime_type, storage_reference FROM public.report_attachments WHERE id = $1 AND deleted_at IS NULL`,
    [params.aid],
    platform?.env
  );
  const a = rows[0];
  if (!a || !(await statVaultObject(a.storage_reference)).exists) {
    return json({ error: 'Anexo não encontrado.' }, { status: 404 });
  }
  return buildVaultFileResponse({
    storageKey: a.storage_reference,
    fileName: a.original_filename,
    mimeType: a.mime_type,
    inline: false,
    rangeHeader: request.headers.get('range')
  });
};
