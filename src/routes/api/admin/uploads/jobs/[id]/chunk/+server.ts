import { json, error } from '@sveltejs/kit';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { editor } from '$lib/server/db';
import { executeYugabyteSql } from '$lib/server/yugabyte';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_CHUNK_BYTES = 32 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 1024 * 1024 * 1024;

async function readBoundedChunk(request: Request, maxBytes: number): Promise<Buffer> {
  const reader = request.body?.getReader();
  if (!reader) {
    const ab = await request.arrayBuffer();
    if (ab.byteLength > maxBytes) error(413, 'Pedaço de arquivo excede o limite de 32 MB.');
    return Buffer.from(ab);
  }
  const parts: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || !value.byteLength) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      error(413, 'Pedaço de arquivo excede o limite de 32 MB.');
    }
    parts.push(value);
  }
  const out = Buffer.alloc(total);
  let cursor = 0;
  for (const part of parts) {
    out.set(part, cursor);
    cursor += part.byteLength;
  }
  return out;
}

export const PUT = async ({ params, request, url, locals, platform }: any) => {
  editor(locals);
  const jobId = (params?.id || '').trim();
  if (!UUID_RE.test(jobId)) error(400, 'jobId inválido.');

  const offset = Number(url.searchParams.get('offset') ?? -1);
  if (!Number.isInteger(offset) || offset < 0) error(400, 'Offset do chunk inválido.');

  const jobRes = await executeYugabyteSql<{
    id: string;
    created_by: string;
    status: string;
    staging_path: string | null;
    source_size_bytes: number;
    uploaded_bytes: number;
  }>(
    `SELECT id, created_by, status, staging_path, source_size_bytes, uploaded_bytes
     FROM public.manual_upload_jobs WHERE id = $1::uuid LIMIT 1`,
    [jobId],
    platform?.env
  );
  const job = jobRes.rows?.[0];
  if (!job || !job.staging_path) error(404, 'Lote não encontrado.');
  if (job.created_by !== locals.user?.id) error(403, 'Apenas o autor deste lote pode enviar partes.');
  if (job.status !== 'UPLOADING') error(409, 'Este lote não aceita novos pedaços de envio.');

  const maxAllowedSize = Math.min(Number(job.source_size_bytes), MAX_UPLOAD_BYTES);
  const currentUploaded = Number(job.uploaded_bytes || 0);
  if (offset > currentUploaded) {
    error(400, 'Offset fora de ordem para envio sequencial.');
  }

  const buf = await readBoundedChunk(request, MAX_CHUNK_BYTES);
  if (buf.byteLength === 0 || buf.byteLength > MAX_CHUNK_BYTES) {
    error(400, 'Tamanho do pedaço de arquivo inválido.');
  }
  if (offset + buf.byteLength > maxAllowedSize) {
    error(400, 'O pedaço enviado ultrapassa o tamanho declarado do arquivo.');
  }

  const destPath = path.join(job.staging_path, 'source.zip');
  await fsp.mkdir(job.staging_path, { recursive: true, mode: 0o700 });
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
