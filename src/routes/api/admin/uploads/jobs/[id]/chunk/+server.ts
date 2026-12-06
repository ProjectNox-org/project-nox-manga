import { json, error } from '@sveltejs/kit';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { editor } from '$lib/server/db';
import { executeYugabyteSql } from '$lib/server/yugabyte';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_CHUNK_BYTES = 32 * 1024 * 1024;

export const PUT = async ({ params, request, url, locals, platform }: any) => {
  editor(locals);
  const jobId = (params?.id || '').trim();
  if (!UUID_RE.test(jobId)) error(400, 'jobId inválido.');

  const offset = Number(url.searchParams.get('offset') ?? -1);
  if (!Number.isInteger(offset) || offset < 0) error(400, 'Offset do chunk inválido.');

  const jobRes = await executeYugabyteSql<{
    id: string;
    status: string;
    staging_path: string | null;
    source_size_bytes: number;
  }>(
    `SELECT id, status, staging_path, source_size_bytes
     FROM public.manual_upload_jobs WHERE id = $1::uuid LIMIT 1`,
    [jobId],
    platform?.env
  );
  const job = jobRes.rows?.[0];
  if (!job || !job.staging_path) error(404, 'Lote não encontrado.');
  if (job.status !== 'UPLOADING') error(409, 'Este lote não aceita novos pedaços de envio.');

  const ab = await request.arrayBuffer();
  const buf = Buffer.from(ab);
  if (buf.byteLength === 0 || buf.byteLength > MAX_CHUNK_BYTES) {
    error(400, 'Tamanho do pedaço de arquivo inválido.');
  }
  if (offset + buf.byteLength > Number(job.source_size_bytes)) {
    error(400, 'O pedaço enviado ultrapassa o tamanho declarado do arquivo.');
  }

  const destPath = path.join(job.staging_path, 'source.zip');
  await fsp.mkdir(job.staging_path, { recursive: true });
  const handle = await fsp.open(destPath, offset === 0 ? 'w+' : 'r+').catch(() => fsp.open(destPath, 'w+'));
  try {
    await handle.write(buf, 0, buf.byteLength, offset);
  } finally {
    await handle.close();
  }

  const uploadedBytes = Math.min(Number(job.source_size_bytes), offset + buf.byteLength);
  await executeYugabyteSql(
    `UPDATE public.manual_upload_jobs SET uploaded_bytes = GREATEST(uploaded_bytes, $2), updated_at = now() WHERE id = $1`,
    [jobId, uploadedBytes],
    platform?.env
  );

  return json({ ok: true, uploadedBytes });
};
