/**
 * Project Nox — Offline Reading & Storage Engine
 * Utilizes IndexedDB to cache chapters as native Blobs, estimate storage quota,
 * isolate user scopes, and queue offline reading events for idempotent sync.
 */

import { chapterOrderKey } from '$lib/chapter-identity';

const DB_NAME = 'nox_offline_v1';
const DB_VERSION = 1;
const SYNC_CHANNEL_NAME = 'nox_offline_sync';
const USER_SCOPE_STORAGE_KEY = 'nox_offline_user_scope';
const DOWNLOAD_CONCURRENCY = 4;
const MAX_PAGE_RETRIES = 2;

export function broadcastOfflineChange(
  action: 'save' | 'delete' | 'delete_all',
  chapterId?: string,
  workId?: string
): void {
  if (typeof window === 'undefined') return;
  const payload = { action, chapterId, workId, timestamp: Date.now() };
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const bc = new BroadcastChannel(SYNC_CHANNEL_NAME);
      bc.postMessage(payload);
      bc.close();
    }
  } catch { /* ignore error */ }
  try {
    window.dispatchEvent(new CustomEvent('nox-offline-change', { detail: payload }));
  } catch { /* ignore error */ }
}

export function subscribeOfflineChanges(
  callback: (event: { action: 'save' | 'delete' | 'delete_all'; chapterId?: string; workId?: string }) => void
): () => void {
  if (typeof window === 'undefined') return () => {};
  let bc: BroadcastChannel | null = null;
  const onCustomEvent = (e: any) => {
    if (e?.detail) callback(e.detail);
  };
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      bc = new BroadcastChannel(SYNC_CHANNEL_NAME);
      bc.onmessage = (e) => {
        if (e?.data) callback(e.data);
      };
    }
  } catch { /* ignore error */ }
  window.addEventListener('nox-offline-change', onCustomEvent);

  return () => {
    if (bc) {
      try {
        bc.close();
      } catch { /* ignore error */ }
      bc = null;
    }
    window.removeEventListener('nox-offline-change', onCustomEvent);
  };
}

export type OfflinePage = {
  position: number;
  mediaId: string;
  width?: number;
  height?: number;
  blob?: Blob;
  byteLength?: number;
  mimeType?: string;
  /** Legacy base64 data URL or transient runtime Object URL created on read */
  blobUrl?: string;
};

export type OfflineChapter = {
  chapterId: string;
  workId: string;
  workTitle: string;
  workSlug: string;
  coverId?: string | null;
  coverBlob?: Blob | null;
  coverByteLength?: number;
  coverBlobUrl?: string | null;
  // Old IndexedDB records can contain numbers; new records preserve display
  // text so 12.10 is not normalised to 12.1 offline.
  number: number | string;
  title: string | null;
  pages: OfflinePage[];
  downloadedAt: string;
  totalPages: number;
  userId?: string | null;
};

export type DownloadedWorkGroup = {
  workId: string;
  workTitle: string;
  workSlug: string;
  coverId?: string | null;
  coverBlobUrl?: string | null;
  chaptersCount: number;
  totalStorageBytes: number;
  latestDownloadedAt: string;
  isFullyDownloaded: boolean;
  hasIncomplete: boolean;
  chapters: OfflineChapter[];
};

export type OfflineEvent = {
  id?: number;
  type: 'READ_PAGE' | 'CLAIM_XP';
  chapterId: string;
  workId: string;
  page?: number;
  total?: number;
  userId?: string | null;
  timestamp: number;
};

export type StorageQuotaEstimate = {
  usage: number;
  quota: number;
  available: number;
  supported: boolean;
};

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined' || !window.indexedDB) {
      return reject(new Error('IndexedDB indisponível'));
    }

    const request = window.indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (e) => {
      const db = (e.target as IDBOpenDBRequest).result;
      if (!db.objectStoreNames.contains('chapters')) {
        db.createObjectStore('chapters', { keyPath: 'chapterId' });
      }
      if (!db.objectStoreNames.contains('events')) {
        db.createObjectStore('events', { keyPath: 'id', autoIncrement: true });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function isOfflineSupported(): boolean {
  return typeof window !== 'undefined' && !!window.indexedDB;
}

export function getOfflineUserScope(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const val = window.localStorage?.getItem(USER_SCOPE_STORAGE_KEY);
    return val && val.trim() ? val.trim() : null;
  } catch {
    return null;
  }
}

export async function clearOfflineUserScope(userId?: string | null): Promise<void> {
  if (typeof window !== 'undefined') {
    try {
      window.localStorage?.removeItem(USER_SCOPE_STORAGE_KEY);
    } catch { /* ignore error */ }
  }
  if (!isOfflineSupported()) return;

  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['chapters', 'events'], 'readwrite');
      const eventsStore = tx.objectStore('events');
      eventsStore.clear();

      const chaptersStore = tx.objectStore('chapters');
      if (!userId) {
        chaptersStore.clear();
      } else {
        const req = chaptersStore.getAll();
        req.onsuccess = () => {
          const rows: OfflineChapter[] = req.result || [];
          for (const ch of rows) {
            if (ch.userId === userId) {
              chaptersStore.delete(ch.chapterId);
            }
          }
        };
      }
      tx.oncomplete = () => {
        broadcastOfflineChange('delete_all');
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Best-effort cleanup on logout
  }
}

export async function setOfflineUserScope(nextUserId: string | null): Promise<void> {
  if (typeof window === 'undefined') return;
  const normalizedNext = nextUserId && nextUserId.trim() ? nextUserId.trim() : null;
  const prev = getOfflineUserScope();

  if (prev && normalizedNext && prev !== normalizedNext) {
    await clearOfflineUserScope(prev);
  } else if (prev && !normalizedNext) {
    await clearOfflineUserScope(prev);
  }

  try {
    if (normalizedNext) {
      window.localStorage?.setItem(USER_SCOPE_STORAGE_KEY, normalizedNext);
    } else {
      window.localStorage?.removeItem(USER_SCOPE_STORAGE_KEY);
    }
  } catch { /* ignore error */ }
}

export async function getOfflineStorageEstimate(): Promise<StorageQuotaEstimate> {
  if (typeof navigator === 'undefined' || !navigator.storage?.estimate) {
    return { usage: 0, quota: 0, available: 0, supported: false };
  }
  try {
    const est = await navigator.storage.estimate();
    const usage = Math.max(0, Number(est.usage || 0));
    const quota = Math.max(0, Number(est.quota || 0));
    return {
      usage,
      quota,
      available: Math.max(0, quota - usage),
      supported: true
    };
  } catch {
    return { usage: 0, quota: 0, available: 0, supported: false };
  }
}

function hydrateChapterUrls(record: OfflineChapter): OfflineChapter {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return record;
  }

  const coverBlobUrl =
    record.coverBlobUrl ||
    (record.coverBlob instanceof Blob ? URL.createObjectURL(record.coverBlob) : null);

  const pages = (record.pages || []).map((p) => {
    if (!p.blobUrl && p.blob instanceof Blob) {
      return {
        ...p,
        blobUrl: URL.createObjectURL(p.blob)
      };
    }
    return p;
  });

  return {
    ...record,
    coverBlobUrl,
    pages
  };
}

export function revokeOfflineChapterUrls(chapterOrChapters: OfflineChapter | OfflineChapter[] | null | undefined): void {
  if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function' || !chapterOrChapters) {
    return;
  }
  const list = Array.isArray(chapterOrChapters) ? chapterOrChapters : [chapterOrChapters];
  for (const ch of list) {
    if (!ch) continue;
    if (ch.coverBlobUrl && ch.coverBlobUrl.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(ch.coverBlobUrl);
      } catch { /* ignore error */ }
      ch.coverBlobUrl = null;
    }
    for (const p of ch.pages || []) {
      if (p.blobUrl && p.blobUrl.startsWith('blob:')) {
        try {
          URL.revokeObjectURL(p.blobUrl);
        } catch { /* ignore error */ }
        p.blobUrl = undefined;
      }
    }
  }
}

// In-memory registry of active download controllers & pause markers
const activeDownloadControllers = new Map<string, AbortController>();
const pausedChapterIds = new Set<string>();

export function registerDownloadController(chapterId: string, controller: AbortController): void {
  pausedChapterIds.delete(chapterId);
  activeDownloadControllers.set(chapterId, controller);
}

export function cancelChapterDownload(chapterId: string): boolean {
  pausedChapterIds.delete(chapterId);
  const controller = activeDownloadControllers.get(chapterId);
  if (controller) {
    controller.abort();
    activeDownloadControllers.delete(chapterId);
    return true;
  }
  return false;
}

export function pauseChapterDownload(chapterId: string): boolean {
  pausedChapterIds.add(chapterId);
  const controller = activeDownloadControllers.get(chapterId);
  if (controller) {
    controller.abort();
    activeDownloadControllers.delete(chapterId);
    return true;
  }
  return false;
}

export function isDownloadPaused(chapterId: string): boolean {
  return pausedChapterIds.has(chapterId);
}

export function unregisterDownloadController(chapterId: string): void {
  activeDownloadControllers.delete(chapterId);
}

export function isDownloadActive(chapterId: string): boolean {
  return activeDownloadControllers.has(chapterId);
}

function isAbortError(err: any, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted || err?.name === 'AbortError');
}

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new DOMException('Download cancelado pelo usuário', 'AbortError');
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Download cancelado pelo usuário', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchMediaBlobWithRetry(url: string, signal?: AbortSignal): Promise<Blob> {
  if (typeof caches !== 'undefined') {
    try {
      const cached = await caches.match(url);
      if (cached && cached.ok) {
        const cachedBlob = await cached.blob();
        if (cachedBlob.size > 0) return cachedBlob;
      }
    } catch { /* ignore error */ }
  }

  let lastErr: any = null;
  for (let attempt = 0; attempt <= MAX_PAGE_RETRIES; attempt++) {
    if (signal?.aborted) {
      throw new DOMException('Download cancelado pelo usuário', 'AbortError');
    }
    try {
      const res = await fetch(url, { signal });
      if (!res.ok) {
        const httpErr = new Error(`HTTP ${res.status}`);
        // Don't retry client errors (4xx)
        if (res.status >= 400 && res.status < 500) {
          throw httpErr;
        }
        throw httpErr;
      }
      const blob = await res.blob();
      if (!(blob instanceof Blob) || blob.size <= 0) {
        throw new Error('Imagem vazia recebida');
      }
      return blob;
    } catch (err: any) {
      if (isAbortError(err, signal)) throw err;
      lastErr = err;
      if (err?.message && /^HTTP 4\d\d$/.test(err.message)) {
        throw err;
      }
      if (attempt < MAX_PAGE_RETRIES) {
        await sleepWithAbort(250 * (attempt + 1), signal);
      }
    }
  }
  throw lastErr || new Error('Falha de rede ao baixar mídia');
}

export async function saveChapterOffline(
  chapter: { id: string; work_id: string; number: number | string; title: string | null },
  work: { title: string; slug: string; cover_id?: string | null },
  pages: Array<{ position: number; media_id: string; width?: number | null; height?: number | null }>,
  onProgress?: (loaded: number, total: number, bytesLoaded?: number) => void,
  signal?: AbortSignal
): Promise<void> {
  if (signal?.aborted) {
    throw new DOMException('Download cancelado pelo usuário', 'AbortError');
  }
  if (!Array.isArray(pages) || pages.length === 0) {
    throw new Error('Capítulo não contém páginas para download.');
  }

  const db = await openDb();
  const total = pages.length;
  const results = new Array<OfflinePage>(total);
  let nextIndex = 0;
  let completed = 0;
  let bytesLoaded = 0;

  async function worker() {
    while (true) {
      if (signal?.aborted) {
        throw new DOMException('Download cancelado pelo usuário', 'AbortError');
      }
      const idx = nextIndex++;
      if (idx >= total) break;

      const page = pages[idx];
      try {
        const blob = await fetchMediaBlobWithRetry(`/media/${page.media_id}`, signal);
        if (signal?.aborted) {
          throw new DOMException('Download cancelado pelo usuário', 'AbortError');
        }
        const width = typeof page.width === 'number' && page.width > 0 ? Math.round(page.width) : undefined;
        const height = typeof page.height === 'number' && page.height > 0 ? Math.round(page.height) : undefined;
        results[idx] = {
          position: page.position,
          mediaId: page.media_id,
          ...(width ? { width } : {}),
          ...(height ? { height } : {}),
          blob,
          byteLength: blob.size,
          mimeType: blob.type || 'image/webp'
        };
        completed++;
        bytesLoaded += blob.size;
        onProgress?.(Math.min(completed, total), total, bytesLoaded);
      } catch (err: any) {
        if (isAbortError(err, signal)) {
          throw new DOMException('Download cancelado pelo usuário', 'AbortError');
        }
        throw new Error(
          `Falha ao baixar a página ${page.position}. Download incompleto não foi salvo.`,
          { cause: err }
        );
      }
    }
  }

  try {
    const workerCount = Math.min(DOWNLOAD_CONCURRENCY, total);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  } catch (err: any) {
    if (isAbortError(err, signal)) {
      await removeOfflineChapter(chapter.id).catch(() => {});
      throw new DOMException('Download cancelado pelo usuário', 'AbortError');
    }
    throw err;
  }

  // Strict integrity gate: never save incomplete chapters into IndexedDB
  if (
    results.length !== total ||
    results.some((p) => !p || !(p.blob instanceof Blob) || p.blob.size <= 0)
  ) {
    throw new Error('Verificação de integridade falhou: capítulo incompleto não foi salvo.');
  }

  // Attempt to cache cover image offline as native Blob (best effort, non-blocking)
  let coverBlob: Blob | null = null;
  if (work.cover_id && !signal?.aborted) {
    try {
      coverBlob = await fetchMediaBlobWithRetry(`/media/${work.cover_id}?v=4&w=325`, signal);
    } catch {
      coverBlob = null;
    }
  }

  if (signal?.aborted) {
    await removeOfflineChapter(chapter.id).catch(() => {});
    throw new DOMException('Download cancelado pelo usuário', 'AbortError');
  }

  const record: OfflineChapter = {
    chapterId: chapter.id,
    workId: chapter.work_id,
    workTitle: work.title,
    workSlug: work.slug,
    coverId: work.cover_id,
    coverBlob,
    coverByteLength: coverBlob ? coverBlob.size : 0,
    coverBlobUrl: null,
    number: chapter.number,
    title: chapter.title,
    pages: results,
    downloadedAt: new Date().toISOString(),
    totalPages: results.length,
    userId: getOfflineUserScope()
  };

  return new Promise((resolve, reject) => {
    const tx = db.transaction('chapters', 'readwrite');
    const store = tx.objectStore('chapters');
    const req = store.put(record);

    req.onsuccess = () => {
      broadcastOfflineChange('save', chapter.id, chapter.work_id);
      resolve();
    };
    req.onerror = () => reject(req.error);
  });
}

export async function hasLocalOfflineChapters(): Promise<boolean> {
  if (!isOfflineSupported()) return false;
  try {
    const db = await openDb();
    const scopeUserId = getOfflineUserScope();
    return await new Promise<boolean>((resolve) => {
      const tx = db.transaction('chapters', 'readonly');
      const store = tx.objectStore('chapters');
      const req = store.getAll();
      req.onsuccess = () => {
        const rows: OfflineChapter[] = req.result || [];
        resolve(rows.some((ch) => !ch.userId || !scopeUserId || ch.userId === scopeUserId));
      };
      req.onerror = () => resolve(false);
    });
  } catch {
    return false;
  }
}

export async function getOfflineChapters(): Promise<OfflineChapter[]> {
  if (!isOfflineSupported()) return [];
  const db = await openDb();
  const scopeUserId = getOfflineUserScope();

  return new Promise((resolve, reject) => {
    const tx = db.transaction('chapters', 'readonly');
    const store = tx.objectStore('chapters');
    const req = store.getAll();

    req.onsuccess = () => {
      const rows: OfflineChapter[] = req.result || [];
      const scoped = rows.filter((ch) => !ch.userId || !scopeUserId || ch.userId === scopeUserId);
      resolve(scoped.map(hydrateChapterUrls));
    };
    req.onerror = () => reject(req.error);
  });
}

export function hydrateOfflinePageUrl(page: OfflinePage): string | null {
  if (page.blobUrl) return page.blobUrl;
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return null;
  if (page.blob instanceof Blob && page.blob.size > 0) {
    const url = URL.createObjectURL(page.blob);
    page.blobUrl = url;
    return url;
  }
  return null;
}

export function revokeOfflinePageUrl(url: string | null | undefined): void {
  if (!url || typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') return;
  if (url.startsWith('blob:')) {
    try {
      URL.revokeObjectURL(url);
    } catch { /* ignore */ }
  }
}

export async function getOfflineChapter(
  chapterId: string,
  options?: { lazyUrls?: boolean }
): Promise<OfflineChapter | null> {
  if (!isOfflineSupported()) return null;
  const db = await openDb();
  const scopeUserId = getOfflineUserScope();

  return new Promise((resolve, reject) => {
    const tx = db.transaction('chapters', 'readonly');
    const store = tx.objectStore('chapters');
    const req = store.get(chapterId);

    req.onsuccess = () => {
      const record: OfflineChapter | undefined = req.result;
      if (!record) return resolve(null);
      if (record.userId && scopeUserId && record.userId !== scopeUserId) {
        return resolve(null);
      }
      if (options?.lazyUrls) {
        const coverBlobUrl =
          record.coverBlobUrl ||
          (record.coverBlob instanceof Blob && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
            ? URL.createObjectURL(record.coverBlob)
            : null);
        resolve({ ...record, coverBlobUrl });
        return;
      }
      resolve(hydrateChapterUrls(record));
    };
    req.onerror = () => reject(req.error);
  });
}

function hasIntactPageContent(page: OfflinePage | undefined | null): boolean {
  if (!page) return false;
  if (typeof Blob !== 'undefined' && page.blob instanceof Blob) {
    return page.blob.size > 0;
  }
  return Boolean(page.blobUrl);
}

export async function isChapterDownloaded(chapterId: string): Promise<boolean> {
  const chapter = await getOfflineChapter(chapterId);
  if (!chapter || !chapter.pages || chapter.pages.length === 0) {
    if (chapter) revokeOfflineChapterUrls(chapter);
    return false;
  }
  const intact = chapter.pages.every((p) => hasIntactPageContent(p));
  revokeOfflineChapterUrls(chapter);
  return intact;
}

export async function removeOfflineChapter(chapterId: string): Promise<void> {
  if (!isOfflineSupported()) return;
  const db = await openDb();

  return new Promise((resolve, reject) => {
    const tx = db.transaction('chapters', 'readwrite');
    const store = tx.objectStore('chapters');
    const req = store.delete(chapterId);

    req.onsuccess = () => {
      broadcastOfflineChange('delete', chapterId);
      resolve();
    };
    req.onerror = () => reject(req.error);
  });
}

export async function removeOfflineChapters(chapterIds: string[]): Promise<number> {
  if (!isOfflineSupported() || !Array.isArray(chapterIds) || chapterIds.length === 0) return 0;
  const uniqueIds = Array.from(new Set(chapterIds.filter(Boolean)));
  if (uniqueIds.length === 0) return 0;

  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('chapters', 'readwrite');
    const store = tx.objectStore('chapters');
    for (const id of uniqueIds) {
      store.delete(id);
    }
    tx.oncomplete = () => {
      broadcastOfflineChange('delete', uniqueIds[0]);
      resolve(uniqueIds.length);
    };
    tx.onerror = () => reject(tx.error);
  });
}

/**
 * Removes all downloaded chapters belonging to a specific work.
 * Returns the count of deleted chapters.
 */
export async function removeOfflineWork(workIdOrSlug: string): Promise<number> {
  if (!isOfflineSupported()) return 0;
  const allChapters = await getOfflineChapters();
  const toDelete = allChapters.filter(
    (c) => c.workId === workIdOrSlug || c.workSlug === workIdOrSlug
  );
  revokeOfflineChapterUrls(allChapters);
  if (!toDelete.length) return 0;

  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('chapters', 'readwrite');
    const store = tx.objectStore('chapters');
    for (const ch of toDelete) {
      store.delete(ch.chapterId);
    }
    tx.oncomplete = () => {
      broadcastOfflineChange('delete_all', undefined, workIdOrSlug);
      resolve(toDelete.length);
    };
    tx.onerror = () => reject(tx.error);
  });
}

/**
 * Clears all downloaded offline chapters from storage.
 */
export async function clearAllOfflineDownloads(): Promise<void> {
  if (!isOfflineSupported()) return;
  const db = await openDb();

  return new Promise((resolve, reject) => {
    const tx = db.transaction('chapters', 'readwrite');
    const store = tx.objectStore('chapters');
    const req = store.clear();
    req.onsuccess = () => {
      broadcastOfflineChange('delete_all');
      resolve();
    };
    req.onerror = () => reject(req.error);
  });
}

/**
 * Estimates storage size of a chapter in bytes (native Blob size or legacy base64 fallback).
 */
export function estimateChapterStorageBytes(chapter: OfflineChapter): number {
  let bytes = 0;
  if (typeof Blob !== 'undefined' && chapter.coverBlob instanceof Blob) {
    bytes += chapter.coverBlob.size;
  } else if (typeof chapter.coverByteLength === 'number' && chapter.coverByteLength > 0) {
    bytes += chapter.coverByteLength;
  } else if (chapter.coverBlobUrl && !chapter.coverBlobUrl.startsWith('blob:')) {
    bytes += Math.round(chapter.coverBlobUrl.length * 0.75);
  }

  if (chapter.pages && Array.isArray(chapter.pages)) {
    for (const p of chapter.pages) {
      if (typeof Blob !== 'undefined' && p.blob instanceof Blob) {
        bytes += p.blob.size;
      } else if (typeof p.byteLength === 'number' && p.byteLength > 0) {
        bytes += p.byteLength;
      } else if (p.blobUrl && !p.blobUrl.startsWith('blob:')) {
        bytes += Math.round(p.blobUrl.length * 0.75);
      }
    }
  }
  return bytes;
}

/**
 * Human-readable format for byte sizes (B, KB, MB, GB).
 */
export function formatStorageBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/**
 * Groups a flat list of OfflineChapters by work, sorting chapters numerically
 * and calculating aggregated storage metrics.
 */
export function groupOfflineChaptersByWork(chapters: OfflineChapter[]): DownloadedWorkGroup[] {
  const map = new Map<string, DownloadedWorkGroup>();

  for (const ch of chapters) {
    const workKey = ch.workId || ch.workSlug || 'unknown';
    let group = map.get(workKey);
    if (!group) {
      group = {
        workId: ch.workId,
        workTitle: ch.workTitle || 'Obra Desconhecida',
        workSlug: ch.workSlug || '',
        coverId: ch.coverId || null,
        coverBlobUrl: ch.coverBlobUrl || null,
        chaptersCount: 0,
        totalStorageBytes: 0,
        latestDownloadedAt: ch.downloadedAt,
        isFullyDownloaded: true,
        hasIncomplete: false,
        chapters: []
      };
      map.set(workKey, group);
    }

    if (ch.coverBlobUrl && !group.coverBlobUrl) {
      group.coverBlobUrl = ch.coverBlobUrl;
    }

    group.chapters.push(ch);
    group.chaptersCount++;

    const chBytes = estimateChapterStorageBytes(ch);
    group.totalStorageBytes += chBytes;

    if (new Date(ch.downloadedAt).getTime() > new Date(group.latestDownloadedAt).getTime()) {
      group.latestDownloadedAt = ch.downloadedAt;
    }

    const isIncomplete =
      !ch.pages || ch.pages.length === 0 || ch.pages.some((p) => !hasIntactPageContent(p));
    if (isIncomplete) {
      group.hasIncomplete = true;
      group.isFullyDownloaded = false;
    }
  }

  const groups = Array.from(map.values());

  // Sort chapters inside each group in correct numerical order (ascending)
  for (const g of groups) {
    g.chapters.sort((a, b) => {
      const orderA = chapterOrderKey({ displayNumber: a.number, title: a.title });
      const orderB = chapterOrderKey({ displayNumber: b.number, title: b.title });
      return orderA.localeCompare(orderB);
    });
  }

  // Sort groups by latestDownloadedAt descending (most recent first)
  groups.sort(
    (a, b) =>
      new Date(b.latestDownloadedAt).getTime() - new Date(a.latestDownloadedAt).getTime()
  );

  return groups;
}

export async function queueOfflineEvent(
  event: Omit<OfflineEvent, 'id' | 'timestamp'>
): Promise<void> {
  if (!isOfflineSupported()) return;
  const db = await openDb();

  const record: OfflineEvent = {
    ...event,
    userId: event.userId ?? getOfflineUserScope(),
    timestamp: Date.now()
  };

  return new Promise((resolve, reject) => {
    const tx = db.transaction('events', 'readwrite');
    const store = tx.objectStore('events');
    const req = store.add(record);

    req.onsuccess = () => {
      broadcastOfflineChange('save', event.chapterId, event.workId);
      resolve();
    };
    req.onerror = () => reject(req.error);
  });
}

let activeSyncPromise: Promise<number> | null = null;

export async function syncOfflineEvents(): Promise<number> {
  if (!isOfflineSupported() || (typeof navigator !== 'undefined' && !navigator.onLine)) return 0;
  if (activeSyncPromise) return activeSyncPromise;

  activeSyncPromise = (async () => {
    const db = await openDb();
    const currentUserId = getOfflineUserScope();

    const events: OfflineEvent[] = await new Promise((resolve, reject) => {
      const tx = db.transaction('events', 'readonly');
      const store = tx.objectStore('events');
      const req = store.getAll();

      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });

    if (!events.length) return 0;

    let syncedCount = 0;
    for (const ev of events) {
      if (ev.userId && currentUserId && ev.userId !== currentUserId) {
        // Stale event from a previous user scope: drop without syncing to current user
        if (ev.id !== undefined) {
          await new Promise<void>((resolve) => {
            const tx = db.transaction('events', 'readwrite');
            tx.objectStore('events').delete(ev.id!);
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
          });
        }
        continue;
      }

      try {
        const res = await fetch('/api/v1/events/read', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            workId: ev.workId,
            chapterId: ev.chapterId,
            page: ev.page,
            total: ev.total,
            completed: ev.type === 'CLAIM_XP'
          })
        });

        if ((res.ok || (res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 429)) && ev.id !== undefined) {
          await new Promise<void>((resolve) => {
            const tx = db.transaction('events', 'readwrite');
            tx.objectStore('events').delete(ev.id!);
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
          });
          if (res.ok) syncedCount++;
        } else if (res.status === 401) {
          break;
        }
      } catch {
        // Retain in queue for next sync opportunity
        break;
      }
    }

    return syncedCount;
  })().finally(() => {
    activeSyncPromise = null;
  });

  return activeSyncPromise;
}
