import fsp from 'node:fs/promises';
import path from 'node:path';

export class StorageCapacityError extends Error {
  readonly status = 507;
  readonly code: string;
  readonly details: Record<string, number | string>;

  constructor(message: string, code = 'INSUFFICIENT_STORAGE_BUDGET', details: Record<string, number | string> = {}) {
    super(message);
    this.name = 'StorageCapacityError';
    this.code = code;
    this.details = details;
  }
}

export interface StorageAdmissionPolicy {
  minFreeBytes: number;
  maxStagingBytes: number;
  defaultExpansionFactor: number;
}

const DEFAULT_MIN_FREE_BYTES = 5 * 1024 * 1024 * 1024; // 5 GiB
const DEFAULT_STAGING_MAX_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB
const DEFAULT_EXPANSION_FACTOR = 2.5;
const STALE_RESERVATION_MS = 6 * 60 * 60 * 1000;

function readPositiveEnvInt(key: string, fallback: number): number {
  const raw = typeof process !== 'undefined' ? process.env?.[key] : undefined;
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.floor(parsed);
}

export function getStorageAdmissionPolicy(): StorageAdmissionPolicy {
  const rawFactor = typeof process !== 'undefined' ? Number(process.env?.NOX_STAGING_EXPANSION_FACTOR || '') : NaN;
  return {
    minFreeBytes: readPositiveEnvInt('NOX_STORAGE_MIN_FREE_BYTES', DEFAULT_MIN_FREE_BYTES),
    maxStagingBytes: readPositiveEnvInt('NOX_STAGING_MAX_BYTES', DEFAULT_STAGING_MAX_BYTES),
    defaultExpansionFactor: Number.isFinite(rawFactor) && rawFactor >= 1 ? rawFactor : DEFAULT_EXPANSION_FACTOR
  };
}

export function validateSafeStagingSubpath(rootDir: string, candidatePath: string): string {
  const raw = String(candidatePath || '');
  if (!raw || raw.includes('\0')) {
    throw new Error('INVALID_STAGING_PATH');
  }
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(resolvedRoot, raw);
  if (resolvedCandidate !== resolvedRoot && !resolvedCandidate.startsWith(resolvedRoot + path.sep)) {
    throw new Error('STAGING_PATH_TRAVERSAL_BLOCKED');
  }
  return resolvedCandidate;
}

async function resolveExistingStatfsTarget(targetPath: string): Promise<string> {
  let cur = path.resolve(targetPath);
  while (true) {
    try {
      await fsp.lstat(cur);
      return cur;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return cur;
      cur = parent;
    }
  }
}

export async function getAvailableDiskBytes(targetPath: string): Promise<{ freeBytes: number; totalBytes: number }> {
  const probeDir = await resolveExistingStatfsTarget(targetPath);
  const st = await fsp.statfs(probeDir);
  const blockSize = Number(st.bsize || 4096);
  return {
    freeBytes: Number(st.bavail) * blockSize,
    totalBytes: Number(st.blocks) * blockSize
  };
}

export async function measureDirectoryBytes(dirPath: string, maxDepth = 4): Promise<number> {
  let total = 0;
  async function walk(current: string, depth: number): Promise<void> {
    if (depth > maxDepth) return;
    const entries = await fsp.readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const st = await fsp.lstat(full).catch(() => null);
      if (!st || st.isSymbolicLink()) continue;
      if (st.isFile()) {
        total += st.size;
      } else if (st.isDirectory()) {
        await walk(full, depth + 1);
      }
    }
  }
  await walk(path.resolve(dirPath), 0);
  return total;
}

interface ReservationRecord {
  bytes: number;
  rootDir: string;
  createdAt: number;
}

const activeReservations = new Map<string, ReservationRecord>();

function pruneStaleReservations(now = Date.now()): void {
  for (const [id, rec] of activeReservations.entries()) {
    if (now - rec.createdAt > STALE_RESERVATION_MS) {
      activeReservations.delete(id);
    }
  }
}

export function getActiveReservedBytes(rootDir?: string, excludeId?: string): number {
  pruneStaleReservations();
  const normalizedRoot = rootDir ? path.resolve(rootDir) : null;
  let total = 0;
  for (const [id, rec] of activeReservations.entries()) {
    if (excludeId && id === excludeId) continue;
    if (normalizedRoot && rec.rootDir !== normalizedRoot) continue;
    total += rec.bytes;
  }
  return total;
}

export function releaseStorageBudget(reservationId: string): void {
  if (!reservationId) return;
  activeReservations.delete(reservationId);
}

export function clearAllStorageReservationsForTest(): void {
  activeReservations.clear();
}

export async function reserveStorageBudget(options: {
  reservationId: string;
  rootDir: string;
  compressedBytes: number;
  expansionFactor?: number;
  enforceStagingQuota?: boolean;
  statfsProvider?: (dir: string) => Promise<{ freeBytes: number; totalBytes: number }>;
  dirUsageProvider?: (dir: string) => Promise<number>;
}): Promise<{ reservedBytes: number; freeBytesAfter: number }> {
  const {
    reservationId,
    rootDir,
    compressedBytes,
    expansionFactor,
    enforceStagingQuota = true,
    statfsProvider = getAvailableDiskBytes,
    dirUsageProvider = measureDirectoryBytes
  } = options;

  if (!Number.isFinite(compressedBytes) || compressedBytes <= 0) {
    throw new StorageCapacityError('Tamanho de arquivo inválido para reserva de espaço.', 'INVALID_UPLOAD_SIZE');
  }

  const policy = getStorageAdmissionPolicy();
  const factor = expansionFactor && expansionFactor >= 1 ? expansionFactor : policy.defaultExpansionFactor;
  const estimatedBytes = Math.ceil(compressedBytes * factor);
  const resolvedRoot = path.resolve(rootDir);

  const [{ freeBytes }, currentUsedBytes] = await Promise.all([
    statfsProvider(resolvedRoot),
    enforceStagingQuota ? dirUsageProvider(resolvedRoot) : Promise.resolve(0)
  ]);

  const otherReservedOnDisk = getActiveReservedBytes(undefined, reservationId);
  const freeBytesAfter = freeBytes - otherReservedOnDisk - estimatedBytes;

  if (freeBytesAfter < policy.minFreeBytes) {
    throw new StorageCapacityError(
      'Capacidade temporária de armazenamento do servidor insuficiente para este envio. Tente novamente após a conclusão dos lotes atuais.',
      'DISK_HEADROOM_EXCEEDED',
      {
        freeBytes,
        requiredBytes: estimatedBytes,
        minFreeBytes: policy.minFreeBytes,
        otherReservedOnDisk
      }
    );
  }

  if (enforceStagingQuota) {
    const otherReservedInRoot = getActiveReservedBytes(resolvedRoot, reservationId);
    const projectedStagingBytes = currentUsedBytes + otherReservedInRoot + estimatedBytes;
    if (projectedStagingBytes > policy.maxStagingBytes) {
      throw new StorageCapacityError(
        'Fila de staging temporário atingiu a cota segura de disco. Aguarde o término de outros envios.',
        'STAGING_QUOTA_EXCEEDED',
        {
          currentUsedBytes,
          otherReservedInRoot,
          requiredBytes: estimatedBytes,
          maxStagingBytes: policy.maxStagingBytes
        }
      );
    }
  }

  activeReservations.set(reservationId, {
    bytes: estimatedBytes,
    rootDir: resolvedRoot,
    createdAt: Date.now()
  });

  return { reservedBytes: estimatedBytes, freeBytesAfter };
}
