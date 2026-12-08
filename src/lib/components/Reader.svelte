<script lang="ts">
  import { onMount, onDestroy, untrack } from 'svelte';
  import { browser } from '$app/environment';
  import { goto, preloadData } from '$app/navigation';
  import { page } from '$app/state';
  import { SvelteSet, SvelteMap } from 'svelte/reactivity';
  import { adminWorkHref } from '$lib/admin-urls';
  import {
    ArrowLeft,
    ArrowRight,
    Maximize,
    ChevronDown,
    Flag,
    List,
    X,
    BookOpen,
    Download,
    CheckCircle2,
    Loader2,
    Search,
    ChevronLeft,
    ChevronRight,
    Sliders,
    PartyPopper,
    AlertTriangle,
    Trash2
  } from '@lucide/svelte';
  import ReaderPage from '$lib/components/ReaderPage.svelte';
  import Comments from '$lib/components/Comments.svelte';
  import ReportModal from '$lib/components/ReportModal.svelte';
  import ReadingProgressBar from '$lib/components/ReadingProgressBar.svelte';
  import ReaderSettingsModal from '$lib/components/ReaderSettingsModal.svelte';
  import { action } from '$lib/actions';
  import {
    saveChapterOffline,
    getOfflineChapter,
    isChapterDownloaded,
    removeOfflineChapter,
    revokeOfflineChapterUrls,
    hydrateOfflinePageUrl,
    revokeOfflinePageUrl,
    subscribeOfflineChanges,
    registerDownloadController,
    unregisterDownloadController,
    type OfflineChapter,
    type OfflinePage
  } from '$lib/offline-storage';
  import { getAdaptiveBudget, subscribePerfTier, type AdaptiveBudget } from '$lib/perf-tier';
  import {
    computeClientReaderVariantWidth,
    getMeasuredKbps,
    recordMeasuredThroughput,
    resolveReaderMediaUrl
  } from '$lib/reader-media';
  import { chapterIdentityLabel, chapterReaderHref } from '$lib/chapter-identity';
  import {
    loadReaderSettings,
    saveReaderSettings,
    subscribeReaderSettings,
    type ReaderSettings
  } from '$lib/reader-settings';
  import type { PageData } from '../../routes/ler/[id]/$types';

  let { data }: { data: PageData } = $props();

  // User authentication context
  const currentUser = $derived((page.data as any)?.user || (data as any)?.user);
  const currentProfile = $derived((page.data as any)?.profile || (data as any)?.profile);
  const isAuthenticated = $derived(Boolean(currentUser || currentProfile));
  const prevHref = $derived(chapterReaderHref(data.previous, '', data.chapter?.works?.slug));
  const nextHref = $derived(chapterReaderHref(data.next, '', data.chapter?.works?.slug));
  const workHref = $derived(
    data.preview
      ? (data.chapter?.work_id
          ? adminWorkHref({ id: data.chapter.work_id, slug: data.chapter?.works?.slug })
          : '/admin/obras')
      : (data.chapter?.works?.slug
          ? `/obra/${data.chapter.works.slug}`
          : (data.chapter?.work_id ? `/obra/${data.chapter.work_id}` : '/catalogo'))
  );

  // Settings State (seeded from SSR cookie when available to prevent hydration flash)
  let readerSettings = $state<ReaderSettings>(
    untrack(() => loadReaderSettings((data as any)?.readerSettings ?? null))
  );
  let showSettingsModal = $state(false);

  // Reader UI State
  const initialPageAnchor = $derived(
    data.progress?.page && !data.progress?.completed_at && data.pages?.length
      ? Math.min(data.pages.length, Math.max(1, Math.trunc(Number(data.progress.page))))
      : 1
  );
  let current = $state(untrack(() => initialPageAnchor));
  let notice = $state('');
  let fullscreen = $state(false);
  let uiVisible = $state(true);
  let showReportModal = $state(false);
  let showChaptersDrawer = $state(false);
  let chapterFilter = $state('');
  let isCommentsFocused = $state(false);

  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- non-reactive internal visibility tracking
  const visible = new Set<number>();
  let sending = false;
  let maxSeenPage = $state(1);

  // =========================================================================
  // INTELLIGENT ADAPTIVE PRELOADER (TURBO ENGINE V6)
  // =========================================================================
  const isAdultChapter = $derived((data.chapter?.works as any)?.content_rating === 'ADULT_18');
  let preloadedCount = $state(0);
  let preloadProgressPct = $state(0);
  let turboActive = $state(false);
  let turboFinished = $state(false);
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- non-reactive internal preloader bookkeeping
  const fetchedPages = new Set<string>();
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- non-reactive internal preloader bookkeeping
  const inFlightDownloads = new Map<string, Promise<void>>();
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- non-reactive internal preloader bookkeeping
  const inFlightControllers = new Map<string, { controller: AbortController; position: number }>();
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- non-reactive internal preloader bookkeeping
  const domPagePending = new Map<
    string,
    { promise: Promise<void>; resolve: () => void; reject: (err?: unknown) => void }
  >();
  let perfBudget = $state<AdaptiveBudget>(getAdaptiveBudget());
  let commentsMounted = $state(false);
  let drawerVisibleLimit = $state(80);
  const getDecodedImageWindow = () => perfBudget.readerDecodeWindow;
  const MAX_CONCURRENT_DECODES = 2;
  const TURBO_SCROLL_IDLE_MS = 185;

  function timeoutAbortSignal(ms: number): { signal: AbortSignal; clear: () => void } {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      try {
        controller.abort(new Error('Request timeout'));
      } catch {
        controller.abort();
      }
    }, ms);
    return {
      signal: controller.signal,
      clear: () => clearTimeout(timer)
    };
  }
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- non-reactive internal decode cache
  const decodedImageCache = new Map<string, HTMLImageElement>();
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- non-reactive internal decode tracking
  const inFlightDecodes = new Map<string, Promise<void>>();
  type DecodeQueueItem = {
    pageItem: { position: number; media_id: string; blobUrl?: string };
    priority: number;
    resolve: () => void;
    reject: (err?: unknown) => void;
  };
  let decodeQueue: DecodeQueueItem[] = [];
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- non-reactive internal decode queue
  const queuedDecodeIds = new Set<string>();
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- non-reactive internal decode controllers
  const activeDecodeControllers = new Map<string, { controller: AbortController; position: number }>();
  let activeDecodeCount = 0;
  let lastScrollAt = 0;
  let turboIdleTimer: ReturnType<typeof setTimeout> | null = null;
  const getAdultBlobLruMax = () => perfBudget.readerAdultBlobLru;
  const adultBlobUrls = new SvelteMap<string, string>();
  const adultFallbackDirect = new SvelteSet<string>();
  const offlineBlobUrls = new SvelteMap<string, string>();
  let hydratedOfflineChapter: OfflineChapter | null = null;
  const nextChapterDecodedImages: HTMLImageElement[] = [];
  let activePreloadWorkers = 0;
  let preloadAbortController: AbortController | null = null;
  let priorityTargetPage: number | null = null;
  let nextChapterPrefetchedId: string | null = null;
  let nextChapterWarmedPages = 0;
  let initialPageReady = $state(false);
  let initialPageTimer: ReturnType<typeof setTimeout> | null = null;
  let reactionsLoadedForChapterId: string | null = null;
  const ssrVariantWidth = untrack(() => Number((data as any)?.ssrImagePlan?.variantWidth || 0));
  let activeVariantWidth = $state(ssrVariantWidth);
  let measuredKbps = $state<number | null>(null);
  let page1ReadyMs = $state(0);
  let abortedCount = $state(0);
  let onlineRecoveries = $state(0);
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- non-reactive failed page tracking for online retry
  const failedMediaIds = new Set<string>();

  function getActiveVariantWidthForPrefs(): number {
    if (isAdultChapter || readerSettings.imageQuality === 'original') return 0;
    if (readerSettings.imageQuality === 'data-saver') return 540;
    return activeVariantWidth;
  }

  function pageMediaUrl(mediaId: string): string {
    return resolveReaderMediaUrl((data as any)?.mediaBaseUrl || '', mediaId, getActiveVariantWidthForPrefs());
  }

  // Real telemetry timestamps for load benchmarking
  let turboStartTime = 0;
  let turboTimeToFirstPage = 0;
  let turboTimeToFirst5Pages = 0;
  let turboTimeToComplete = 0;

  function updateTurboTelemetry() {
    if (typeof window === 'undefined') return;
    const mountedDomImgs =
      typeof document !== 'undefined' ? document.querySelectorAll('.reader-page img').length : 0;
    (window as any).__nox_turbo_metrics = {
      version: 'V7',
      active: turboActive,
      finished: turboFinished,
      initialPageReady,
      preloadedCount,
      decodedCount: decodedImageCache.size,
      mountedDomImgs,
      totalPages: data.pages?.length || 0,
      preloadProgressPct,
      activeWorkers: activePreloadWorkers,
      concurrency: getAdaptiveConcurrency(),
      activeVariantWidth: getActiveVariantWidthForPrefs(),
      ssrVariantWidth,
      measuredKbps,
      page1ReadyMs,
      abortedCount,
      onlineRecoveries,
      nextChapterPrefetchedId,
      nextChapterWarmedPages,
      timeToFirstPage: turboTimeToFirstPage,
      timeToFirst5Pages: turboTimeToFirst5Pages,
      timeToComplete: turboTimeToComplete,
      elapsed: turboStartTime > 0 ? Math.round(performance.now() - turboStartTime) : 0
    };
  }

  function getNetworkProfile() {
    if (typeof navigator === 'undefined') {
      return { saveData: false, effectiveType: '4g', cores: 4, ram: 4 };
    }
    const nav = navigator as any;
    const connection = nav?.connection || nav?.mozConnection || nav?.webkitConnection;
    return {
      saveData: Boolean(connection?.saveData),
      effectiveType: String(connection?.effectiveType || '4g'),
      cores: Number(nav?.hardwareConcurrency) || 4,
      ram: Number(nav?.deviceMemory) || 4
    };
  }

  function getAdaptiveConcurrency(): number {
    if (typeof window === 'undefined') return 1;
    if (readerSettings.preloadMode === 'eco') {
      return 1;
    }
    const kbps = measuredKbps ?? getMeasuredKbps();
    if (kbps && Number.isFinite(kbps) && kbps > 0) {
      if (kbps < 450) return 1;
      if (kbps < 2200) return Math.min(2, perfBudget.readerPrefetchConcurrency);
      if (kbps < 12000) return Math.min(4, perfBudget.readerPrefetchConcurrency);
    }
    return perfBudget.readerPrefetchConcurrency;
  }

  // Reactive Priority Queue
  let pendingQueue: Array<{ page: any; priority: number }> = [];
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- non-reactive internal queue bookkeeping
  const queuedMediaIds = new Set<string>();

  function calculatePagePriority(pagePos: number, currentPos: number, targetPos: number | null = priorityTargetPage): number {
    if (targetPos !== null && pagePos === targetPos) return 0;
    if (pagePos === currentPos) return 0;
    if (targetPos !== null && pagePos > targetPos && pagePos <= targetPos + 3) {
      return 1 + (pagePos - targetPos);
    }
    if (pagePos > currentPos && pagePos <= currentPos + 5) {
      return pagePos - currentPos;
    }
    if (pagePos === currentPos - 1) {
      return 6;
    }
    if (pagePos > currentPos + 5) {
      return 10 + (pagePos - currentPos);
    }
    return 5000 + (currentPos - pagePos);
  }

  export function reorderTurboQueue(currentPos: number, targetPos: number | null = priorityTargetPage) {
    if (!pendingQueue.length) return;
    for (const item of pendingQueue) {
      item.priority = calculatePagePriority(item.page.position, currentPos, targetPos);
    }
    pendingQueue.sort((a, b) => a.priority - b.priority);
  }

  function trackDecodedImage(mediaId: string, img: HTMLImageElement) {
    if (decodedImageCache.has(mediaId)) {
      decodedImageCache.delete(mediaId);
    }
    decodedImageCache.set(mediaId, img);
    const maxDecodes = getDecodedImageWindow();
    while (decodedImageCache.size > maxDecodes) {
      const oldest = decodedImageCache.keys().next().value;
      if (!oldest) break;
      decodedImageCache.delete(oldest);
    }
  }

  function resolveEffectiveBlobUrl(pageItem: { media_id: string; blobUrl?: string } | null | undefined): string | undefined {
    if (!pageItem) return undefined;
    return pageItem.blobUrl || offlineBlobUrls.get(pageItem.media_id) || adultBlobUrls.get(pageItem.media_id);
  }

  function resolvePageForRender<T extends { position: number; media_id: string; width: number; height: number; blobUrl?: string }>(
    pageItem: T
  ): T {
    const blobUrl = resolveEffectiveBlobUrl(pageItem);
    if (blobUrl && blobUrl !== pageItem.blobUrl) {
      return { ...pageItem, blobUrl };
    }
    return pageItem;
  }

  function shouldDeferDirectSrc(pageItem: { media_id: string; blobUrl?: string }): boolean {
    return isAdultChapter && !resolveEffectiveBlobUrl(pageItem) && !adultFallbackDirect.has(pageItem.media_id);
  }

  function setAdultBlobUrl(mediaId: string, objUrl: string) {
    if (adultBlobUrls.has(mediaId)) {
      const prev = adultBlobUrls.get(mediaId);
      if (prev && prev !== objUrl && prev.startsWith('blob:')) {
        try {
          URL.revokeObjectURL(prev);
        } catch { /* ignore */ }
      }
      adultBlobUrls.delete(mediaId);
    }
    adultBlobUrls.set(mediaId, objUrl);

    const currentMediaId = data.pages?.[current - 1]?.media_id;
    const maxAdultBlobs = getAdultBlobLruMax();
    while (adultBlobUrls.size > maxAdultBlobs) {
      let evictKey: string | undefined;
      for (const k of adultBlobUrls.keys()) {
        if (k !== currentMediaId && k !== mediaId) {
          evictKey = k;
          break;
        }
      }
      if (!evictKey) evictKey = adultBlobUrls.keys().next().value;
      if (!evictKey) break;
      const evictUrl = adultBlobUrls.get(evictKey);
      adultBlobUrls.delete(evictKey);
      decodedImageCache.delete(evictKey);
      fetchedPages.delete(evictKey);
      if (evictUrl && evictUrl.startsWith('blob:')) {
        try {
          URL.revokeObjectURL(evictUrl);
        } catch { /* ignore */ }
      }
    }
  }

  function isInDecodeWindow(pagePos: number, currentPos: number, targetPos: number | null = priorityTargetPage): boolean {
    const anchor = targetPos ?? currentPos;
    return pagePos >= anchor - 1 && pagePos <= anchor + 3;
  }

  function calculateDecodePriority(pagePos: number, currentPos: number, targetPos: number | null = priorityTargetPage): number {
    const anchor = targetPos ?? currentPos;
    if (pagePos === anchor) return 0;
    if (pagePos === anchor + 1) return 1;
    if (pagePos === anchor + 2) return 2;
    if (pagePos === anchor - 1) return 3;
    if (pagePos > anchor + 2) return 4 + (pagePos - anchor - 2);
    return 10 + (anchor - pagePos);
  }

  function pruneStaleDecodes(currentPos: number, targetPos: number | null = priorityTargetPage) {
    const anchor = targetPos ?? currentPos;
    for (const [mediaId, entry] of activeDecodeControllers.entries()) {
      if (Math.abs(entry.position - anchor) > 4) {
        entry.controller.abort();
        activeDecodeControllers.delete(mediaId);
      }
    }
    if (decodeQueue.length > 0) {
      const kept: DecodeQueueItem[] = [];
      for (const item of decodeQueue) {
        if (isInDecodeWindow(item.pageItem.position, currentPos, targetPos)) {
          item.priority = calculateDecodePriority(item.pageItem.position, currentPos, targetPos);
          kept.push(item);
        } else {
          queuedDecodeIds.delete(item.pageItem.media_id);
          inFlightDecodes.delete(item.pageItem.media_id);
          item.resolve();
        }
      }
      kept.sort((a, b) => a.priority - b.priority);
      decodeQueue = kept;
    }
  }

  function clearDecodeQueue() {
    for (const entry of activeDecodeControllers.values()) {
      entry.controller.abort();
    }
    activeDecodeControllers.clear();
    for (const item of decodeQueue) {
      queuedDecodeIds.delete(item.pageItem.media_id);
      inFlightDecodes.delete(item.pageItem.media_id);
      item.resolve();
    }
    decodeQueue = [];
    activeDecodeCount = 0;
  }

  function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new DOMException('Aborted', 'AbortError'));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  function loadAndDecodeImageUrl(src: string, mediaId: string, signal?: AbortSignal): Promise<HTMLImageElement> {
    if (signal?.aborted) {
      return Promise.reject(new DOMException('Aborted', 'AbortError'));
    }
    return new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.decoding = 'async';
      let settled = false;

      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        img.onload = null;
        img.onerror = null;
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        img.src = '';
        reject(new DOMException('Aborted', 'AbortError'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        img.src = '';
        reject(new Error('Image load timeout'));
      }, 10000);

      const handleSuccess = () => {
        if (settled) return;
        settled = true;
        cleanup();
        trackDecodedImage(mediaId, img);
        if ('decode' in img) {
          img.decode().then(() => resolve(img)).catch(() => resolve(img));
        } else {
          resolve(img);
        }
      };

      img.onload = handleSuccess;
      img.onerror = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('Image decode error'));
      };
      img.src = src;
      if (img.complete && img.naturalWidth > 0) {
        handleSuccess();
      }
    });
  }

  function pumpDecodeQueue() {
    if (!browser) return;
    const parentSignal = preloadAbortController?.signal;
    if (parentSignal?.aborted) return;

    pruneStaleDecodes(current, priorityTargetPage);

    while (activeDecodeCount < MAX_CONCURRENT_DECODES && decodeQueue.length > 0) {
      const next = decodeQueue.shift();
      if (!next) break;
      const { pageItem, resolve } = next;
      const mediaId = pageItem.media_id;
      queuedDecodeIds.delete(mediaId);

      if (
        !mediaId ||
        decodedImageCache.has(mediaId) ||
        !isInDecodeWindow(pageItem.position, current, priorityTargetPage)
      ) {
        inFlightDecodes.delete(mediaId);
        resolve();
        continue;
      }

      const blobUrl = resolveEffectiveBlobUrl(pageItem);
      if (isAdultChapter && !blobUrl && !adultFallbackDirect.has(mediaId)) {
        inFlightDecodes.delete(mediaId);
        resolve();
        continue;
      }

      const src = blobUrl || pageMediaUrl(mediaId);

      const reqController = new AbortController();
      const onParentAbort = () => reqController.abort();
      parentSignal?.addEventListener('abort', onParentAbort, { once: true });
      activeDecodeControllers.set(mediaId, { controller: reqController, position: pageItem.position });
      activeDecodeCount++;

      void loadAndDecodeImageUrl(src, mediaId, reqController.signal)
        .then(() => {})
        .catch(() => {})
        .finally(() => {
          parentSignal?.removeEventListener('abort', onParentAbort);
          activeDecodeControllers.delete(mediaId);
          activeDecodeCount = Math.max(0, activeDecodeCount - 1);
          inFlightDecodes.delete(mediaId);
          resolve();
          if (!parentSignal?.aborted) {
            pumpDecodeQueue();
          }
        });
    }
  }

  async function ensureDecoded(pageItem: { position: number; media_id: string; blobUrl?: string }, signal?: AbortSignal): Promise<void> {
    if (!browser || !pageItem?.media_id || signal?.aborted) return;
    const mediaId = pageItem.media_id;
    const existing = decodedImageCache.get(mediaId);
    if (existing) {
      trackDecodedImage(mediaId, existing);
      return;
    }
    if (!isInDecodeWindow(pageItem.position, current, priorityTargetPage)) {
      return;
    }
    const existingDecode = inFlightDecodes.get(mediaId);
    if (existingDecode) {
      await existingDecode;
      return;
    }

    const blobUrl = resolveEffectiveBlobUrl(pageItem);
    if (isAdultChapter && !blobUrl && !adultFallbackDirect.has(mediaId)) {
      return;
    }

    let resolveFn!: () => void;
    let rejectFn!: (err?: unknown) => void;
    const decodePromise = new Promise<void>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    inFlightDecodes.set(mediaId, decodePromise);
    queuedDecodeIds.add(mediaId);
    decodeQueue.push({
      pageItem,
      priority: calculateDecodePriority(pageItem.position, current, priorityTargetPage),
      resolve: resolveFn,
      reject: rejectFn
    });
    pumpDecodeQueue();
    await decodePromise;
  }

  function handleReaderPageImgStart(mediaId: string, _position: number) {
    if (!mediaId || fetchedPages.has(mediaId) || inFlightDownloads.has(mediaId)) return;
    let resolveFn!: () => void;
    let rejectFn!: (err?: unknown) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });
    domPagePending.set(mediaId, { promise, resolve: resolveFn, reject: rejectFn });
    inFlightDownloads.set(mediaId, promise);
  }

  function handleReaderPageImgLoad(
    mediaId: string,
    position: number,
    img: HTMLImageElement,
    timing?: { transferSize: number; durationMs: number; loadedSrc: string }
  ) {
    if (!mediaId) return;
    failedMediaIds.delete(mediaId);
    if (timing && timing.transferSize > 0 && timing.durationMs > 0) {
      const updatedKbps = recordMeasuredThroughput(
        timing.transferSize,
        timing.durationMs,
        perfBudget,
        getActiveVariantWidthForPrefs()
      );
      if (updatedKbps !== null) {
        measuredKbps = Math.round(updatedKbps);
        if (readerSettings.imageQuality === 'auto' && !isAdultChapter) {
          const nextW = computeClientReaderVariantWidth({
            imageQuality: readerSettings.imageQuality,
            perfBudget,
            measuredKbps: updatedKbps,
            viewportWidth: typeof window !== 'undefined' ? window.innerWidth || 1024 : 1024,
            isAdultChapter
          });
          if (nextW > 0 && (activeVariantWidth === 0 || nextW < activeVariantWidth)) {
            activeVariantWidth = nextW;
          }
        }
      }
    }
    if (!initialPageReady && (position === initialPageAnchor || position === current || position === 1)) {
      initialPageReady = true;
      if (turboStartTime > 0 && !page1ReadyMs) {
        page1ReadyMs = Math.round(performance.now() - turboStartTime);
      }
      if (initialPageTimer) {
        clearTimeout(initialPageTimer);
        initialPageTimer = null;
      }
    }
    trackDecodedImage(mediaId, img);
    recordPreloadedPage(mediaId);
    const pending = domPagePending.get(mediaId);
    if (pending) {
      domPagePending.delete(mediaId);
      inFlightDownloads.delete(mediaId);
      pending.resolve();
      if (pendingQueue.length > 0 && !preloadAbortController?.signal.aborted) {
        pumpPrefetchQueue();
      }
    }
    if (initialPageReady) {
      if (pendingQueue.length > 0 && !preloadAbortController?.signal.aborted) {
        pumpPrefetchQueue();
      }
      void maybePrefetchNextChapter(current);
    }
  }

  function handleReaderPageImgError(mediaId: string, _position: number) {
    if (!mediaId) return;
    const pending = domPagePending.get(mediaId);
    if (pending) {
      domPagePending.delete(mediaId);
      inFlightDownloads.delete(mediaId);
      pending.reject(new Error('ReaderPage img load error'));
      if (pendingQueue.length > 0 && !preloadAbortController?.signal.aborted) {
        pumpPrefetchQueue();
      }
    }
  }

  function recordPreloadedPage(mediaId: string) {
    fetchedPages.add(mediaId);
    preloadedCount = fetchedPages.size;
    const total = Math.max(1, data.pages?.length || 1);
    preloadProgressPct = Math.min(100, Math.round((preloadedCount / total) * 100));

    const now = performance.now();
    if (preloadedCount === 1 && !turboTimeToFirstPage && turboStartTime > 0) {
      turboTimeToFirstPage = Math.round(now - turboStartTime);
    }
    if (preloadedCount >= Math.min(5, total) && !turboTimeToFirst5Pages && turboStartTime > 0) {
      turboTimeToFirst5Pages = Math.round(now - turboStartTime);
    }
    if (preloadedCount >= total && !turboTimeToComplete && turboStartTime > 0) {
      turboTimeToComplete = Math.round(now - turboStartTime);
      turboFinished = true;
    }
    updateTurboTelemetry();
  }

  async function streamPreloadPage(pageItem: any, parentSignal: AbortSignal): Promise<void> {
    if (parentSignal.aborted || !pageItem?.media_id) return;
    const mediaId = pageItem.media_id;
    const mediaUrl = pageMediaUrl(mediaId);

    if (fetchedPages.has(mediaId)) {
      if (isInDecodeWindow(pageItem.position, current, priorityTargetPage)) {
        await ensureDecoded(pageItem, parentSignal);
      }
      return;
    }

    if (inFlightDownloads.has(mediaId)) {
      try {
        await inFlightDownloads.get(mediaId);
        if (!parentSignal.aborted && fetchedPages.has(mediaId) && isInDecodeWindow(pageItem.position, current, priorityTargetPage)) {
          await ensureDecoded(pageItem, parentSignal);
        }
      } catch {
        // Preload failure ignored
      }
      return;
    }

    const reqController = new AbortController();
    const onParentAbort = () => reqController.abort();
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
    inFlightControllers.set(mediaId, { controller: reqController, position: pageItem.position });

    const downloadPromise = (async () => {
      try {
        const reqSignal = reqController.signal;

        for (let attempt = 0; attempt <= 2; attempt++) {
          if (reqSignal.aborted) return;

          try {
            const existingBlob = resolveEffectiveBlobUrl(pageItem);
            if (existingBlob) {
              recordPreloadedPage(mediaId);
              if (isInDecodeWindow(pageItem.position, current, priorityTargetPage)) {
                await ensureDecoded({ ...pageItem, blobUrl: existingBlob }, reqSignal);
              }
              return;
            }

            if (!isAdultChapter && typeof caches !== 'undefined') {
              try {
                const cached = await caches.match(mediaUrl);
                if (cached && cached.ok) {
                  recordPreloadedPage(mediaId);
                  if (isInDecodeWindow(pageItem.position, current, priorityTargetPage)) {
                    await ensureDecoded(pageItem, reqSignal);
                  }
                  return;
                }
              } catch {
                // Cache lookup error ignored
              }
            }

            if (isAdultChapter) {
              const fetchTimeout = timeoutAbortSignal(12000);
              try {
                const fetchSignal = (AbortSignal as any).any
                  ? (AbortSignal as any).any([reqSignal, fetchTimeout.signal])
                  : reqSignal;
                const isNear = isInDecodeWindow(pageItem.position, current, priorityTargetPage);
                const res = await fetch(mediaUrl, {
                  signal: fetchSignal,
                  credentials: 'same-origin',
                  priority: (isNear ? 'high' : 'low') as any
                });
                if (!res.ok) {
                  throw new Error(`HTTP ${res.status}`);
                }
                const blob = await res.blob();
                if (reqSignal.aborted) return;
                if (!(blob instanceof Blob) || blob.size <= 0) {
                  throw new Error('Empty adult page blob');
                }
                const objUrl = URL.createObjectURL(blob);
                setAdultBlobUrl(mediaId, objUrl);
                recordPreloadedPage(mediaId);
                if (isInDecodeWindow(pageItem.position, current, priorityTargetPage)) {
                  await ensureDecoded({ ...pageItem, blobUrl: objUrl }, reqSignal);
                }
                return;
              } finally {
                fetchTimeout.clear();
              }
            }

            if (isInDecodeWindow(pageItem.position, current, priorityTargetPage)) {
              await ensureDecoded(pageItem, reqSignal);
            } else {
              const slowTimeoutMs =
                (measuredKbps !== null && measuredKbps < 450) || perfBudget.isUltraSlowNetwork
                  ? 35000
                  : (measuredKbps !== null && measuredKbps < 2200) || perfBudget.isConstrainedNetwork
                    ? 25000
                    : 12000;
              const fetchTimeout = timeoutAbortSignal(slowTimeoutMs);
              const tFetch0 = performance.now();
              try {
                const fetchSignal = (AbortSignal as any).any
                  ? (AbortSignal as any).any([reqSignal, fetchTimeout.signal])
                  : reqSignal;
                const res = await fetch(mediaUrl, {
                  signal: fetchSignal,
                  cache: 'force-cache',
                  priority: 'low' as any
                });
                if (!res.ok && res.status >= 400) {
                  throw new Error(`HTTP ${res.status}`);
                }
                let receivedBytes = Number(res.headers.get('content-length') || 0);
                let countedBytes = 0;
                const bodyReader = res.body?.getReader?.();
                if (bodyReader) {
                  while (!reqSignal.aborted) {
                    const { done, value } = await bodyReader.read();
                    if (done) break;
                    if (value) countedBytes += value.byteLength;
                  }
                } else {
                  const ab = await res.arrayBuffer();
                  countedBytes = ab.byteLength;
                }
                const dlBytes = countedBytes || receivedBytes;
                const dlMs = performance.now() - tFetch0;
                if (dlBytes > 0 && dlMs > 0) {
                  const updatedKbps = recordMeasuredThroughput(dlBytes, dlMs, perfBudget, getActiveVariantWidthForPrefs());
                  if (updatedKbps !== null) measuredKbps = Math.round(updatedKbps);
                }
              } finally {
                fetchTimeout.clear();
              }
            }

            if (!reqSignal.aborted) {
              failedMediaIds.delete(mediaId);
              recordPreloadedPage(mediaId);
            }
            return;
          } catch (err: any) {
            if (reqSignal.aborted || err?.name === 'AbortError') return;
            if (attempt < 2) {
              await sleepWithSignal(300 * (attempt + 1), reqSignal).catch(() => {});
            } else {
              failedMediaIds.add(mediaId);
              if (isAdultChapter) adultFallbackDirect.add(mediaId);
            }
          }
        }
      } finally {
        parentSignal.removeEventListener('abort', onParentAbort);
        inFlightControllers.delete(mediaId);
        inFlightDownloads.delete(mediaId);
        updateTurboTelemetry();
      }
    })();

    inFlightDownloads.set(mediaId, downloadPromise);
    return downloadPromise;
  }

  function isTurboScrollIdle(): boolean {
    return lastScrollAt === 0 || performance.now() - lastScrollAt > 180;
  }

  function isFarTurboPage(pagePos: number, curPos: number, targetPos: number | null = priorityTargetPage): boolean {
    const anchor = targetPos ?? curPos;
    return pagePos > anchor + 5 || pagePos < anchor - 1;
  }

  function scheduleTurboIdlePump() {
    if (typeof window === 'undefined' || preloadAbortController?.signal.aborted) return;
    if (turboIdleTimer) clearTimeout(turboIdleTimer);
    const elapsed = lastScrollAt > 0 ? performance.now() - lastScrollAt : TURBO_SCROLL_IDLE_MS;
    const delay = Math.max(20, TURBO_SCROLL_IDLE_MS - elapsed);
    turboIdleTimer = setTimeout(() => {
      turboIdleTimer = null;
      if (!preloadAbortController?.signal.aborted) {
        pumpPrefetchQueue();
      }
    }, delay);
  }

  function enqueueChapterPages(curPos: number, targetPos: number | null = priorityTargetPage) {
    if (typeof window === 'undefined' || !data.pages?.length) return;
    const isEco = readerSettings.preloadMode === 'eco';
    const anchor = targetPos ?? curPos;
    const lookahead = isEco
      ? Math.min(3, perfBudget.readerPrefetchLookahead)
      : perfBudget.readerPrefetchLookahead;
    const minPos = anchor - Math.min(isEco ? 1 : 2, perfBudget.readerDomWindowBack);
    const maxPos = anchor + lookahead;

    // Prune stale queue items outside the bounded sliding window
    if (pendingQueue.length > 0) {
      const kept: typeof pendingQueue = [];
      for (const item of pendingQueue) {
        const pos = item.page?.position;
        if (typeof pos === 'number' && pos >= minPos && pos <= maxPos) {
          kept.push(item);
        } else if (item.page?.media_id) {
          queuedMediaIds.delete(item.page.media_id);
        }
      }
      pendingQueue = kept;
    }

    for (const p of data.pages) {
      if (!p?.media_id || queuedMediaIds.has(p.media_id)) continue;
      const inWindow = p.position >= minPos && p.position <= maxPos;
      if (!inWindow) continue;
      if (fetchedPages.has(p.media_id) && (!isInDecodeWindow(p.position, curPos, targetPos) || decodedImageCache.has(p.media_id))) {
        continue;
      }
      queuedMediaIds.add(p.media_id);
      pendingQueue.push({
        page: p,
        priority: calculatePagePriority(p.position, curPos, targetPos)
      });
    }
    pendingQueue.sort((a, b) => a.priority - b.priority);
  }

  function pumpPrefetchQueue() {
    if (typeof window === 'undefined' || !data.pages?.length) return;
    if (!preloadAbortController || preloadAbortController.signal.aborted) {
      preloadAbortController = new AbortController();
    }
    const signal = preloadAbortController.signal;
    const maxConcurrency = initialPageReady
      ? getAdaptiveConcurrency()
      : 0;

    if (maxConcurrency <= 0) {
      updateTurboTelemetry();
      return;
    }

    while (activePreloadWorkers < maxConcurrency && pendingQueue.length > 0 && !signal.aborted) {
      const peek = pendingQueue[0];
      if (!peek) break;

      const peekMediaId = peek.page?.media_id;
      if (
        !peekMediaId ||
        (fetchedPages.has(peekMediaId) &&
          (!isInDecodeWindow(peek.page.position, current, priorityTargetPage) || decodedImageCache.has(peekMediaId)))
      ) {
        pendingQueue.shift();
        if (peekMediaId) queuedMediaIds.delete(peekMediaId);
        continue;
      }

      if (isFarTurboPage(peek.page.position, current, priorityTargetPage)) {
        if (!isTurboScrollIdle()) {
          scheduleTurboIdlePump();
          break;
        }
        const farLimit = perfBudget.tier >= 2 ? maxConcurrency : Math.min(2, maxConcurrency);
        if (activePreloadWorkers >= farLimit || inFlightDownloads.size >= farLimit) {
          break;
        }
      }

      const nextItem = pendingQueue.shift();
      if (!nextItem) break;
      const mediaId = nextItem.page?.media_id;
      if (mediaId) queuedMediaIds.delete(mediaId);
      if (!mediaId) continue;

      activePreloadWorkers++;
      turboActive = true;
      updateTurboTelemetry();

      void streamPreloadPage(nextItem.page, signal).finally(() => {
        activePreloadWorkers = Math.max(0, activePreloadWorkers - 1);
        if (!signal.aborted) {
          pumpPrefetchQueue();
        }
        if (activePreloadWorkers === 0) {
          turboActive = false;
          updateTurboTelemetry();
        }
      });
    }

    if (activePreloadWorkers === 0) {
      turboActive = false;
      updateTurboTelemetry();
    }
  }

  async function maybePrefetchNextChapter(curPos: number) {
    if (typeof window === 'undefined' || data.preview || !data.next?.id || !data.pages?.length) return;
    if (nextChapterPrefetchedId === data.next.id) return;
    if (readerSettings.preloadMode === 'eco') return;
    if (perfBudget.readerNextChapterPages <= 0 || perfBudget.isUltraSlowNetwork) return;

    const { saveData, effectiveType } = getNetworkProfile();
    if (saveData || effectiveType === 'slow-2g' || effectiveType === '2g') return;

    const total = Math.max(1, data.pages.length);
    const ratio = curPos / total;
    const chapterReadyAhead = preloadedCount >= total && total > 0 && perfBudget.tier >= 2;
    if (!chapterReadyAhead && curPos < total - 4 && ratio < 0.55) return;

    const targetChapterId = data.next.id;
    nextChapterPrefetchedId = targetChapterId;
    if (!preloadAbortController || preloadAbortController.signal.aborted) {
      preloadAbortController = new AbortController();
    }
    const signal = preloadAbortController.signal;

    try {
      // Metadata, SvelteKit route data & bounded first-page decode warm-up only; NEVER calls /view or /api/action.
      if (!perfBudget.isConstrainedNetwork && nextHref) {
        void preloadData(nextHref).catch(() => {});
      }
      const nextW = getActiveVariantWidthForPrefs();
      const pagesApiUrl = `/api/chapters/${encodeURIComponent(targetChapterId)}/pages${nextW > 0 ? `?w=${nextW}` : ''}`;
      const res = await fetch(pagesApiUrl, {
        signal,
        credentials: 'same-origin',
        priority: 'low' as any
      });
      if (!res.ok || signal.aborted) return;
      const payload = (await res.json().catch(() => null)) as { pages?: Array<{ media_id?: string; url?: string }> } | null;
      const nextPages = Array.isArray(payload?.pages)
        ? payload.pages.slice(0, perfBudget.readerNextChapterPages)
        : [];
      await Promise.all(
        nextPages.map(async (np) => {
          if (signal.aborted) return;
          const url = np?.url || (np?.media_id ? pageMediaUrl(np.media_id) : '');
          if (!url) return;
          try {
            if (!isAdultChapter) {
              const img = await loadAndDecodeImageUrl(url, `next:${np?.media_id || url}`, signal);
              nextChapterDecodedImages.push(img);
              nextChapterWarmedPages++;
            } else {
              const imgRes = await fetch(url, { signal, credentials: 'same-origin', priority: 'low' as any });
              if (imgRes.ok) {
                await imgRes.arrayBuffer();
                nextChapterWarmedPages++;
              }
            }
            updateTurboTelemetry();
          } catch {
            // Non-blocking next-chapter prefetch
          }
        })
      );
    } catch {
      if (!signal.aborted) {
        nextChapterPrefetchedId = null;
      }
    }
  }

  function prioritizePrefetchTarget(targetPos: number) {
    priorityTargetPage = targetPos;
    // Abort stale far-away in-flight requests immediately (<10ms) to free worker slots
    for (const [mediaId, entry] of inFlightControllers.entries()) {
      if (Math.abs(entry.position - targetPos) > 8) {
        entry.controller.abort();
        abortedCount++;
        inFlightControllers.delete(mediaId);
        inFlightDownloads.delete(mediaId);
      }
    }
    pruneStaleDecodes(current, targetPos);
    enqueueChapterPages(current, targetPos);
    reorderTurboQueue(current, targetPos);
    pumpPrefetchQueue();
  }

  function updateSlidingWindowPreload(curPos: number) {
    if (typeof window === 'undefined' || !data.pages?.length) return;
    pruneStaleDecodes(curPos, priorityTargetPage);
    enqueueChapterPages(curPos, priorityTargetPage);
    reorderTurboQueue(curPos, priorityTargetPage);
    pumpPrefetchQueue();

    // Ensure already-fetched/cached pages inside the active decode window are pre-decoded in priority order
    const signal = preloadAbortController?.signal;
    const decodeCandidates: any[] = [];
    for (const p of data.pages) {
      if (!p?.media_id) continue;
      if (isInDecodeWindow(p.position, curPos, priorityTargetPage)) {
        if ((fetchedPages.has(p.media_id) || resolveEffectiveBlobUrl(p)) && !decodedImageCache.has(p.media_id)) {
          decodeCandidates.push(p);
        }
      }
    }
    decodeCandidates.sort(
      (a, b) =>
        calculateDecodePriority(a.position, curPos, priorityTargetPage) -
        calculateDecodePriority(b.position, curPos, priorityTargetPage)
    );
    for (const p of decodeCandidates) {
      void ensureDecoded(p, signal);
    }

    void maybePrefetchNextChapter(curPos);
  }

  function syncOfflineWindowUrls(curPos: number) {
    const ch = hydratedOfflineChapter;
    if (!ch?.pages?.length) return;
    const minHydrate = curPos - perfBudget.readerDomWindowBack - 2;
    const maxHydrate = curPos + perfBudget.readerDomWindowAhead + 2;
    const evictDist = Math.max(12, perfBudget.readerDomWindowAhead + 4);

    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- short-lived lookup map
    const posByMediaId = new Map<string, number>();
    for (const dp of data.pages || []) {
      if (dp?.media_id) posByMediaId.set(dp.media_id, dp.position);
    }

    for (let i = 0; i < ch.pages.length; i++) {
      const p: OfflinePage = ch.pages[i];
      if (!p?.mediaId) continue;
      const pos = posByMediaId.get(p.mediaId) ?? i + 1;
      if (pos >= minHydrate && pos <= maxHydrate) {
        if (!offlineBlobUrls.has(p.mediaId)) {
          const url = hydrateOfflinePageUrl(p);
          if (url) offlineBlobUrls.set(p.mediaId, url);
        }
      } else if (Math.abs(pos - curPos) > evictDist) {
        if (offlineBlobUrls.has(p.mediaId)) {
          const old = offlineBlobUrls.get(p.mediaId);
          offlineBlobUrls.delete(p.mediaId);
          revokeOfflinePageUrl(old);
          p.blobUrl = undefined;
        }
      }
    }
  }

  $effect(() => {
    const cur = current;
    const downloaded = isDownloadedOffline;
    void perfBudget.readerDomWindowAhead;
    if (browser && downloaded && hydratedOfflineChapter) {
      syncOfflineWindowUrls(cur);
    }
  });

  function startTurboPreloader() {
    if (typeof window === 'undefined' || !data.pages?.length) return;
    turboStartTime = performance.now();
    if (!initialPageReady && !initialPageTimer) {
      const failsafeMs = perfBudget.isUltraSlowNetwork
        ? 14000
        : perfBudget.isConstrainedNetwork
          ? 8000
          : perfBudget.tier <= 2
            ? 3500
            : 1500;
      initialPageTimer = setTimeout(() => {
        initialPageTimer = null;
        if (!initialPageReady) {
          initialPageReady = true;
          pumpPrefetchQueue();
        }
      }, failsafeMs);
    }
    updateSlidingWindowPreload(current);
  }

  // Re-rank queue & check next-chapter prefetch whenever active viewing page updates
  $effect(() => {
    const cur = current;
    if (!browser) return;
    if (priorityTargetPage === cur) {
      priorityTargetPage = null;
    }
    updateSlidingWindowPreload(cur);
  });

  // =========================================================================
  // REINVENTED CHAPTER REACTIONS ("VIBE DO CAPÍTULO")
  // =========================================================================
  const REACTION_CONFIG = [
    { id: 'fire', emoji: '🔥', label: 'Épico', vibe: 'Cenas insanas', color: '#f97316' },
    { id: 'heart', emoji: '❤️', label: 'Amei', vibe: 'Coração quentinho', color: '#ef4444' },
    { id: 'shock', emoji: '😱', label: 'Chocado', vibe: 'Plot twist brutal', color: '#a855f7' },
    { id: 'laugh', emoji: '😂', label: 'Hilário', vibe: 'Morri de rir', color: '#eab308' },
    { id: 'cry', emoji: '😭', label: 'Emocionante', vibe: 'Lágrimas reais', color: '#3b82f6' }
  ];

  let reactionCounts = $state<Record<string, number>>({});
  let userReactions = new SvelteSet<string>();
  let reactionsLoading = $state(false);
  let justReactedEmoji = $state<string | null>(null);

  let totalReactionVotes = $derived(
    Object.values(reactionCounts).reduce((acc, v) => acc + (v || 0), 0)
  );

  function getReactionPercentage(emojiId: string): number {
    if (totalReactionVotes <= 0) return 0;
    return Math.round(((reactionCounts[emojiId] || 0) / totalReactionVotes) * 100);
  }

  async function loadReactions(chapterId: string) {
    if (!chapterId || typeof window === 'undefined' || reactionsLoadedForChapterId === chapterId) return;
    reactionsLoadedForChapterId = chapterId;
    try {
      const res = await fetch(`/api/chapter-reactions?chapterId=${encodeURIComponent(chapterId)}`);
      if (res.ok) {
        const d = await res.json();
        reactionCounts = d.counts || {};
        userReactions = new SvelteSet(d.userReactions || []);
      } else {
        reactionsLoadedForChapterId = null;
      }
    } catch {
      reactionsLoadedForChapterId = null;
    }
  }

  async function toggleReaction(emoji: string) {
    if (!data.chapter?.id || reactionsLoading || typeof window === 'undefined') return;
    reactionsLoading = true;
    const had = userReactions.has(emoji);
    const newSet = new SvelteSet(userReactions);
    const newCounts = { ...reactionCounts };

    if (had) {
      newSet.delete(emoji);
      newCounts[emoji] = Math.max(0, (newCounts[emoji] || 1) - 1);
    } else {
      newSet.add(emoji);
      newCounts[emoji] = (newCounts[emoji] || 0) + 1;
      justReactedEmoji = emoji;
      setTimeout(() => { justReactedEmoji = null; }, 1000);
    }
    userReactions = newSet;
    reactionCounts = newCounts;

    try {
      const res = await fetch('/api/chapter-reactions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chapterId: data.chapter.id, emoji })
      });
      if (res.ok) {
        const d = await res.json();
        reactionCounts = d.counts || {};
        userReactions = new SvelteSet(d.userReactions || []);
        if (!had && isAuthenticated) {
          window.dispatchEvent(new CustomEvent('nox:achievement-check'));
        }
      }
    } catch {
      // Keep optimistic state
    } finally {
      reactionsLoading = false;
    }
  }

  // =========================================================================
  // OFFLINE DOWNLOAD HANDLING & SYNC
  // =========================================================================
  let downloadingOffline = $state(false);
  let isDownloadedOffline = $state(false);
  let showDeleteDownloadModal = $state(false);
  let downloadController: AbortController | null = null;
  let unsubscribeOfflineSync: (() => void) | null = null;

  function handleOfflineButtonClick() {
    if (downloadingOffline) {
      handleCancelDownload();
    } else if (isDownloadedOffline) {
      showDeleteDownloadModal = true;
    } else {
      handleDownloadChapter();
    }
  }

  async function handleDownloadChapter() {
    if (downloadingOffline || !data.chapter || !data.pages?.length) return;
    downloadingOffline = true;
    downloadController = new AbortController();
    registerDownloadController(data.chapter.id, downloadController);
    notice = 'Iniciando download do capítulo para leitura offline...';

    try {
      await saveChapterOffline(
        data.chapter,
        data.chapter.works || { title: 'Obra', slug: '' },
        data.pages,
        (loaded, total) => {
          notice = `Baixando para offline: ${loaded}/${total} páginas... (toque para cancelar)`;
        },
        downloadController.signal
      );
      isDownloadedOffline = true;

      // Hydrate active-window local blobs lazily for zero-latency instant offline reading
      const off = await getOfflineChapter(data.chapter.id, { lazyUrls: true });
      if (off?.pages?.length) {
        if (hydratedOfflineChapter) revokeOfflineChapterUrls(hydratedOfflineChapter);
        hydratedOfflineChapter = off;
        offlineBlobUrls.clear();
        syncOfflineWindowUrls(current);
      }

      notice = '✓ Capítulo salvo com sucesso na sua Biblioteca de Downloads!';
      if (isAuthenticated && typeof window !== 'undefined') {
        void fetch('/api/achievements/event', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'OFFLINE_DOWNLOAD', chapterId: data.chapter.id })
        })
          .then((r) => {
            if (r.ok) window.dispatchEvent(new CustomEvent('nox:achievement-check'));
          })
          .catch(() => {});
      }
      setTimeout(() => { notice = ''; }, 4000);
    } catch (err: any) {
      if (err?.name === 'AbortError' || downloadController?.signal.aborted) {
        notice = 'Download cancelado.';
      } else {
        notice = err?.message || 'Falha ao salvar capítulo para leitura offline.';
      }
      setTimeout(() => { notice = ''; }, 3500);
    } finally {
      if (data.chapter) unregisterDownloadController(data.chapter.id);
      downloadingOffline = false;
      downloadController = null;
    }
  }

  async function handleConfirmDeleteDownload() {
    if (!data.chapter?.id) return;
    showDeleteDownloadModal = false;
    try {
      await removeOfflineChapter(data.chapter.id);
      isDownloadedOffline = false;
      offlineBlobUrls.clear();
      if (hydratedOfflineChapter) {
        revokeOfflineChapterUrls(hydratedOfflineChapter);
        hydratedOfflineChapter = null;
      }
      notice = '✓ Capítulo removido do armazenamento offline.';
      setTimeout(() => { notice = ''; }, 3500);
    } catch (err: any) {
      notice = 'Erro ao remover download: ' + (err?.message || 'Falha local');
      setTimeout(() => { notice = ''; }, 3500);
    }
  }

  function handleCancelDownload() {
    if (downloadController) {
      notice = 'Cancelando download...';
      downloadController.abort();
    }
  }

  // =========================================================================
  // CONTROLS VISIBILITY & TIMERS
  // =========================================================================
  let hideTimer: ReturnType<typeof setTimeout> | null = null;
  let lastHideTimerResetAt = 0;

  function resetHideTimer() {
    uiVisible = true;
    lastHideTimerResetAt = typeof performance !== 'undefined' ? performance.now() : 0;
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    if (!showSettingsModal && !showChaptersDrawer && readerSettings.autoHideControls) {
      hideTimer = setTimeout(() => {
        hideTimer = null;
        uiVisible = false;
      }, 2500);
    }
  }

  function toggleUi() {
    if (uiVisible) {
      uiVisible = false;
      if (hideTimer) {
        clearTimeout(hideTimer);
        hideTimer = null;
      }
    } else {
      resetHideTimer();
    }
  }

  // =========================================================================
  // READING PROGRESS, COMPLETION & XP
  // =========================================================================
  let xpAwardConfirmed = $state(false);
  let viewRecorded = false;
  let completionClaimInFlight = false;

  function recordViewOnce() {
    if (viewRecorded || data.preview) return;
    viewRecorded = true;
  }

  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- non-reactive internal view tracking
  const viewTrackedIds = new Set<string>();

  async function trackChapterView(): Promise<void> {
    if (data.preview) return;
    if (viewTrackedIds.has(data.chapter.id)) return;
    viewTrackedIds.add(data.chapter.id);
    try {
      const res = await fetch('/api/chapters/' + data.chapter.id + '/view', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        credentials: 'same-origin'
      });
      if (!res.ok) {
        viewTrackedIds.delete(data.chapter.id);
        return;
      }
      const payload = (await res.json().catch(() => null)) as { counted?: boolean; reason?: string } | null;
      if (payload?.counted === true && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('nox:view-counted', { detail: payload }));
        try {
          sessionStorage.setItem(
            'nox:view-counted',
            JSON.stringify({ chapterId: data.chapter.id, workId: data.chapter.work_id, ts: Date.now() })
          );
        } catch {
          /* sessionStorage indisponivel */
        }
      }
      if (payload?.counted === false && payload.reason === 'db_error') viewTrackedIds.delete(data.chapter.id);
    } catch {
      viewTrackedIds.delete(data.chapter.id);
    }
  }

  let seekingGuardUntil = 0;

  async function completeChapter() {
    if (completionClaimInFlight || xpAwardConfirmed || data.preview) return;
    completionClaimInFlight = true;
    void trackChapterView();

    const totalPages = data.pages?.length || 1;
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(`nox_prog_${data.chapter.id}`, String(totalPages));
      }
    } catch {
      // Non-blocking localStorage
    }

    // Anonymous visitors must never hit /api/action (prevents 401 console/network noise)
    if (!isAuthenticated) {
      xpAwardConfirmed = true;
      completionClaimInFlight = false;
      return;
    }

    try {
      let res = (await action('member', 'read_page', {
        work_id: data.chapter.work_id,
        chapter_id: data.chapter.id,
        page: totalPages,
        total_pages: totalPages,
        completed: true
      })) as any;

      if (res?.xp_award?.awarded && typeof window !== 'undefined') {
        xpAwardConfirmed = true;
        const amount = res.xp_award.amount || 150;
        const rewardTitle = `Capítulo ${chapterIdentityLabel(data.chapter)} concluído!`;
        window.dispatchEvent(
          new CustomEvent('nox-xp-awarded', {
            detail: {
              amount,
              total_xp: res.xp_award.total_xp,
              title: rewardTitle,
              kind: 'CHAPTER_COMPLETION'
            }
          })
        );
      } else if (res?.xp_award?.reason === 'already_awarded') {
        xpAwardConfirmed = true;
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('nox:achievement-check'));
      }
    } catch (err) {
      console.warn('[READER] completeChapter error:', err);
    } finally {
      completionClaimInFlight = false;
    }
  }

  let lastSavedPage = 0;
  let saveProgressTimer: ReturnType<typeof setTimeout> | null = null;

  async function flushSaveProgress(pageNumber: number) {
    if (saveProgressTimer) {
      clearTimeout(saveProgressTimer);
      saveProgressTimer = null;
    }
    if (!browser || sending || data.preview || !isAuthenticated || pageNumber <= lastSavedPage) return;
    sending = true;
    try {
      await action('member', 'read_page', {
        work_id: data.chapter.work_id,
        chapter_id: data.chapter.id,
        page: pageNumber,
        total_pages: data.pages.length
      });
      lastSavedPage = Math.max(lastSavedPage, pageNumber);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('nox:achievement-check'));
      }
    } catch {
      // Non-blocking
    } finally {
      sending = false;
    }
  }

  function debouncedSaveProgress(pageNumber: number) {
    if (data.preview) return;

    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(`nox_prog_${data.chapter.id}`, String(pageNumber));
      }
    } catch {
      // Non-blocking localStorage
    }

    if (!isAuthenticated || pageNumber <= lastSavedPage) return;

    // Milestone-based consolidated sync: sync every 10 pages or halfway to reduce remote invocations
    const totalPages = data.pages?.length || 1;
    const progressDelta = pageNumber - lastSavedPage;
    const isMilestone = progressDelta >= 10 || (lastSavedPage < totalPages / 2 && pageNumber >= totalPages / 2);

    if (isMilestone) {
      if (saveProgressTimer) clearTimeout(saveProgressTimer);
      saveProgressTimer = setTimeout(() => {
        void flushSaveProgress(pageNumber);
      }, 2500);
    }
  }

  function handleSeen(pagePos: number, isVis: boolean) {
    if (readerSettings.mode === 'paginated') {
      if (!isVis || pagePos !== current) return;
      if (pagePos > maxSeenPage) maxSeenPage = pagePos;
      recordViewOnce();
      debouncedSaveProgress(current);
      if (data.pages?.length && current >= data.pages.length && !xpAwardConfirmed && Date.now() > seekingGuardUntil) {
        if (current > lastSavedPage) void flushSaveProgress(current);
        void completeChapter();
      }
      return;
    }

    if (isVis) {
      visible.add(pagePos);
      if (pagePos > maxSeenPage) maxSeenPage = pagePos;
      recordViewOnce();
    } else {
      visible.delete(pagePos);
    }
    const arr = Array.from(visible).sort((a, b) => a - b);
    if (arr.length) {
      current = arr[0];
      debouncedSaveProgress(current);
    }
    if (
      data.pages?.length &&
      maxSeenPage >= data.pages.length &&
      !xpAwardConfirmed &&
      Date.now() > seekingGuardUntil
    ) {
      if (current > lastSavedPage) void flushSaveProgress(current);
      void completeChapter();
    }
  }

  // =========================================================================
  // PAGINATED NAVIGATION & HORIZONTAL SWIPE
  // =========================================================================
  function goToPaginatedPage(targetPage: number, fromSeek = false) {
    const total = data.pages?.length || 1;
    const clamped = Math.max(1, Math.min(total, targetPage));
    current = clamped;
    if (clamped > maxSeenPage) maxSeenPage = clamped;
    recordViewOnce();
    prioritizePrefetchTarget(clamped);
    debouncedSaveProgress(clamped);
    if (!fromSeek && clamped >= total && !xpAwardConfirmed) {
      void completeChapter();
    }
    if (browser) {
      window.scrollTo(0, 0);
    }
  }

  function nextPaginatedPage() {
    if (current < data.pages.length) {
      goToPaginatedPage(current + 1);
    } else {
      void completeChapter();
      if (nextHref) {
        goto(nextHref);
      }
    }
  }

  function prevPaginatedPage() {
    if (current > 1) {
      goToPaginatedPage(current - 1);
    } else if (prevHref) {
      goto(prevHref);
    }
  }

  let touchStartX = 0;
  let touchStartY = 0;
  let touchStartTime = 0;
  let multiTouchGesture = false;

  function handlePaginatedTouchStart(e: TouchEvent) {
    if (readerSettings.mode !== 'paginated') return;
    if (e.touches.length > 1) {
      multiTouchGesture = true;
      return;
    }
    multiTouchGesture = false;
    const t = e.touches[0];
    touchStartX = t.clientX;
    touchStartY = t.clientY;
    touchStartTime = performance.now();
  }

  function handlePaginatedTouchEnd(e: TouchEvent) {
    if (readerSettings.mode !== 'paginated' || multiTouchGesture) {
      multiTouchGesture = false;
      return;
    }
    if (e.touches.length > 0 || e.changedTouches.length !== 1) return;
    const viewportScale = typeof window !== 'undefined' ? (window.visualViewport?.scale ?? 1) : 1;
    if (viewportScale > 1.05) return;

    const target = e.target as HTMLElement | null;
    if (
      target?.closest('.nox-progress-system') ||
      target?.closest('.settings-sheet') ||
      target?.closest('.chapters-drawer-panel') ||
      target?.closest('.paginated-footer-controls') ||
      target?.closest('button') ||
      target?.closest('a')
    ) {
      return;
    }

    const t = e.changedTouches[0];
    const dx = t.clientX - touchStartX;
    const dy = t.clientY - touchStartY;
    const dt = performance.now() - touchStartTime;

    if (dt > 600 || Math.abs(dx) < 48 || Math.abs(dx) < Math.abs(dy) * 1.4) return;

    if (readerSettings.pagedDirection === 'rtl') {
      if (dx > 0) nextPaginatedPage();
      else prevPaginatedPage();
    } else {
      if (dx < 0) nextPaginatedPage();
      else prevPaginatedPage();
    }
  }

  function handleCanvasClick(e: MouseEvent) {
    const target = e.target as HTMLElement;
    if (
      target.closest('button') ||
      target.closest('a') ||
      target.closest('input') ||
      target.closest('.settings-sheet') ||
      target.closest('.drawer-panel') ||
      target.closest('.chapters-drawer-panel') ||
      target.closest('.nox-progress-system') ||
      target.closest('.nox-progress-rail') ||
      target.closest('.paginated-footer-controls')
    ) {
      return;
    }

    if (readerSettings.mode === 'paginated') {
      const clickX = e.clientX;
      const screenWidth = window.innerWidth;
      const threshold = screenWidth * 0.3;

      if (readerSettings.pagedDirection === 'rtl') {
        if (clickX < threshold) nextPaginatedPage();
        else if (clickX > screenWidth - threshold) prevPaginatedPage();
        else toggleUi();
      } else {
        if (clickX > screenWidth - threshold) nextPaginatedPage();
        else if (clickX < threshold) prevPaginatedPage();
        else toggleUi();
      }
    } else {
      toggleUi();
    }
  }

  function toggleFullscreen() {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().then(() => (fullscreen = true)).catch(() => {});
    } else {
      document.exitFullscreen().then(() => (fullscreen = false)).catch(() => {});
    }
  }

  const isRtl = $derived(readerSettings.mode === 'paginated' && readerSettings.pagedDirection === 'rtl');

  const paginatedWindowPages = $derived.by(() => {
    const pages = data.pages || [];
    if (!pages.length) return [];
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- temporary local set inside $derived.by
    const indices = new Set<number>();
    const curIdx = Math.max(0, Math.min(pages.length - 1, current - 1));
    if (curIdx > 0) indices.add(curIdx - 1);
    indices.add(curIdx);
    if (curIdx < pages.length - 1) indices.add(curIdx + 1);
    return Array.from(indices).map((idx) => ({
      page: pages[idx],
      isCurrent: idx === curIdx
    }));
  });

  // Sibling chapters search filter
  let filteredSiblings = $derived(
    chapterFilter
      ? (data.siblings || []).filter((s: any) =>
          chapterIdentityLabel(s).toLowerCase().includes(chapterFilter.toLowerCase()) ||
          (s.title || '').toLowerCase().includes(chapterFilter.toLowerCase())
        )
      : data.siblings || []
  );

  let visibleDrawerSiblings = $derived.by(() => {
    if (filteredSiblings.length <= drawerVisibleLimit) return filteredSiblings;
    const activeIdx = filteredSiblings.findIndex((s: any) => s.id === data.chapter?.id);
    if (activeIdx >= drawerVisibleLimit) {
      const span = Math.min(filteredSiblings.length, Math.max(drawerVisibleLimit, activeIdx + 12));
      return filteredSiblings.slice(0, span);
    }
    return filteredSiblings.slice(0, drawerVisibleLimit);
  });

  $effect(() => {
    void chapterFilter;
    drawerVisibleLimit = 80;
  });

  onMount(() => {
    let cancelled = false;
    const unsubscribePerfTier = subscribePerfTier((_, b) => {
      perfBudget = b;
    });
    try {
      sessionStorage.setItem('nox:from-reader', data.chapter.work_id);
    } catch {
      /* sessionStorage indisponivel */
    }
    // Check offline status & hydrate local page blobs lazily without making onMount async
    // (an async onMount returns a Promise and prevents Svelte from invoking the returned cleanup).
    void (async () => {
      try {
        const off = await getOfflineChapter(data.chapter.id, { lazyUrls: true });
        if (cancelled) {
          if (off) revokeOfflineChapterUrls(off);
          return;
        }
        if (off && off.pages?.length) {
          isDownloadedOffline = true;
          if (hydratedOfflineChapter) revokeOfflineChapterUrls(hydratedOfflineChapter);
          hydratedOfflineChapter = off;
          offlineBlobUrls.clear();
          syncOfflineWindowUrls(current);
        }
      } catch {
        // Non-blocking offline cache check
      }
    })();

    // Subscribe to cross-tab / cross-component offline sync
    unsubscribeOfflineSync = subscribeOfflineChanges(async (event) => {
      if (!data.chapter?.id) return;
      if (event.chapterId === data.chapter.id || event.action === 'delete_all') {
        const isDown = await isChapterDownloaded(data.chapter.id);
        isDownloadedOffline = isDown;
        if (!isDown) {
          offlineBlobUrls.clear();
          if (hydratedOfflineChapter) {
            revokeOfflineChapterUrls(hydratedOfflineChapter);
            hydratedOfflineChapter = null;
          }
        }
      }
    });

    // Subscribe to cross-tab settings updates
    const unsubscribeSettingsSync = subscribeReaderSettings((next) => {
      const prevMode = readerSettings.mode;
      readerSettings = next;
      if (!next.autoHideControls) {
        if (hideTimer) {
          clearTimeout(hideTimer);
          hideTimer = null;
        }
        uiVisible = true;
      }
      if (next.mode === 'paginated' && prevMode !== 'paginated') {
        visible.clear();
      }
      invalidateScrollHeightCache();
    });

    // Defer reactions & heavy comments tree mount until reader nears #chapter-end so pages 1-3 get 100% priority
    let reactionsObserver: IntersectionObserver | null = null;
    let commentsObserver: IntersectionObserver | null = null;
    const reactionsTarget = document.getElementById('chapter-end');
    const hasCommentHash = typeof window !== 'undefined' && window.location.hash.startsWith('#comment');
    if ((data.pages?.length || 0) <= 2 || hasCommentHash || !reactionsTarget || typeof IntersectionObserver === 'undefined') {
      commentsMounted = true;
    } else {
      commentsObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (entry.isIntersecting) {
              commentsMounted = true;
              commentsObserver?.disconnect();
              commentsObserver = null;
              break;
            }
          }
        },
        { rootMargin: '1000px 0px', threshold: 0.01 }
      );
      commentsObserver.observe(reactionsTarget);
    }
    if ((data.pages?.length || 0) <= 2 || !reactionsTarget || typeof IntersectionObserver === 'undefined') {
      void loadReactions(data.chapter.id);
    } else {
      reactionsObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (entry.isIntersecting) {
              void loadReactions(data.chapter.id);
              reactionsObserver?.disconnect();
              reactionsObserver = null;
              break;
            }
          }
        },
        { rootMargin: '600px 0px', threshold: 0.01 }
      );
      reactionsObserver.observe(reactionsTarget);
    }

    // Initial Progress + scroll-to-resume in webtoon mode
    if (data.progress?.page && data.progress.page > 1 && data.pages?.length) {
      current = Math.min(data.progress.page, data.pages.length);
      if (readerSettings.mode === 'webtoon') {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            if (cancelled) return;
            const targetEl = document.getElementById(`pagina-${current}`);
            if (targetEl) {
              const y = targetEl.getBoundingClientRect().top + window.scrollY - 64;
              window.scrollTo(0, Math.max(0, y));
            }
          });
        });
      }
    }

    // Start Turbo Preloader
    startTurboPreloader();

    // Keydown handler
    const handleKeydown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        target?.isContentEditable ||
        target?.closest('[contenteditable]')
      ) {
        if (e.key === 'Escape') {
          showSettingsModal = false;
          showChaptersDrawer = false;
        }
        return;
      }

      if (e.ctrlKey || e.metaKey || e.altKey) return;

      if (showSettingsModal || showChaptersDrawer) {
        if (e.key === 'Escape') {
          showSettingsModal = false;
          showChaptersDrawer = false;
        }
        return;
      }

      const keyLower = e.key.toLowerCase();
      if (e.key === 'ArrowRight' || e.code === 'KeyD' || keyLower === 'd') {
        if (readerSettings.mode === 'paginated') {
          e.preventDefault();
          if (readerSettings.pagedDirection === 'rtl') {
            prevPaginatedPage();
          } else {
            nextPaginatedPage();
          }
        }
      } else if (e.key === 'ArrowLeft' || e.code === 'KeyA' || keyLower === 'a') {
        if (readerSettings.mode === 'paginated') {
          e.preventDefault();
          if (readerSettings.pagedDirection === 'rtl') {
            nextPaginatedPage();
          } else {
            prevPaginatedPage();
          }
        }
      } else if (e.code === 'KeyM' || keyLower === 'm') {
        e.preventDefault();
        showSettingsModal = !showSettingsModal;
      }
    };
    const handleOnlineRecover = () => {
      if (cancelled || failedMediaIds.size === 0) return;
      onlineRecoveries++;
      failedMediaIds.clear();
      updateSlidingWindowPreload(current);
    };
    window.addEventListener('online', handleOnlineRecover);
    window.addEventListener('keydown', handleKeydown);
    window.addEventListener('resize', invalidateScrollHeightCache, { passive: true });
    let docResizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      docResizeObserver = new ResizeObserver(() => {
        invalidateScrollHeightCache();
      });
      docResizeObserver.observe(document.documentElement);
    }
    requestAnimationFrame(() => {
      if (!cancelled) invalidateScrollHeightCache();
    });

    // Dedicated observer on conclusion section to guarantee completion detection
    let endObserver: IntersectionObserver | null = null;
    const endEl = document.getElementById('chapter-end');
    if (endEl) {
      endObserver = new IntersectionObserver(
        (entries) => {
          for (const e of entries) {
            if (e.isIntersecting && !xpAwardConfirmed && !completionClaimInFlight && Date.now() > seekingGuardUntil) {
              maxSeenPage = data.pages?.length || maxSeenPage;
              void completeChapter();
            }
          }
        },
        { threshold: [0.01, 0.05, 0.1], rootMargin: '250px' }
      );
      endObserver.observe(endEl);
    }

    // Active reading-time heartbeat (pauses when tab is hidden, unfocused or idle > 60s)
    let hbInterval: ReturnType<typeof setInterval> | null = null;
    let lastReaderActivityAt = Date.now();
    const markReaderActive = () => {
      lastReaderActivityAt = Date.now();
    };
    const readSessionToken =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `rs_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

    const sendHeartbeat = async () => {
      if (!isAuthenticated || data.preview || !data.chapter?.id) return;
      try {
        const res = await fetch('/api/achievements/reading-heartbeat', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            chapterId: data.chapter.id,
            sessionToken: readSessionToken,
            page: Math.max(1, current || 1)
          })
        });
        if (res.ok) {
          const payload = await res.json().catch(() => null);
          if (Array.isArray(payload?.unlocked) && payload.unlocked.length > 0) {
            window.dispatchEvent(new CustomEvent('nox:achievement-check'));
          }
        }
      } catch {
        // Non-blocking heartbeat
      }
    };

    let initialHbTimer: ReturnType<typeof setTimeout> | null = null;
    if (isAuthenticated && !data.preview && data.chapter?.id) {
      window.addEventListener('scroll', markReaderActive, { passive: true });
      window.addEventListener('wheel', markReaderActive, { passive: true });
      window.addEventListener('pointermove', markReaderActive, { passive: true });
      window.addEventListener('keydown', markReaderActive, { passive: true });
      window.addEventListener('touchstart', markReaderActive, { passive: true });
      initialHbTimer = setTimeout(() => {
        initialHbTimer = null;
        if (!cancelled) void sendHeartbeat();
      }, 3000);
      hbInterval = setInterval(() => {
        if (
          document.visibilityState === 'visible' &&
          document.hasFocus() &&
          Date.now() - lastReaderActivityAt <= 60_000
        ) {
          void sendHeartbeat();
        }
      }, 30_000);
    }

    return () => {
      cancelled = true;
      unsubscribePerfTier();
      unsubscribeSettingsSync();
      window.removeEventListener('online', handleOnlineRecover);
      window.removeEventListener('keydown', handleKeydown);
      window.removeEventListener('resize', invalidateScrollHeightCache);
      window.removeEventListener('scroll', markReaderActive);
      window.removeEventListener('wheel', markReaderActive);
      window.removeEventListener('pointermove', markReaderActive);
      window.removeEventListener('keydown', markReaderActive);
      window.removeEventListener('touchstart', markReaderActive);
      if (initialHbTimer) clearTimeout(initialHbTimer);
      if (hbInterval) clearInterval(hbInterval);
      if (scrollRafId !== null) {
        cancelAnimationFrame(scrollRafId);
        scrollRafId = null;
      }
      endObserver?.disconnect();
      reactionsObserver?.disconnect();
      commentsObserver?.disconnect();
      docResizeObserver?.disconnect();
      if (unsubscribeOfflineSync) {
        unsubscribeOfflineSync();
        unsubscribeOfflineSync = null;
      }
      if (turboIdleTimer) {
        clearTimeout(turboIdleTimer);
        turboIdleTimer = null;
      }
      preloadAbortController?.abort();
      clearDecodeQueue();
      for (const entry of inFlightControllers.values()) {
        entry.controller.abort();
      }
      inFlightControllers.clear();
      inFlightDownloads.clear();
      domPagePending.clear();
      inFlightDecodes.clear();
      decodedImageCache.clear();
      if (hideTimer) {
        clearTimeout(hideTimer);
        hideTimer = null;
      }
    };
  });

  onDestroy(() => {
    // onDestroy executes during SSR in Svelte 5 after ssr_context is popped;
    // browser-only cleanup and progress flushing must never run on the server.
    if (!browser) return;
    if (turboIdleTimer) {
      clearTimeout(turboIdleTimer);
      turboIdleTimer = null;
    }
    preloadAbortController?.abort();
    clearDecodeQueue();
    for (const entry of inFlightControllers.values()) {
      entry.controller.abort();
    }
    inFlightControllers.clear();
    inFlightDownloads.clear();
    domPagePending.clear();
    inFlightDecodes.clear();
    decodedImageCache.clear();
    nextChapterDecodedImages.length = 0;
    if (scrollRafId !== null) {
      cancelAnimationFrame(scrollRafId);
      scrollRafId = null;
    }
    for (const bUrl of adultBlobUrls.values()) {
      if (bUrl && bUrl.startsWith('blob:')) {
        try {
          URL.revokeObjectURL(bUrl);
        } catch {
          // Blob cleanup error ignored
        }
      }
    }
    adultBlobUrls.clear();
    offlineBlobUrls.clear();
    if (hydratedOfflineChapter) {
      revokeOfflineChapterUrls(hydratedOfflineChapter);
      hydratedOfflineChapter = null;
    }
    if (saveProgressTimer) {
      clearTimeout(saveProgressTimer);
      saveProgressTimer = null;
    }
    if (current > lastSavedPage) {
      void flushSaveProgress(current);
    }
  });

  let scrollRafId: number | null = null;
  let cachedDocHeight = 0;
  let cachedInnerHeight = 0;

  function invalidateScrollHeightCache() {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    cachedDocHeight = document.documentElement.scrollHeight;
    cachedInnerHeight = window.innerHeight;
  }

  function handleReaderScroll() {
    lastScrollAt = performance.now();
    if (turboIdleTimer || pendingQueue.length > 0) {
      scheduleTurboIdlePump();
    }
    if (scrollRafId !== null) return;
    scrollRafId = requestAnimationFrame(() => {
      scrollRafId = null;
      const now = performance.now();
      if (
        readerSettings.autoHideControls &&
        uiVisible &&
        !showSettingsModal &&
        !showChaptersDrawer &&
        now - lastHideTimerResetAt > 300
      ) {
        resetHideTimer();
      }
      const viewportH = cachedInnerHeight || window.innerHeight;
      const scrollPos = window.scrollY + viewportH;
      const docHeight = cachedDocHeight;
      if (docHeight > 0 && scrollPos >= docHeight - 200) {
        void trackChapterView();
      }
      if (
        readerSettings.mode === 'webtoon' &&
        !xpAwardConfirmed &&
        !completionClaimInFlight &&
        Date.now() > seekingGuardUntil
      ) {
        if (docHeight > 0 && scrollPos >= docHeight - 800) {
          maxSeenPage = data.pages?.length || maxSeenPage;
          void completeChapter();
        }
      }
    });
  }
</script>

<svelte:window
  onscroll={handleReaderScroll}
/>

<svelte:head>
  <title>{data.chapter.works?.title} · Capítulo {chapterIdentityLabel(data.chapter)} | Project Nox</title>
  <meta name="robots" content="noindex" />
</svelte:head>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<div
  class="reader-viewport theme-{readerSettings.theme}"
  class:is-paginated={readerSettings.mode === 'paginated'}
  onclick={handleCanvasClick}
  role="region"
  aria-label="Leitor de Capítulos Project Nox"
>
  <!-- ======================================================================= -->
  <!-- 1. RECONSTRUCTED PREMIER GLASS HEADER                                   -->
  <!-- ======================================================================= -->
  <header
    class="reader-glass-header"
    class:ui-hidden={(!uiVisible && !showSettingsModal && !showChaptersDrawer) || isCommentsFocused}
    role="banner"
  >
    <!-- Left: Back to Work & Work Meta -->
    <div class="header-left-col">
      <a
        href={workHref}
        class="btn-glass-back"
        aria-label="Voltar para a obra"
        title="Voltar para a obra"
      >
        <ChevronLeft size={20} />
        <span class="btn-back-text">Voltar</span>
      </a>

      <div class="header-work-info">
        <a
          href={workHref}
          class="header-work-title-link"
          title={data.chapter.works?.title}
        >
          <span class="header-work-title">{data.chapter.works?.title}</span>
        </a>
        <div class="header-sub-meta">
          <span class="header-chapter-badge">Capítulo {chapterIdentityLabel(data.chapter)}</span>
          {#if data.preview}
            <span class="preview-tag">Prévia</span>
          {/if}
        </div>
      </div>
    </div>

    <!-- Center: Chapter Navigation Quick Shortcuts, Page Counter & Turbo Status -->
    <div class="header-center-col">
      <!-- Chapter Switching Controls -->
      <div class="chapter-nav-cluster">
        {#if data.previous && prevHref}
          <a
            href={prevHref}
            data-sveltekit-preload-data="hover"
            class="chapter-quick-btn prev"
            title="Capítulo Anterior ({chapterIdentityLabel(data.previous)})"
            aria-label="Capítulo Anterior"
          >
            <ChevronLeft size={16} />
          </a>
        {:else}
          <span class="chapter-quick-btn prev disabled" aria-disabled="true" title="Primeiro capítulo">
            <ChevronLeft size={16} />
          </span>
        {/if}

        <button
          type="button"
          class="chapter-selector-pill"
          onclick={() => { showChaptersDrawer = true; uiVisible = true; }}
          title="Ver todos os capítulos desta obra"
          aria-label="Selecionar capítulo"
        >
          <List size={13} class="text-purple-400 shrink-0" />
          <span class="chapter-selector-label">Cap. {chapterIdentityLabel(data.chapter)}</span>
          <ChevronDown size={13} class="opacity-60 shrink-0" />
        </button>

        {#if data.next && nextHref}
          <a
            href={nextHref}
            data-sveltekit-preload-data="hover"
            class="chapter-quick-btn next"
            title="Próximo Capítulo ({chapterIdentityLabel(data.next)})"
            onclick={() => void trackChapterView()}
            aria-label="Próximo Capítulo"
          >
            <ChevronRight size={16} />
          </a>
        {:else}
          <span class="chapter-quick-btn next disabled" aria-disabled="true" title="Último capítulo lançado">
            <ChevronRight size={16} />
          </span>
        {/if}
      </div>

      <div class="header-meta-divider"></div>

      <!-- Page Counter (Clean minimal pill + discrete paginated steppers on desktop) -->
      <div class="reading-meta-cluster">
        {#if readerSettings.mode === 'paginated'}
          <button
            type="button"
            class="header-page-step-btn"
            onclick={(e) => {
              e.stopPropagation();
              if (readerSettings.pagedDirection === 'rtl') nextPaginatedPage();
              else prevPaginatedPage();
            }}
            disabled={readerSettings.pagedDirection === 'rtl' ? current >= data.pages.length && !nextHref : current <= 1 && !prevHref}
            aria-label={readerSettings.pagedDirection === 'rtl' ? 'Próxima página' : 'Página anterior'}
            title={readerSettings.pagedDirection === 'rtl' ? 'Próxima página' : 'Página anterior'}
          >
            <ChevronLeft size={15} />
          </button>
        {/if}

        <div class="page-counter-pill" title="Página atual / Total">
          <span class="current-page-num">{current}</span>
          <span class="page-sep">/</span>
          <span class="total-pages-num">{data.pages.length}</span>
        </div>

        {#if readerSettings.mode === 'paginated'}
          <button
            type="button"
            class="header-page-step-btn"
            onclick={(e) => {
              e.stopPropagation();
              if (readerSettings.pagedDirection === 'rtl') prevPaginatedPage();
              else nextPaginatedPage();
            }}
            disabled={readerSettings.pagedDirection === 'rtl' ? current <= 1 && !prevHref : current >= data.pages.length && !nextHref}
            aria-label={readerSettings.pagedDirection === 'rtl' ? 'Página anterior' : 'Próxima página'}
            title={readerSettings.pagedDirection === 'rtl' ? 'Página anterior' : 'Próxima página'}
          >
            <ChevronRight size={15} />
          </button>
        {/if}
      </div>
    </div>

    <!-- Right: Drawer, Offline Download, Settings, Fullscreen -->
    <div class="header-right-col">
      <!-- Chapter Drawer Button -->
      {#if data.siblings && data.siblings.length > 1}
        <button
          type="button"
          class="header-action-btn btn-drawer"
          aria-label="Lista de capítulos"
          title="Ver todos os capítulos ({data.siblings.length})"
          onclick={() => {
            showChaptersDrawer = true;
            uiVisible = true;
          }}
        >
          <List size={18} />
          <span class="action-btn-text">Capítulos</span>
        </button>
      {/if}

      <!-- Offline Download Button -->
      <button
        type="button"
        class="header-action-btn btn-offline"
        class:downloaded={isDownloadedOffline}
        class:loading={downloadingOffline}
        aria-label={downloadingOffline ? 'Baixando capítulo' : (isDownloadedOffline ? 'Capítulo salvo offline (toque para gerenciar)' : 'Baixar capítulo')}
        title={downloadingOffline ? 'Baixando para offline (toque para cancelar)' : (isDownloadedOffline ? 'Capítulo salvo offline (toque para remover)' : 'Baixar capítulo para ler sem internet')}
        onclick={handleOfflineButtonClick}
      >
        {#if downloadingOffline}
          <Loader2 size={18} class="spin-anim text-amber-400" />
          <span class="action-btn-text">Baixando</span>
        {:else if isDownloadedOffline}
          <CheckCircle2 size={18} class="text-emerald-400" />
          <span class="action-btn-text">Baixado</span>
        {:else}
          <Download size={18} />
          <span class="action-btn-text">Baixar</span>
        {/if}
      </button>

      <!-- Settings Button -->
      <button
        type="button"
        class="header-action-btn btn-settings"
        class:active={showSettingsModal}
        aria-label="Ajustes de leitura"
        title="Ajustes de leitura e preferências"
        onclick={() => {
          showSettingsModal = !showSettingsModal;
          resetHideTimer();
        }}
      >
        <Sliders size={18} />
        <span class="action-btn-text">Ajustes</span>
      </button>

      <!-- Fullscreen Button -->
      {#if fullscreen}
        <button
          type="button"
          class="header-action-btn btn-fullscreen"
          aria-label="Alternar tela cheia"
          title="Alternar tela cheia"
          onclick={toggleFullscreen}
        >
          <Maximize size={18} />
        </button>
      {/if}
    </div>
  </header>

  <!-- Notice Banner Toast -->
  {#if notice}
    <div class="notice-toast" role="status">
      <span>{notice}</span>
    </div>
  {/if}

  <!-- ======================================================================= -->
  <!-- 2. NOX READING PROGRESS BAR (DISABLED BY DEFAULT)                       -->
  <!-- ======================================================================= -->
  {#if readerSettings.progressPosition !== 'off'}
    <ReadingProgressBar
      mode={readerSettings.mode}
      pagedDirection={readerSettings.pagedDirection}
      currentPage={current}
      totalPages={data.pages.length}
      position={readerSettings.progressPosition}
      display={readerSettings.progressDisplay}
      uiVisible={uiVisible}
      onPageJump={(p, opts) => {
        if (opts?.fromSeek) {
          seekingGuardUntil = Date.now() + 800;
        }
        prioritizePrefetchTarget(p);
        if (readerSettings.mode === 'paginated') {
          goToPaginatedPage(p, Boolean(opts?.fromSeek));
        } else {
          current = p;
          if (!opts?.fromSeek) {
            const el = document.getElementById(`pagina-${p}`);
            if (el) {
              const y = el.getBoundingClientRect().top + window.scrollY - 64;
              window.scrollTo(0, Math.max(0, y));
            }
          }
        }
      }}
    />
  {/if}

  <!-- ======================================================================= -->
  <!-- 3. READING CANVAS (WEBTOON & PAGINATED)                                -->
  <!-- ======================================================================= -->
  <main class="reading-canvas">
    {#if readerSettings.mode === 'webtoon'}
      <!-- MODE 1: WEBTOON CASCATA VERTICAL -->
      <div
        class="webtoon-stack"
        class:has-gap={readerSettings.gap}
        style={readerSettings.fit === 'full' ? 'max-width: 100%;' : `max-width: ${readerSettings.width}px;`}
      >
        {#each (browser ? (data.pages || []) : (data.pages || []).slice(0, 10)) as page (page.position)}
          <ReaderPage
            page={resolvePageForRender(page)}
            onSeen={handleSeen}
            eager={page.position === initialPageAnchor}
            isFirstPriority={page.position === initialPageAnchor || page.position === current}
            variantWidth={getActiveVariantWidthForPrefs()}
            allowHdUpgrade={!isAdultChapter}
            activeWindow={initialPageReady
              ? page.position >= current - perfBudget.readerDomWindowBack &&
                page.position <= current + perfBudget.readerDomWindowAhead
              : page.position === initialPageAnchor}
            deferDirectSrc={shouldDeferDirectSrc(page)}
            mediaBaseUrl={(data as any)?.mediaBaseUrl || ''}
            onImgStart={handleReaderPageImgStart}
            onImgLoad={handleReaderPageImgLoad}
            onImgError={handleReaderPageImgError}
          />
        {/each}
      </div>
    {:else}
      <!-- MODE 2: MODO PAGINADO (NO OVERLAID ARROWS; SWIPE + EDGE CLICK + DISCRETE FOOTER) -->
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        class="paginated-stage"
        style={readerSettings.fit === 'full' ? 'max-width: 100%;' : `max-width: ${readerSettings.width}px;`}
        ontouchstart={handlePaginatedTouchStart}
        ontouchend={handlePaginatedTouchEnd}
      >
        {#if paginatedWindowPages.length > 0}
          <div class="paginated-slots">
            {#each paginatedWindowPages as slot (slot.page.position)}
              <div
                class="paginated-page-wrap"
                class:is-adjacent={!slot.isCurrent}
                aria-hidden={!slot.isCurrent}
              >
                <ReaderPage
                  page={resolvePageForRender(slot.page)}
                  onSeen={handleSeen}
                  eager={slot.isCurrent}
                  isFirstPriority={slot.isCurrent}
                  variantWidth={getActiveVariantWidthForPrefs()}
                  allowHdUpgrade={!isAdultChapter}
                  activeWindow={initialPageReady ? true : slot.isCurrent}
                  deferDirectSrc={shouldDeferDirectSrc(slot.page)}
                  mediaBaseUrl={(data as any)?.mediaBaseUrl || ''}
                  onImgStart={handleReaderPageImgStart}
                  onImgLoad={handleReaderPageImgLoad}
                  onImgError={handleReaderPageImgError}
                />
              </div>
            {/each}
          </div>
        {/if}

        <nav class="paginated-footer-controls" class:is-rtl={isRtl} aria-label="Navegação de páginas">
          <button
            type="button"
            class="paginated-foot-btn"
            onclick={() => (isRtl ? nextPaginatedPage() : prevPaginatedPage())}
            disabled={isRtl ? current >= data.pages.length && !nextHref : current <= 1 && !prevHref}
          >
            <ChevronLeft size={16} />
            <span>
              {isRtl
                ? current >= data.pages.length && nextHref
                  ? 'Próx. Capítulo'
                  : 'Próxima Página'
                : current <= 1 && prevHref
                  ? 'Cap. Anterior'
                  : 'Página Anterior'}
            </span>
          </button>

          <span class="paginated-foot-indicator">
            {current} / {data.pages.length}
          </span>

          <button
            type="button"
            class="paginated-foot-btn"
            onclick={() => (isRtl ? prevPaginatedPage() : nextPaginatedPage())}
            disabled={isRtl ? current <= 1 && !prevHref : current >= data.pages.length && !nextHref}
          >
            <span>
              {isRtl
                ? current <= 1 && prevHref
                  ? 'Cap. Anterior'
                  : 'Página Anterior'
                : current >= data.pages.length && nextHref
                  ? 'Próx. Capítulo'
                  : 'Próxima Página'}
            </span>
            <ChevronRight size={16} />
          </button>
        </nav>
      </div>
    {/if}
  </main>

  <!-- ======================================================================= -->
  <!-- 4. RECONSTRUCTED COMPACT END OF CHAPTER EXPERIENCE                      -->
  <!-- ======================================================================= -->
  <section
    class="reader-conclusion-section"
    id="chapter-end"
    style={readerSettings.fit === 'full' ? 'max-width: 100%;' : `max-width: ${readerSettings.width}px;`}
  >
    <!-- UNIFIED NEXT CHAPTER HERO (REFINED NAVIGATION CONSOLE) -->
    <div class="compact-completion-card">
      <div class="completion-eyebrow">
        <div class="completion-status-chip">
          <CheckCircle2 size={13} class="text-emerald-400" />
          <span>Fim do Capítulo {chapterIdentityLabel(data.chapter)}</span>
        </div>
        {#if data.chapter.works?.title}
          <a
            class="completion-work-link"
            href={workHref}
          >
            <BookOpen size={13} />
            <span class="truncate">{data.chapter.works.title}</span>
          </a>
        {/if}
      </div>

      {#if data.next && nextHref}
        <div class="next-hero-banner">
          <div class="next-hero-left">
            <span class="next-eyebrow-tag">A SEGUIR</span>
            <div class="next-title-group">
              <h2 class="next-chapter-headline">Capítulo {chapterIdentityLabel(data.next)}</h2>
              {#if data.next.title && data.next.title !== `Capítulo ${data.next.number}` && data.next.title !== `Capitulo ${data.next.number}`}
                <span class="next-chapter-subhead truncate">{data.next.title}</span>
              {/if}
            </div>
          </div>
          <a
            class="btn-primary-next-hero"
            href={nextHref}
            onclick={() => void completeChapter()}
          >
            <span>Continuar Leitura</span>
            <ArrowRight size={17} class="arrow-bounce" />
          </a>
        </div>
      {:else}
        <div class="caught-up-banner">
          <div class="caught-up-icon-wrap">
            <PartyPopper size={22} class="text-amber-400 shrink-0" />
          </div>
          <div class="caught-up-text">
            <strong class="caught-up-title">Você está em dia com a obra!</strong>
            <p class="caught-up-desc">Este é o capítulo mais recente lançado. Novos capítulos serão disponibilizados assim que lançados pela scan.</p>
          </div>
        </div>
      {/if}

      <!-- INTEGRATED SECONDARY NAVIGATION CONSOLE -->
      <nav class="integrated-nav-deck" aria-label="Navegação secundária">
        {#if data.previous && prevHref}
          <a class="deck-btn deck-btn-prev" href={prevHref}>
            <ArrowLeft size={15} />
            <span>Capítulo Anterior</span>
          </a>
        {/if}

        {#if data.siblings && data.siblings.length > 1}
          <button
            type="button"
            class="deck-btn deck-btn-list"
            onclick={() => { drawerVisibleLimit = 80; showChaptersDrawer = true; uiVisible = true; }}
          >
            <List size={15} />
            <span>Capítulos ({data.siblings.length})</span>
          </button>
        {/if}

        <a
          class="deck-btn deck-btn-work"
          href={workHref}
        >
          <BookOpen size={15} />
          <span>Sobre a Obra</span>
        </a>
      </nav>
    </div>

    <!-- 1. BALANCED SENTIMENT REACTIONS DOCK (ZERO GAPS ON MOBILE) -->
    <div class="reactions-dock-card">
      <div class="reactions-dock-header">
        <span class="reactions-badge">REAÇÃO DOS LEITORES</span>
        <h3 class="reactions-title">Qual foi a vibe da leitura?</h3>
      </div>

      <!-- Balanced Capsules Flex Container: 5 items cleanly centered on mobile without orphan slots -->
      <div class="reactions-capsules-wrap">
        {#each REACTION_CONFIG as item (item.id)}
          {@const isActive = userReactions.has(item.id)}
          {@const count = reactionCounts[item.id] || 0}
          <button
            type="button"
            class="reaction-capsule"
            class:active={isActive}
            class:pop-anim={justReactedEmoji === item.id}
            onclick={() => toggleReaction(item.id)}
            style="--vibe-accent: {item.color};"
            aria-label={`${item.label} (${count} votos)`}
          >
            <span class="reaction-emoji">{item.emoji}</span>
            <span class="reaction-name">{item.label}</span>
            <span class="reaction-count" class:has-votes={count > 0}>{count}</span>
          </button>
        {/each}
      </div>

      <!-- Collective Sentiment Spectrum Bar -->
      {#if totalReactionVotes > 0}
        <div class="spectrum-bar-wrap">
          <div class="spectrum-track">
            {#each REACTION_CONFIG as item (item.id)}
              {@const pct = getReactionPercentage(item.id)}
              {#if pct > 0}
                <div
                  class="spectrum-slice"
                  style="width: {pct}%; background-color: {item.color};"
                  title="{item.label}: {pct}% ({reactionCounts[item.id]} votos)"
                ></div>
              {/if}
            {/each}
          </div>
          <span class="spectrum-count-label">Sentimento coletivo de {totalReactionVotes} leitores</span>
        </div>
      {/if}
    </div>

    <!-- 2. HIGH-VISIBILITY COMPACT RED REPORT CARD (BELOW REACTIONS) -->
    <div class="report-problem-card">
      <div class="report-card-inner">
        <div class="report-left">
          <div class="report-alert-icon">
            <AlertTriangle size={18} class="text-rose-400" />
          </div>
          <div class="report-text">
            <h4>Encontrou algum problema nas páginas?</h4>
            <p>Páginas cortadas, em branco, fora de ordem ou erro de tradução.</p>
          </div>
        </div>
        <button
          type="button"
          class="btn-report-red"
          onclick={() => (showReportModal = true)}
        >
          <Flag size={13} />
          <span>Reportar Problema</span>
        </button>
      </div>
    </div>

    <!-- COMMENTS SECTION INTEGRATION -->
    <div
      class="reader-comments-wrap"
      onfocusin={() => (isCommentsFocused = true)}
      onfocusout={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) {
          isCommentsFocused = false;
        }
      }}
    >
      {#if !data.preview && commentsMounted}
        <Comments
          comments={data.comments}
          workId={data.chapter.work_id}
          chapterId={data.chapter.id}
          chapterNumber={data.chapter.number}
          chapterTitle={data.chapter.title}
          displayNumber={data.chapter.display_number}
          workSlug={data.chapter.works?.slug}
          workTitle={data.chapter.works?.title}
          profile={data.profile}
          role={data.role}
          hasMoreFromServer={Boolean((data as any).commentsHasMore)}
        />
      {:else if !data.preview}
        <div class="reader-comments-deferred" aria-live="polite">
          Carregando comentários do capítulo...
        </div>
      {/if}
    </div>
  </section>

  <!-- ======================================================================= -->
  <!-- 5. CHAPTERS DRAWER (SLIDE-OVER QUICK PICKER)                            -->
  <!-- ======================================================================= -->
  {#if showChaptersDrawer}
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <div
      class="drawer-backdrop"
      onclick={() => (showChaptersDrawer = false)}
      role="button"
      tabindex="0"
      aria-label="Fechar lista de capítulos"
    ></div>

    <aside class="chapters-drawer-panel" role="dialog" aria-modal="true" aria-label="Todos os Capítulos">
      <div class="drawer-header">
        <div class="drawer-title-group">
          <List size={18} class="text-purple-400" />
          <h3>Todos os Capítulos ({data.siblings.length})</h3>
        </div>
        <button
          type="button"
          class="btn-close-drawer"
          onclick={() => (showChaptersDrawer = false)}
          aria-label="Fechar"
        >
          <X size={18} />
        </button>
      </div>

      <div class="drawer-search-bar">
        <Search size={15} class="search-icon" />
        <input
          type="text"
          placeholder="Buscar capítulo..."
          bind:value={chapterFilter}
          class="search-input"
        />
      </div>

      <div class="drawer-chapters-list">
        {#each visibleDrawerSiblings as sibling (sibling.id)}
          {@const isCurrent = sibling.id === data.chapter.id}
          {@const siblingHref = chapterReaderHref(sibling, '', data.chapter?.works?.slug)}
          {#if siblingHref}
            <a
              href={siblingHref}
              class="drawer-chapter-item"
              class:active={isCurrent}
              onclick={() => (showChaptersDrawer = false)}
            >
              <div class="chapter-item-meta">
                <strong class="chapter-item-num">Capítulo {chapterIdentityLabel(sibling)}</strong>
                {#if sibling.title}
                  <span class="chapter-item-title">{sibling.title}</span>
                {/if}
              </div>
              {#if isCurrent}
                <span class="badge-reading">Lendo</span>
              {/if}
            </a>
          {/if}
        {/each}
        {#if visibleDrawerSiblings.length < filteredSiblings.length}
          <button
            type="button"
            class="btn-drawer-load-more"
            onclick={() => (drawerVisibleLimit += 80)}
          >
            Mostrar mais capítulos ({filteredSiblings.length - visibleDrawerSiblings.length} restantes)
          </button>
        {/if}
      </div>
    </aside>
  {/if}

  <!-- CONFIRM DELETE OFFLINE DOWNLOAD MODAL -->
  {#if showDeleteDownloadModal}
    <div
      class="delete-download-backdrop"
      onclick={() => (showDeleteDownloadModal = false)}
      role="dialog"
      aria-modal="true"
      aria-labelledby="del-modal-title"
    >
      <div class="delete-download-card" onclick={(e) => e.stopPropagation()}>
        <div class="delete-download-icon-wrap">
          <Trash2 size={24} class="text-rose-400" />
        </div>
        <h3 id="del-modal-title" class="delete-download-title">Remover download offline?</h3>
        <p class="delete-download-desc">
          Deseja remover o <strong>Capítulo {chapterIdentityLabel(data.chapter)}</strong> do armazenamento local deste navegador?
        </p>
        <p class="delete-download-subdesc">
          Esta ação liberará armazenamento no seu dispositivo. Seu progresso, favoritos e leitura online não serão afetados.
        </p>
        <div class="delete-download-actions">
          <button
            type="button"
            class="btn-modal-cancel"
            onclick={() => (showDeleteDownloadModal = false)}
          >
            Cancelar
          </button>
          <button
            type="button"
            class="btn-modal-confirm-delete"
            onclick={handleConfirmDeleteDownload}
          >
            <Trash2 size={15} />
            <span>Remover Download</span>
          </button>
        </div>
      </div>
    </div>
  {/if}

  <!-- ======================================================================= -->
  <!-- 6. READER SETTINGS MODAL / SHEET                                        -->
  <!-- ======================================================================= -->
  {#if showSettingsModal}
    <ReaderSettingsModal
      settings={readerSettings}
      totalPages={data.pages.length}
      currentPage={current}
      onClose={() => (showSettingsModal = false)}
      onUpdate={(s) => {
        const prevMode = readerSettings.mode;
        const prevPreload = readerSettings.preloadMode;
        readerSettings = s;
        saveReaderSettings(s);
        if (!s.autoHideControls) {
          if (hideTimer) {
            clearTimeout(hideTimer);
            hideTimer = null;
          }
          uiVisible = true;
        }
        if (s.mode !== prevMode) {
          visible.clear();
          invalidateScrollHeightCache();
        }
        if (s.preloadMode !== prevPreload) {
          updateSlidingWindowPreload(current);
        }
      }}
      onJumpPage={(p) => {
        prioritizePrefetchTarget(p);
        if (readerSettings.mode === 'paginated') {
          goToPaginatedPage(p, true);
        } else {
          current = p;
          const el = document.getElementById(`pagina-${p}`);
          if (el) {
            const y = el.getBoundingClientRect().top + window.scrollY - 64;
            window.scrollTo(0, Math.max(0, y));
          }
        }
      }}
    />
  {/if}

  <!-- REPORT PROBLEM MODAL -->
  {#if showReportModal}
    <ReportModal
      workId={data.chapter.work_id}
      chapterId={data.chapter.id}
      pageNumber={current}
      onclose={() => (showReportModal = false)}
    />
  {/if}
</div>

<style>
  /* ==========================================================================
     PROJECT NOX — SIGNATURE READER EXPERIENCE (RECONSTRUCTED)
     ========================================================================== */

  .reader-viewport {
    min-height: 100vh;
    width: 100%;
    position: relative;
    user-select: none;
    -webkit-user-select: none;
    transition: background-color 0.3s ease;
    overflow-x: hidden;
  }

  /* Themes */
  .reader-viewport.theme-dark {
    background-color: #06070c;
    color: #e2e8f0;
  }

  .reader-viewport.theme-oled {
    background-color: #000000;
    color: #e2e8f0;
  }

  .reader-viewport.theme-sepia {
    background-color: #1c1917;
    color: #fef3c7;
  }

  /* --------------------------------------------------------------------------
     1. PREMIER GLASS HEADER
     -------------------------------------------------------------------------- */
  .reader-glass-header {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    height: 62px;
    background: rgba(7, 8, 14, 0.96);
    border-bottom: 1px solid rgba(255, 255, 255, 0.09);
    box-shadow: 0 4px 20px rgba(0, 0, 0, 0.55);
    z-index: 80;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 20px;
    padding-top: env(safe-area-inset-top, 0px);
    transition: transform 0.24s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.22s ease;
  }

  .reader-glass-header.ui-hidden {
    transform: translateY(-100%);
    opacity: 0;
    pointer-events: none;
  }

  /* Left: Brand / Work Info */
  .header-left-col {
    display: flex;
    align-items: center;
    gap: 12px;
    max-width: 32%;
    overflow: hidden;
  }

  .btn-glass-back {
    height: 40px;
    padding: 0 12px 0 8px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.09);
    color: #ffffff;
    display: flex;
    align-items: center;
    gap: 6px;
    text-decoration: none;
    flex-shrink: 0;
    transition: all 0.2s ease;
  }

  .btn-glass-back:hover {
    background: rgba(168, 85, 247, 0.2);
    border-color: rgba(168, 85, 247, 0.4);
    transform: translateX(-1px);
  }

  .btn-back-text {
    font-size: 12px;
    font-weight: 600;
    letter-spacing: -0.01em;
  }

  .header-work-info {
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  .header-work-title-link {
    display: block;
    min-height: 24px;
    text-decoration: none;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .header-work-title {
    font-size: 13.5px;
    font-weight: 700;
    color: #ffffff;
    letter-spacing: -0.01em;
    transition: color 0.18s ease;
  }

  .header-work-title-link:hover .header-work-title {
    color: #c084fc;
  }

  .header-sub-meta {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-top: 1px;
  }

  .header-chapter-badge {
    font-size: 11px;
    font-weight: 600;
    color: #c084fc;
  }

  .preview-tag {
    font-size: 9px;
    font-weight: 800;
    color: #f59e0b;
    background: rgba(245, 158, 11, 0.15);
    padding: 1px 5px;
    border-radius: 4px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }

  /* Center: Navigation Shortcuts + Reading Meta */
  .header-center-col {
    display: flex;
    align-items: center;
    gap: 14px;
    justify-content: center;
    flex: 1;
    max-width: 44%;
  }

  .chapter-nav-cluster {
    display: flex;
    align-items: center;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 10px;
    padding: 3px;
    gap: 2px;
  }

  .chapter-quick-btn {
    width: 32px;
    height: 32px;
    border-radius: 8px;
    display: flex;
    align-items: center;
    justify-content: center;
    color: #cbd5e1;
    text-decoration: none;
    transition: all 0.18s ease;
  }

  .chapter-quick-btn:hover:not(.disabled) {
    background: rgba(168, 85, 247, 0.2);
    color: #ffffff;
  }

  .chapter-quick-btn.disabled {
    opacity: 0.25;
    pointer-events: none;
  }

  .chapter-selector-pill {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 0 10px;
    height: 32px;
    border: none;
    background: rgba(255, 255, 255, 0.04);
    border-radius: 7px;
    color: #f1f5f9;
    font-size: 12px;
    font-weight: 700;
    cursor: pointer;
    transition: all 0.18s ease;
  }

  .chapter-selector-pill:hover {
    background: rgba(255, 255, 255, 0.08);
    color: #ffffff;
  }

  .header-meta-divider {
    width: 1px;
    height: 24px;
    background: rgba(255, 255, 255, 0.1);
  }

  .reading-meta-cluster {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .header-page-step-btn {
    width: 30px;
    height: 30px;
    border-radius: 8px;
    border: 1px solid rgba(255, 255, 255, 0.08);
    background: rgba(255, 255, 255, 0.04);
    color: #cbd5e1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: background-color 0.15s ease, color 0.15s ease;
  }

  .header-page-step-btn:hover:not(:disabled) {
    background: rgba(168, 85, 247, 0.2);
    color: #ffffff;
  }

  .header-page-step-btn:disabled {
    opacity: 0.3;
    cursor: default;
  }

  .page-counter-pill {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 32px;
    padding: 0 12px;
    min-width: 58px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 9999px;
    font-size: 12px;
    font-weight: 700;
    color: #f1f5f9;
    letter-spacing: 0.02em;
    font-variant-numeric: tabular-nums;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
  }

  .current-page-num {
    color: #ffffff;
    font-weight: 700;
  }

  .page-sep {
    margin: 0 4px;
    color: #64748b;
    font-weight: 500;
  }

  .total-pages-num {
    color: #94a3b8;
    font-weight: 600;
  }

  /* Modal de Exclusão de Download Offline */
  .delete-download-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.78);
    backdrop-filter: blur(8px);
    -webkit-backdrop-filter: blur(8px);
    z-index: 1200;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
    animation: fadeInModal 0.15s ease-out;
  }

  .delete-download-card {
    width: 100%;
    max-width: 400px;
    background: #111218;
    border: 1px solid rgba(244, 63, 94, 0.3);
    border-radius: 16px;
    padding: 24px;
    box-shadow: 0 20px 50px rgba(0, 0, 0, 0.8), 0 0 30px rgba(244, 63, 94, 0.12);
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    animation: scaleInCard 0.18s cubic-bezier(0.16, 1, 0.3, 1);
  }

  @keyframes fadeInModal {
    from { opacity: 0; }
    to { opacity: 1; }
  }

  @keyframes scaleInCard {
    from { opacity: 0; transform: scale(0.95); }
    to { opacity: 1; transform: scale(1); }
  }

  .delete-download-icon-wrap {
    width: 48px;
    height: 48px;
    border-radius: 50%;
    background: rgba(244, 63, 94, 0.12);
    border: 1px solid rgba(244, 63, 94, 0.25);
    display: flex;
    align-items: center;
    justify-content: center;
    margin-bottom: 14px;
  }

  .delete-download-title {
    font-size: 16px;
    font-weight: 700;
    color: #ffffff;
    margin: 0 0 8px 0;
  }

  .delete-download-desc {
    font-size: 13.5px;
    color: #cbd5e1;
    line-height: 1.5;
    margin: 0 0 6px 0;
  }

  .delete-download-subdesc {
    font-size: 12px;
    color: #94a3b8;
    line-height: 1.45;
    margin: 0 0 20px 0;
  }

  .delete-download-actions {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
  }

  .btn-modal-cancel {
    flex: 1;
    height: 40px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.12);
    color: #cbd5e1;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-modal-cancel:hover {
    background: rgba(255, 255, 255, 0.1);
    color: #ffffff;
  }

  .btn-modal-confirm-delete {
    flex: 1.2;
    height: 40px;
    border-radius: 10px;
    background: #e11d48;
    border: 1px solid #f43f5e;
    color: #ffffff;
    font-size: 13px;
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    cursor: pointer;
    transition: all 0.15s ease;
    box-shadow: 0 4px 14px rgba(225, 29, 72, 0.35);
  }

  .btn-modal-confirm-delete:hover {
    background: #be123c;
    box-shadow: 0 6px 20px rgba(225, 29, 72, 0.5);
  }

  /* Right: Actions */
  .header-right-col {
    display: flex;
    align-items: center;
    gap: 8px;
    justify-content: flex-end;
    max-width: 32%;
  }

  .header-action-btn {
    height: 40px;
    padding: 0 12px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.09);
    color: #cbd5e1;
    display: flex;
    align-items: center;
    gap: 7px;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .header-action-btn:hover {
    background: rgba(255, 255, 255, 0.09);
    color: #ffffff;
    border-color: rgba(255, 255, 255, 0.16);
  }

  .action-btn-text {
    font-size: 12px;
    font-weight: 600;
    letter-spacing: -0.01em;
  }

  .header-action-btn.btn-settings.active,
  .header-action-btn.btn-settings:hover {
    background: rgba(168, 85, 247, 0.18);
    border-color: rgba(168, 85, 247, 0.4);
    color: #d8b4fe;
  }

  .header-action-btn.downloaded {
    border-color: rgba(16, 185, 129, 0.4);
    color: #34d399;
  }

  .header-action-btn.btn-fullscreen {
    padding: 0;
    width: 40px;
    justify-content: center;
  }

  .spin-anim {
    animation: spin 1s linear infinite;
  }

  @keyframes spin {
    from { transform: rotate(0deg); }
    to { transform: rotate(360deg); }
  }

  /* Responsive header (breakpoint 900px; 640px rules consolidated at bottom) */
  @media (max-width: 900px) {
    .btn-back-text,
    .action-btn-text,
    .header-meta-divider {
      display: none;
    }

    .btn-glass-back,
    .header-action-btn {
      padding: 0;
      width: 40px;
      justify-content: center;
    }

    .header-center-col {
      gap: 8px;
    }
  }

  /* --------------------------------------------------------------------------
     2. READING CANVAS
     -------------------------------------------------------------------------- */
  .reading-canvas {
    width: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    padding-top: 56px;
    min-height: calc(100vh - 56px);
  }

  .webtoon-stack {
    width: 100%;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    align-items: center;
    transition: max-width 0.2s ease;
  }

  .webtoon-stack.has-gap {
    gap: 12px;
  }

  /* Paginated Stage */
  .paginated-stage {
    width: 100%;
    margin: 0 auto;
    min-height: calc(100vh - 56px);
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    position: relative;
    gap: 12px;
    padding-bottom: 16px;
    touch-action: pan-y pinch-zoom;
  }

  .paginated-slots {
    position: relative;
    width: 100%;
  }

  .paginated-page-wrap {
    width: 100%;
    position: relative;
    z-index: 1;
  }

  .paginated-page-wrap.is-adjacent {
    position: absolute;
    top: 0;
    left: 0;
    width: 100%;
    max-height: 100%;
    overflow: hidden;
    visibility: hidden;
    opacity: 0;
    pointer-events: none;
    z-index: -1;
  }

  .paginated-footer-controls {
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 8px 12px;
    box-sizing: border-box;
  }

  .paginated-foot-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    min-height: 38px;
    padding: 8px 14px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.1);
    color: #e2e8f0;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    transition: background-color 0.18s ease, border-color 0.18s ease, color 0.18s ease;
  }

  .paginated-foot-btn:hover:not(:disabled) {
    background: rgba(168, 85, 247, 0.18);
    border-color: rgba(168, 85, 247, 0.4);
    color: #ffffff;
  }

  .paginated-foot-btn:disabled {
    opacity: 0.35;
    cursor: default;
  }

  .paginated-foot-indicator {
    font-size: 12px;
    font-weight: 700;
    color: #94a3b8;
    font-variant-numeric: tabular-nums;
  }

  /* --------------------------------------------------------------------------
     3. COMPACT RECONSTRUCTED CONCLUSION SECTION
     -------------------------------------------------------------------------- */
  .reader-conclusion-section {
    width: 100%;
    margin: 36px auto 0 auto;
    padding: 0 16px;
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    gap: 20px;
    transition: max-width 0.2s ease;
  }

  /* Refined Integrated Navigation Console */
  .compact-completion-card {
    position: relative;
    border-radius: 16px;
    background: #090a12;
    border: 1px solid rgba(255, 255, 255, 0.08);
    padding: 16px 20px;
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .completion-eyebrow {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    padding-bottom: 2px;
  }

  .completion-status-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 11.5px;
    font-weight: 700;
    color: #e2e8f0;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.06);
    padding: 3px 10px;
    border-radius: 9999px;
  }

  .completion-work-link {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: #94a3b8;
    font-size: 12px;
    font-weight: 500;
    text-decoration: none;
    max-width: 260px;
    transition: color 0.15s ease;
  }

  .completion-work-link:hover {
    color: #c084fc;
  }

  /* Main Hero Next Chapter Banner */
  .next-hero-banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    padding: 14px 18px;
    border-radius: 12px;
    background: linear-gradient(135deg, rgba(124, 58, 237, 0.12) 0%, rgba(168, 85, 247, 0.04) 100%);
    border: 1px solid rgba(168, 85, 247, 0.28);
    transition: all 0.2s ease;
  }

  .next-hero-banner:hover {
    border-color: rgba(168, 85, 247, 0.45);
    box-shadow: 0 4px 20px rgba(168, 85, 247, 0.12);
  }

  .next-hero-left {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
  }

  .next-eyebrow-tag {
    font-size: 10px;
    font-weight: 800;
    color: #fbbf24;
    letter-spacing: 0.08em;
  }

  .next-title-group {
    display: flex;
    align-items: baseline;
    gap: 8px;
    flex-wrap: wrap;
  }

  .next-chapter-headline {
    font-size: 19px;
    font-weight: 800;
    color: #ffffff;
    margin: 0;
    line-height: 1.2;
  }

  .next-chapter-subhead {
    font-size: 13px;
    font-weight: 500;
    color: #94a3b8;
    max-width: 220px;
  }

  .btn-primary-next-hero {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    padding: 11px 22px;
    border-radius: 10px;
    background: linear-gradient(135deg, #7c3aed 0%, #a855f7 100%);
    color: #ffffff;
    font-size: 13.5px;
    font-weight: 800;
    text-decoration: none;
    box-shadow: 0 4px 16px rgba(168, 85, 247, 0.38);
    transition: all 0.2s ease;
    flex-shrink: 0;
    white-space: nowrap;
  }

  .btn-primary-next-hero:hover {
    transform: translateY(-1px);
    box-shadow: 0 6px 24px rgba(168, 85, 247, 0.6);
  }

  .arrow-bounce {
    animation: bounceRight 1.5s ease-in-out infinite;
  }

  @keyframes bounceRight {
    0%, 100% { transform: translateX(0); }
    50% { transform: translateX(4px); }
  }

  /* Caught up celebration banner */
  .caught-up-banner {
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 14px 16px;
    background: rgba(245, 158, 11, 0.07);
    border: 1px solid rgba(245, 158, 11, 0.22);
    border-radius: 12px;
  }

  .caught-up-icon-wrap {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 36px;
    height: 36px;
    border-radius: 8px;
    background: rgba(245, 158, 11, 0.15);
    flex-shrink: 0;
  }

  .caught-up-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .caught-up-title {
    font-size: 14px;
    font-weight: 700;
    color: #ffffff;
  }

  .caught-up-desc {
    font-size: 12px;
    color: #94a3b8;
    margin: 0;
    line-height: 1.4;
  }

  /* Structured Secondary Navigation Deck */
  .integrated-nav-deck {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
  }

  .deck-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 7px;
    flex: 1;
    min-height: 40px;
    padding: 8px 12px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 10px;
    color: #cbd5e1;
    font-size: 12px;
    font-weight: 600;
    text-decoration: none;
    cursor: pointer;
    transition: all 0.2s ease;
    white-space: nowrap;
  }

  .deck-btn:hover {
    background: rgba(168, 85, 247, 0.12);
    border-color: rgba(168, 85, 247, 0.35);
    color: #ffffff;
    transform: translateY(-1px);
  }

  .deck-btn:active {
    transform: translateY(0);
  }

  @media (max-width: 580px) {
    .next-hero-banner {
      flex-direction: column;
      align-items: stretch;
      gap: 12px;
      padding: 12px 14px;
    }

    .btn-primary-next-hero {
      width: 100%;
      min-height: 46px;
    }

    .integrated-nav-deck {
      display: grid;
      grid-template-columns: 1fr;
      gap: 8px;
    }

    .deck-btn {
      min-height: 44px;
    }
  }

  /* --------------------------------------------------------------------------
     BALANCED SENTIMENT REACTIONS DOCK
     -------------------------------------------------------------------------- */
  .reactions-dock-card {
    background: #090a12;
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 14px;
    padding: 16px 18px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .reactions-dock-header {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .reactions-badge {
    font-size: 9.5px;
    font-weight: 800;
    color: #a855f7;
    letter-spacing: 0.08em;
  }

  .reactions-title {
    font-size: 15px;
    font-weight: 700;
    color: #ffffff;
    margin: 0;
  }

  .reactions-capsules-wrap {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 8px;
  }

  .reaction-capsule {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 8px 14px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 9999px;
    color: #cbd5e1;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.2s cubic-bezier(0.16, 1, 0.3, 1);
  }

  .reaction-capsule:hover {
    background: rgba(255, 255, 255, 0.06);
    color: #ffffff;
    transform: translateY(-1px);
  }

  .reaction-capsule.active {
    background: rgba(168, 85, 247, 0.15);
    border-color: var(--vibe-accent, #a855f7);
    color: #ffffff;
    box-shadow: 0 0 12px rgba(168, 85, 247, 0.25);
  }

  .reaction-capsule.pop-anim {
    animation: pulsePop 0.35s ease;
  }

  @keyframes pulsePop {
    0% { transform: scale(1); }
    50% { transform: scale(1.12); }
    100% { transform: scale(1); }
  }

  .reaction-emoji {
    font-size: 16px;
    line-height: 1;
  }

  .reaction-name {
    font-size: 12px;
    font-weight: 700;
  }

  .reaction-count {
    font-size: 10.5px;
    font-weight: 700;
    color: #64748b;
    padding-left: 2px;
  }

  .reaction-count.has-votes {
    color: #c084fc;
  }

  .spectrum-bar-wrap {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding-top: 4px;
  }

  .spectrum-track {
    flex: 1;
    height: 6px;
    border-radius: 9999px;
    overflow: hidden;
    display: flex;
    background: rgba(255, 255, 255, 0.05);
  }

  .spectrum-slice {
    height: 100%;
    transition: width 0.3s ease;
  }

  .spectrum-count-label {
    font-size: 10.5px;
    color: #64748b;
    white-space: nowrap;
  }

  /* --------------------------------------------------------------------------
     HIGH-VISIBILITY COMPACT RED REPORT CARD
     -------------------------------------------------------------------------- */
  .report-problem-card {
    background: rgba(220, 38, 38, 0.09);
    border: 1px solid rgba(239, 68, 68, 0.35);
    border-radius: 12px;
    padding: 12px 16px;
    box-shadow: 0 4px 14px rgba(220, 38, 38, 0.08);
  }

  .report-card-inner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    flex-wrap: wrap;
  }

  .report-left {
    display: flex;
    align-items: center;
    gap: 12px;
    max-width: 65%;
  }

  .report-alert-icon {
    width: 34px;
    height: 34px;
    border-radius: 8px;
    background: rgba(239, 68, 68, 0.15);
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }

  .report-text h4 {
    margin: 0 0 1px 0;
    font-size: 13px;
    font-weight: 700;
    color: #fca5a5;
  }

  .report-text p {
    margin: 0;
    font-size: 11px;
    color: #94a3b8;
    line-height: 1.3;
  }

  .btn-report-red {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 7px 14px;
    border-radius: 7px;
    background: rgba(239, 68, 68, 0.18);
    border: 1px solid rgba(239, 68, 68, 0.4);
    color: #fecaca;
    font-size: 11.5px;
    font-weight: 700;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .btn-report-red:hover {
    background: #ef4444;
    color: #ffffff;
    box-shadow: 0 0 12px rgba(239, 68, 68, 0.45);
  }

  /* --------------------------------------------------------------------------
     CHAPTERS DRAWER
     -------------------------------------------------------------------------- */
  .drawer-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.7);
    backdrop-filter: blur(8px);
    -webkit-backdrop-filter: blur(8px);
    z-index: 90;
  }

  .chapters-drawer-panel {
    position: fixed;
    top: 0;
    right: 0;
    bottom: 0;
    width: min(380px, 90vw);
    background: #090b14;
    border-left: 1px solid rgba(255, 255, 255, 0.1);
    z-index: 95;
    display: flex;
    flex-direction: column;
    animation: drawerIn 0.25s cubic-bezier(0.16, 1, 0.3, 1) forwards;
  }

  @keyframes drawerIn {
    from { transform: translateX(100%); }
    to { transform: translateX(0); }
  }

  .drawer-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 16px 20px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  }

  .drawer-title-group {
    display: flex;
    align-items: center;
    gap: 10px;
  }

  .drawer-title-group h3 {
    margin: 0;
    font-size: 15px;
    font-weight: 700;
    color: #ffffff;
  }

  .btn-close-drawer {
    background: transparent;
    border: none;
    color: #94a3b8;
    cursor: pointer;
  }

  .drawer-search-bar {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 16px;
    background: rgba(255, 255, 255, 0.03);
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  }

  .search-icon {
    color: #64748b;
  }

  .search-input {
    background: transparent;
    border: none;
    color: #ffffff;
    font-size: 13px;
    width: 100%;
    outline: none;
  }

  .drawer-chapters-list {
    flex: 1;
    overflow-y: auto;
    padding: 10px;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .drawer-chapter-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 10px 14px;
    border-radius: 8px;
    color: #cbd5e1;
    text-decoration: none;
    transition: all 0.2s ease;
  }

  .drawer-chapter-item:hover {
    background: rgba(255, 255, 255, 0.06);
    color: #ffffff;
  }

  .drawer-chapter-item.active {
    background: rgba(168, 85, 247, 0.18);
    border: 1px solid rgba(168, 85, 247, 0.35);
    color: #d8b4fe;
  }

  .badge-reading {
    font-size: 10px;
    font-weight: 800;
    color: #a855f7;
    background: rgba(168, 85, 247, 0.2);
    padding: 2px 6px;
    border-radius: 4px;
  }

  /* Notice Toast */
  .notice-toast {
    position: fixed;
    top: 68px;
    left: 50%;
    transform: translateX(-50%);
    background: rgba(14, 11, 22, 0.95);
    border: 1px solid rgba(168, 85, 247, 0.4);
    color: #f1f5f9;
    padding: 8px 18px;
    border-radius: 9999px;
    font-size: 12px;
    font-weight: 600;
    box-shadow: 0 4px 20px rgba(0, 0, 0, 0.6);
    z-index: 100;
  }

  /* Consolidated mobile responsiveness (max-width: 640px) */
  @media (max-width: 640px) {
    .reader-glass-header {
      height: 48px;
      padding: 0 10px;
    }

    .header-left-col {
      max-width: 48%;
      gap: 8px;
    }

    .header-work-title {
      font-size: 12px;
    }

    .chapter-nav-cluster {
      display: none;
    }

    .page-counter-pill {
      font-size: 11px;
      padding: 0 8px;
      height: 28px;
      min-width: 50px;
    }

    .header-page-step-btn {
      display: none;
    }

    .btn-glass-back,
    .header-action-btn {
      width: 32px;
      height: 32px;
    }

    .btn-fullscreen {
      display: none;
    }

    .paginated-foot-btn {
      padding: 8px 10px;
      font-size: 11.5px;
    }

    .compact-completion-card {
      padding: 14px 16px;
    }

    .report-left {
      max-width: 100%;
    }

    .btn-report-red {
      width: 100%;
      justify-content: center;
    }

    .reactions-capsules-wrap {
      gap: 6px;
    }

    .reaction-capsule {
      padding: 7px 11px;
      font-size: 11.5px;
    }
  }

  .reader-comments-deferred {
    padding: 20px;
    text-align: center;
    color: rgba(255, 255, 255, 0.55);
    font-size: 0.85rem;
  }

  .btn-drawer-load-more {
    width: 100%;
    margin-top: 8px;
    padding: 10px 14px;
    border-radius: 10px;
    border: 1px solid rgba(168, 85, 247, 0.35);
    background: rgba(168, 85, 247, 0.14);
    color: #e9d5ff;
    font-size: 0.82rem;
    font-weight: 600;
    cursor: pointer;
  }
</style>
