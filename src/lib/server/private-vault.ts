import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { env } from '$env/dynamic/private';
import { releaseStorageBudget, reserveStorageBudget } from '$lib/server/storage-admission';

/**
 * Resolve the root directory for the private server vault (never publicly exposed).
 * Production VPS uses `/srv/project-nox/private-storage`; local dev/tests fall back
 * to a dedicated subfolder under os.tmpdir() unless NOX_PRIVATE_STORAGE_DIR is set.
 */
export function getPrivateVaultRoot(): string {
  const configured = env.NOX_PRIVATE_STORAGE_DIR || process.env.NOX_PRIVATE_STORAGE_DIR;
  if (configured && configured.trim()) {
    return path.resolve(configured.trim());
  }
  const prodDefault = '/srv/project-nox/private-storage';
  if (fs.existsSync(prodDefault)) {
    return prodDefault;
  }
  return path.join(os.tmpdir(), 'nox-private-storage');
}

export function resolveVaultKeyPath(storageKey: string): string {
  const root = getPrivateVaultRoot();
  const normalized = storageKey.replace(/^\/+/, '').replace(/\\/g, '/');
  if (!normalized || normalized.includes('..') || normalized.includes('\0')) {
    throw new Error('INVALID_VAULT_KEY');
  }
  const full = path.resolve(root, normalized);
  if (!full.startsWith(root + path.sep) && full !== root) {
    throw new Error('VAULT_PATH_TRAVERSAL_BLOCKED');
  }
  return full;
}

export async function writeVaultBuffer(storageKey: string, data: Uint8Array): Promise<{
  storageKey: string;
  byteSize: number;
  sha256: string;
}> {
  const target = resolveVaultKeyPath(storageKey);
  const reservationId = `vault:${crypto.randomUUID()}`;
  await reserveStorageBudget({
    reservationId,
    rootDir: getPrivateVaultRoot(),
    compressedBytes: Math.max(1, data.byteLength),
    expansionFactor: 1,
    enforceStagingQuota: false
  });
  try {
    await fsp.mkdir(path.dirname(target), { recursive: true });
    const tmpPath = `${target}.tmp-${crypto.randomUUID()}`;
    const sha256 = crypto.createHash('sha256').update(data).digest('hex');
    await fsp.writeFile(tmpPath, data);
    await fsp.rename(tmpPath, target);
    return {
      storageKey,
      byteSize: data.byteLength,
      sha256
    };
  } finally {
    releaseStorageBudget(reservationId);
  }
}

export async function readVaultBuffer(storageKey: string): Promise<Uint8Array> {
  const target = resolveVaultKeyPath(storageKey);
  const buf = await fsp.readFile(target);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

export async function statVaultObject(storageKey: string): Promise<{ exists: boolean; size: number }> {
  try {
    const target = resolveVaultKeyPath(storageKey);
    const st = await fsp.stat(target);
    return { exists: st.isFile(), size: st.size };
  } catch {
    return { exists: false, size: 0 };
  }
}

export async function deleteVaultObject(storageKey: string): Promise<boolean> {
  try {
    const target = resolveVaultKeyPath(storageKey);
    await fsp.unlink(target);
    return true;
  } catch {
    return false;
  }
}

export async function initChunkUploadSession(sessionId: string): Promise<string> {
  const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId) throw new Error('INVALID_CHUNK_SESSION');
  const dir = resolveVaultKeyPath(`_chunks/${safeId}`);
  await fsp.mkdir(dir, { recursive: true });
  return dir;
}

export async function writeChunkPart(sessionId: string, chunkIndex: number, data: Uint8Array): Promise<void> {
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex > 10_000) {
    throw new Error('INVALID_CHUNK_INDEX');
  }
  const dir = await initChunkUploadSession(sessionId);
  const partPath = path.join(dir, `${String(chunkIndex).padStart(6, '0')}.part`);
  await fsp.writeFile(partPath, data);
}

export async function assembleChunkSession(sessionId: string, totalChunks: number): Promise<Uint8Array> {
  if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > 10_000) {
    throw new Error('INVALID_TOTAL_CHUNKS');
  }
  const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '');
  const dir = resolveVaultKeyPath(`_chunks/${safeId}`);
  const parts: Buffer[] = [];
  for (let i = 0; i < totalChunks; i++) {
    const partPath = path.join(dir, `${String(i).padStart(6, '0')}.part`);
    if (!fs.existsSync(partPath)) {
      throw new Error(`MISSING_CHUNK_${i}`);
    }
    parts.push(await fsp.readFile(partPath));
  }
  const combined = Buffer.concat(parts);
  await cleanupChunkSession(sessionId);
  return new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength);
}

export async function cleanupChunkSession(sessionId: string): Promise<void> {
  try {
    const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeId) return;
    const dir = resolveVaultKeyPath(`_chunks/${safeId}`);
    await fsp.rm(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup error
  }
}

/**
 * Stream a Vault file with HTTP Range (206 Partial Content) support for video/audio
 * and RFC 5987 UTF-8 Content-Disposition headers.
 */
export async function buildVaultFileResponse(options: {
  storageKey: string;
  fileName: string;
  mimeType: string;
  inline: boolean;
  rangeHeader?: string | null;
}): Promise<Response> {
  const fullPath = resolveVaultKeyPath(options.storageKey);
  const stat = await fsp.stat(fullPath).catch(() => null);
  if (!stat || !stat.isFile()) {
    return new Response(JSON.stringify({ error: 'Arquivo não encontrado no armazenamento privado.' }), {
      status: 404,
      headers: { 'content-type': 'application/json' }
    });
  }

  const totalSize = stat.size;
  const asciiFallback = options.fileName
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._ -]/g, '_')
    .trim() || 'arquivo';
  const encodedFilename = encodeURIComponent(options.fileName).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  const disposition = options.inline ? 'inline' : 'attachment';

  const baseHeaders: Record<string, string> = {
    'Content-Type': options.mimeType || 'application/octet-stream',
    'Content-Disposition': `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encodedFilename}`,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store, no-transform',
    'X-Content-Type-Options': 'nosniff'
  };

  if (options.rangeHeader && totalSize > 0) {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(options.rangeHeader.trim());
    if (!match) {
      return new Response(null, {
        status: 416,
        headers: { ...baseHeaders, 'Content-Range': `bytes */${totalSize}` }
      });
    }
    let start = match[1] ? Number(match[1]) : 0;
    let end = match[2] ? Number(match[2]) : totalSize - 1;
    if (!match[1] && match[2]) {
      const suffixLen = Number(match[2]);
      start = Math.max(0, totalSize - suffixLen);
      end = totalSize - 1;
    }
    end = Math.min(end, totalSize - 1);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= totalSize) {
      return new Response(null, {
        status: 416,
        headers: { ...baseHeaders, 'Content-Range': `bytes */${totalSize}` }
      });
    }

    const chunkLength = end - start + 1;
    const nodeStream = fs.createReadStream(fullPath, { start, end });
    const webStream = new ReadableStream<Uint8Array>({
      start(controller) {
        nodeStream.on('data', (chunk) => {
          controller.enqueue(new Uint8Array(chunk as Buffer));
        });
        nodeStream.on('end', () => controller.close());
        nodeStream.on('error', (err) => controller.error(err));
      },
      cancel() {
        nodeStream.destroy();
      }
    });

    return new Response(webStream, {
      status: 206,
      headers: {
        ...baseHeaders,
        'Content-Length': String(chunkLength),
        'Content-Range': `bytes ${start}-${end}/${totalSize}`
      }
    });
  }

  const nodeStream = fs.createReadStream(fullPath);
  const webStream = new ReadableStream<Uint8Array>({
    start(controller) {
      nodeStream.on('data', (chunk) => {
        controller.enqueue(new Uint8Array(chunk as Buffer));
      });
      nodeStream.on('end', () => controller.close());
      nodeStream.on('error', (err) => controller.error(err));
    },
    cancel() {
      nodeStream.destroy();
    }
  });

  return new Response(webStream, {
    status: 200,
    headers: {
      ...baseHeaders,
      'Content-Length': String(totalSize)
    }
  });
}
