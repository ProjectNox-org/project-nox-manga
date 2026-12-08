<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { SvelteMap, SvelteSet } from 'svelte/reactivity';
  import { chapterDisplayNumber, chapterReaderHref } from '$lib/chapter-identity';
  import {
    DEFAULT_READER_SETTINGS,
    loadReaderSettings,
    saveReaderSettings,
    subscribeReaderSettings,
    type ReaderSettings
  } from '$lib/reader-settings';
  import { setOfflineReaderActive } from '$lib/stores/offline-reader.svelte';
  import ReaderSettingsModal from '$lib/components/ReaderSettingsModal.svelte';
  import ReadingProgressBar from '$lib/components/ReadingProgressBar.svelte';
  import {
    Download,
    BookOpen,
    Trash2,
    CheckCircle2,
    AlertTriangle,
    ArrowLeft,
    Wifi,
    WifiOff,
    ExternalLink,
    HardDrive,
    Layers,
    ChevronLeft,
    ChevronRight,
    ArrowUpDown,
    Maximize2,
    Minimize2,
    Sliders,
    X,
    Eye,
    CheckSquare,
    Square,
    RotateCw
  } from '@lucide/svelte';
  import {
    getOfflineChapter,
    getOfflineChapters,
    removeOfflineChapter,
    removeOfflineChapters,
    removeOfflineWork,
    groupOfflineChaptersByWork,
    formatStorageBytes,
    estimateChapterStorageBytes,
    getOfflineStorageEstimate,
    queueOfflineEvent,
    revokeOfflineChapterUrls,
    syncOfflineEvents,
    subscribeOfflineChanges,
    cancelChapterDownload,
    isDownloadActive,
    registerDownloadController,
    unregisterDownloadController,
    saveChapterOffline,
    type OfflineChapter,
    type OfflinePage,
    type DownloadedWorkGroup,
    type StorageQuotaEstimate
  } from '$lib/offline-storage';
  import { resolveCoverUrl } from '$lib/covers';

  // State
  let loading = $state(true);
  let allChapters = $state<OfflineChapter[]>([]);
  let groupedWorks = $state<DownloadedWorkGroup[]>([]);
  let selectedWorkId = $state<string | null>(null);
  let sortOrder = $state<'asc' | 'desc'>('asc');
  let isOnline = $state(true);
  let selectedChapterIds = new SvelteSet<string>();
  let retryingProgress = $state<Record<string, number>>({});
  let retryErrorById = $state<Record<string, string>>({});
  let activePolledIds = $state<Record<string, boolean>>({});
  let readVersion = $state(0);
  let storageEstimate = $state<StorageQuotaEstimate>({
    usage: 0,
    quota: 0,
    available: 0,
    supported: false
  });

  // Modal confirmation state
  let confirmModal = $state<{
    type: 'chapter' | 'work' | 'bulk_chapters';
    id: string;
    chapterIds?: string[];
    workId: string;
    title: string;
    message: string;
    submessage?: string;
    sizeFormatted: string;
  } | null>(null);

  // Notification Toast
  let toast = $state<{ message: string; type: 'success' | 'info' | 'error' } | null>(null);
  let toastTimer: any = null;

  function showToast(message: string, type: 'success' | 'info' | 'error' = 'success') {
    if (toastTimer) clearTimeout(toastTimer);
    toast = { message, type };
    toastTimer = setTimeout(() => {
      toast = null;
    }, 4000);
  }

  // Built-in Offline Reader Viewer state (independent hydrated chapter so library refreshes never revoke active blobs)
  let offlineReaderChapter = $state<OfflineChapter | null>(null);
  let offlineReaderWork = $state<DownloadedWorkGroup | null>(null);
  let readerSettings = $state<ReaderSettings>({ ...DEFAULT_READER_SETTINGS });
  let readerMode = $derived(readerSettings.mode);
  let readerCurrentPage = $state(1);
  let readerFullscreen = $state(false);
  let readerUiVisible = $state(true);
  let showReaderSettingsModal = $state(false);
  let readerHideTimer: ReturnType<typeof setTimeout> | null = null;
  let lastReaderScrollY = 0;
  let savedLibraryScrollY = 0;
  let pushedReaderHistoryState = false;
  let ignoreNextPopstate = false;
  let needsLibraryRefreshOnClose = false;

  // Offline reading progress & bitmap pre-decode state
  let lastQueuedOfflinePage = 0;
  let offlineCompletionQueued = false;
  const visibleOfflinePages = new SvelteSet<number>();
  const offlineDecodedImages = new SvelteMap<string, HTMLImageElement>();

  const offlineTotalPages = $derived(
    Math.max(1, offlineReaderChapter?.pages?.length || offlineReaderChapter?.totalPages || 1)
  );

  const offlinePaginatedWindowPages = $derived.by(() => {
    const pages = offlineReaderChapter?.pages || [];
    if (!pages.length) return [] as Array<{ page: OfflinePage; isCurrent: boolean }>;
    const indices = new SvelteSet<number>();
    const curIdx = Math.max(0, Math.min(pages.length - 1, readerCurrentPage - 1));
    if (curIdx > 0) indices.add(curIdx - 1);
    indices.add(curIdx);
    if (curIdx < pages.length - 1) indices.add(curIdx + 1);
    return Array.from(indices).map((idx) => ({
      page: pages[idx],
      isCurrent: idx === curIdx
    }));
  });

  function setReaderMode(mode: 'webtoon' | 'paginated') {
    readerSettings = { ...readerSettings, mode };
    saveReaderSettings(readerSettings);
    visibleOfflinePages.clear();
  }

  function resetReaderHideTimer() {
    readerUiVisible = true;
    if (readerHideTimer) clearTimeout(readerHideTimer);
    if (!showReaderSettingsModal && readerSettings.autoHideControls) {
      readerHideTimer = setTimeout(() => {
        readerUiVisible = false;
      }, 2500);
    }
  }

  function toggleReaderUi() {
    if (readerUiVisible) {
      readerUiVisible = false;
      if (readerHideTimer) clearTimeout(readerHideTimer);
    } else {
      resetReaderHideTimer();
    }
  }

  function predecodeOfflineWindow(centerPage: number) {
    if (typeof window === 'undefined' || !offlineReaderChapter?.pages?.length) return;
    const pages = offlineReaderChapter.pages;
    for (let offset = -1; offset <= 3; offset++) {
      const targetPos = centerPage + offset;
      const p = pages.find((item) => item.position === targetPos);
      if (!p?.blobUrl) continue;
      const key = `${offlineReaderChapter.chapterId}:${p.position}`;
      if (offlineDecodedImages.has(key)) {
        const existing = offlineDecodedImages.get(key)!;
        offlineDecodedImages.delete(key);
        offlineDecodedImages.set(key, existing);
        continue;
      }
      const img = new Image();
      img.decoding = 'async';
      img.onload = () => {
        if ('decode' in img) {
          void img.decode().catch(() => {});
        }
      };
      img.src = p.blobUrl;
      if (img.complete && img.naturalWidth > 0 && 'decode' in img) {
        void img.decode().catch(() => {});
      }
      offlineDecodedImages.set(key, img);
      while (offlineDecodedImages.size > 10) {
        const oldest = offlineDecodedImages.keys().next().value;
        if (!oldest) break;
        offlineDecodedImages.delete(oldest);
      }
    }
  }

  function markOfflinePageProgress(pagePos: number) {
    if (!offlineReaderChapter) return;
    const chapterId = offlineReaderChapter.chapterId;
    const workId = offlineReaderChapter.workId;
    const total = offlineTotalPages;
    const clamped = Math.max(1, Math.min(total, pagePos));

    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(`nox_prog_${chapterId}`, String(clamped));
      }
    } catch { /* ignore storage quota */ }

    const delta = clamped - lastQueuedOfflinePage;
    const reachedHalfway = lastQueuedOfflinePage < total / 2 && clamped >= total / 2;
    if (clamped > lastQueuedOfflinePage && (delta >= 10 || reachedHalfway)) {
      lastQueuedOfflinePage = clamped;
      void queueOfflineEvent({
        type: 'READ_PAGE',
        chapterId,
        workId,
        page: clamped,
        total
      }).catch(() => {});
    }

    if (clamped >= total && !offlineCompletionQueued) {
      offlineCompletionQueued = true;
      lastQueuedOfflinePage = total;
      readVersion++;
      void queueOfflineEvent({
        type: 'CLAIM_XP',
        chapterId,
        workId,
        page: total,
        total
      }).then(() => {
        if (isOnline) void syncOfflineEvents();
      }).catch(() => {});
    }
  }

  function observeOfflinePage(node: HTMLElement, pagePosition: number) {
    if (typeof IntersectionObserver === 'undefined') return {};
    const obs = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            visibleOfflinePages.add(pagePosition);
          } else {
            visibleOfflinePages.delete(pagePosition);
          }
        }
        if (readerSettings.mode === 'webtoon' && visibleOfflinePages.size > 0) {
          const minVis = Math.min(...visibleOfflinePages);
          if (minVis !== readerCurrentPage) {
            readerCurrentPage = minVis;
            predecodeOfflineWindow(minVis);
            markOfflinePageProgress(minVis);
          }
        }
      },
      { rootMargin: '0px', threshold: [0.05, 0.25, 0.5] }
    );
    obs.observe(node);
    return {
      destroy() {
        visibleOfflinePages.delete(pagePosition);
        obs.disconnect();
      }
    };
  }

  $effect(() => {
    if (offlineReaderChapter) {
      predecodeOfflineWindow(readerCurrentPage);
    }
  });

  // Derived metrics
  let totalChaptersCount = $derived(allChapters.length);
  let totalWorksCount = $derived(groupedWorks.length);
  let totalStorageBytes = $derived(
    groupedWorks.reduce((acc, g) => acc + g.totalStorageBytes, 0)
  );

  let selectedWork = $derived.by(() => {
    if (!selectedWorkId) return null;
    return (
      groupedWorks.find(
        (w) => w.workId === selectedWorkId || w.workSlug === selectedWorkId
      ) || null
    );
  });

  let sortedChaptersForSelectedWork = $derived.by(() => {
    if (!selectedWork) return [];
    const list = [...selectedWork.chapters];
    if (sortOrder === 'desc') {
      return list.reverse();
    }
    return list;
  });

  function isOfflineChapterRead(chapter: OfflineChapter): boolean {
    if (typeof localStorage === 'undefined') return false;
    try {
      const saved = Number(localStorage.getItem(`nox_prog_${chapter.chapterId}`) || 0);
      const total = Math.max(1, chapter.totalPages || chapter.pages?.length || 1);
      return Number.isFinite(saved) && saved >= total;
    } catch {
      return false;
    }
  }

  function findNextUnreadChapter(work: DownloadedWorkGroup): { chapter: OfflineChapter; allRead: boolean } | null {
    void readVersion;
    const chapters = work.chapters || [];
    if (!chapters.length) return null;
    let lastReadIdx = -1;
    for (let i = 0; i < chapters.length; i++) {
      if (isOfflineChapterRead(chapters[i])) lastReadIdx = i;
    }
    if (lastReadIdx >= 0) {
      for (let i = lastReadIdx + 1; i < chapters.length; i++) {
        if (!isOfflineChapterRead(chapters[i])) return { chapter: chapters[i], allRead: false };
      }
      for (let i = 0; i < lastReadIdx; i++) {
        if (!isOfflineChapterRead(chapters[i])) return { chapter: chapters[i], allRead: false };
      }
      return { chapter: chapters[chapters.length - 1], allRead: true };
    }
    return { chapter: chapters[0], allRead: false };
  }

  let selectedWorkNextUnread = $derived(selectedWork ? findNextUnreadChapter(selectedWork) : null);

  let globalNextUnread = $derived.by(() => {
    void readVersion;
    for (const work of groupedWorks) {
      const target = findNextUnreadChapter(work);
      if (target && !target.allRead) {
        return { work, ...target };
      }
    }
    if (groupedWorks.length > 0) {
      const firstWork = groupedWorks[0];
      const target = findNextUnreadChapter(firstWork);
      if (target) return { work: firstWork, ...target };
    }
    return null;
  });

  function syncActiveDownloadStates() {
    const next: Record<string, boolean> = {};
    for (const ch of allChapters) {
      if (isDownloadActive(ch.chapterId)) {
        next[ch.chapterId] = true;
      }
    }
    for (const id of Object.keys(retryingProgress)) {
      if (isDownloadActive(id)) {
        next[id] = true;
      }
    }
    activePolledIds = next;
  }

  function handleCancelActiveDownload(chapterId: string, label?: string) {
    cancelChapterDownload(chapterId);
    const nextProgress = { ...retryingProgress };
    delete nextProgress[chapterId];
    retryingProgress = nextProgress;
    const nextPolled = { ...activePolledIds };
    delete nextPolled[chapterId];
    activePolledIds = nextPolled;
    showToast(label ? `Download do capítulo ${label} cancelado.` : 'Download cancelado.', 'info');
  }

  async function handleRetryChapterDownload(chapter: OfflineChapter, work: DownloadedWorkGroup) {
    if (isDownloadActive(chapter.chapterId) || retryingProgress[chapter.chapterId] !== undefined) {
      return;
    }
    const chLabel = chapterDisplayNumber({ number: chapter.number, title: chapter.title });
    const controller = new AbortController();
    registerDownloadController(chapter.chapterId, controller);

    const nextErrs = { ...retryErrorById };
    delete nextErrs[chapter.chapterId];
    retryErrorById = nextErrs;
    retryingProgress = { ...retryingProgress, [chapter.chapterId]: 0 };

    try {
      const res = await fetch(`/api/chapters/${chapter.chapterId}/pages`, { signal: controller.signal });
      if (!res.ok) throw new Error(`Falha HTTP ${res.status}`);
      const payload = await res.json();
      if (!payload?.pages?.length) throw new Error('Capítulo sem páginas disponíveis.');

      await saveChapterOffline(
        {
          id: chapter.chapterId,
          work_id: work.workId,
          number: chapter.number,
          title: chapter.title
        },
        {
          title: work.workTitle,
          slug: work.workSlug,
          cover_id: work.coverId
        },
        payload.pages,
        (loaded, total) => {
          const pct = Math.max(0, Math.min(100, Math.round((loaded / Math.max(1, total)) * 100)));
          retryingProgress = { ...retryingProgress, [chapter.chapterId]: pct };
        },
        controller.signal
      );

      showToast(`Capítulo ${chLabel} baixado novamente com sucesso!`);
      await loadDownloadsData();
    } catch (err: any) {
      if (err?.name === 'AbortError' || controller.signal.aborted) {
        showToast(`Download do capítulo ${chLabel} cancelado.`, 'info');
      } else {
        const msg = err?.message || 'Erro ao baixar novamente.';
        retryErrorById = { ...retryErrorById, [chapter.chapterId]: msg };
        showToast(`Falha ao baixar Capítulo ${chLabel}: ${msg}`, 'error');
      }
    } finally {
      unregisterDownloadController(chapter.chapterId);
      const copy = { ...retryingProgress };
      delete copy[chapter.chapterId];
      retryingProgress = copy;
      syncActiveDownloadStates();
    }
  }

  async function loadDownloadsData() {
    try {
      loading = true;
      const previous = allChapters;
      const [chapters, estimate] = await Promise.all([
        getOfflineChapters(),
        getOfflineStorageEstimate()
      ]);
      if (previous.length > 0) {
        revokeOfflineChapterUrls(previous);
      }
      allChapters = chapters;
      groupedWorks = groupOfflineChaptersByWork(chapters);
      storageEstimate = estimate;

      // Drop stale selection IDs no longer present
      const liveIds = new Set(chapters.map((c) => c.chapterId));
      for (const id of [...selectedChapterIds]) {
        if (!liveIds.has(id)) selectedChapterIds.delete(id);
      }

      // Check URL query param for obra
      if (typeof window !== 'undefined') {
        const urlParams = new URLSearchParams(window.location.search);
        const obraParam = urlParams.get('obra');
        if (obraParam) {
          const match = groupedWorks.find(
            (w) => w.workId === obraParam || w.workSlug === obraParam
          );
          if (match) {
            selectedWorkId = match.workId;
          }
        }
      }
    } catch (err) {
      console.error('Falha ao carregar downloads do IndexedDB:', err);
      allChapters = [];
      groupedWorks = [];
    } finally {
      loading = false;
    }
  }

  function handleSelectWork(workId: string | null) {
    selectedChapterIds.clear();
    selectedWorkId = workId;
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      if (workId) {
        const work = groupedWorks.find((w) => w.workId === workId);
        url.searchParams.set('obra', work?.workSlug || workId);
      } else {
        url.searchParams.delete('obra');
      }
      window.history.pushState({}, '', url.toString());
    }
  }

  function handlePromptDeleteChapter(e: MouseEvent, chapter: OfflineChapter, workTitle: string) {
    e.stopPropagation();
    const size = formatStorageBytes(estimateChapterStorageBytes(chapter));
    confirmModal = {
      type: 'chapter',
      id: chapter.chapterId,
      workId: chapter.workId,
      title: `Remover Capítulo ${chapter.number}?`,
      message: `Tem certeza que deseja remover o download do Capítulo ${chapter.number} de "${workTitle}"?`,
      submessage: `Isso liberará ${size} de armazenamento local no seu dispositivo. Seu histórico de leitura não será afetado.`,
      sizeFormatted: size
    };
  }

  function handlePromptDeleteWork(e: MouseEvent, work: DownloadedWorkGroup) {
    e.stopPropagation();
    const size = formatStorageBytes(work.totalStorageBytes);
    confirmModal = {
      type: 'work',
      id: work.workId,
      workId: work.workId,
      title: `Remover todos os downloads desta obra?`,
      message: `Tem certeza que deseja remover todos os ${work.chaptersCount} capítulos baixados de "${work.workTitle}"?`,
      submessage: `Esta ação liberará aproximadamente ${size} de armazenamento no seu dispositivo.`,
      sizeFormatted: size
    };
  }

  function toggleChapterSelection(chapterId: string) {
    if (selectedChapterIds.has(chapterId)) {
      selectedChapterIds.delete(chapterId);
    } else {
      selectedChapterIds.add(chapterId);
    }
  }

  function toggleSelectAllInWork() {
    if (!selectedWork) return;
    const allSelected = selectedWork.chapters.every((c) => selectedChapterIds.has(c.chapterId));
    if (allSelected) {
      selectedChapterIds.clear();
    } else {
      for (const ch of selectedWork.chapters) {
        selectedChapterIds.add(ch.chapterId);
      }
    }
  }

  function handlePromptDeleteSelectedChapters() {
    if (!selectedWork || selectedChapterIds.size === 0) return;
    const ids = Array.from(selectedChapterIds);
    const chosen = selectedWork.chapters.filter((c) => selectedChapterIds.has(c.chapterId));
    const totalBytes = chosen.reduce((acc, c) => acc + estimateChapterStorageBytes(c), 0);
    const size = formatStorageBytes(totalBytes);
    confirmModal = {
      type: 'bulk_chapters',
      id: ids[0],
      chapterIds: ids,
      workId: selectedWork.workId,
      title: `Remover ${ids.length} ${ids.length === 1 ? 'capítulo selecionado' : 'capítulos selecionados'}?`,
      message: `Tem certeza que deseja excluir ${ids.length} ${ids.length === 1 ? 'capítulo baixado' : 'capítulos baixados'} de "${selectedWork.workTitle}"?`,
      submessage: `Isso liberará aproximadamente ${size} de armazenamento local. Seu histórico de leitura não será afetado.`,
      sizeFormatted: size
    };
  }

  async function handleConfirmDelete() {
    if (!confirmModal) return;
    const { type, id, workId, chapterIds } = confirmModal;
    confirmModal = null;

    try {
      if (type === 'chapter') {
        await removeOfflineChapter(id);
        selectedChapterIds.delete(id);
        showToast('Capítulo removido do armazenamento local.', 'info');
      } else if (type === 'bulk_chapters' && chapterIds?.length) {
        const deletedCount = await removeOfflineChapters(chapterIds);
        selectedChapterIds.clear();
        showToast(`${deletedCount} capítulos removidos do armazenamento local.`, 'info');
      } else if (type === 'work') {
        const deletedCount = await removeOfflineWork(workId);
        selectedChapterIds.clear();
        showToast(`${deletedCount} capítulos removidos com sucesso.`, 'info');
        if (selectedWorkId === workId) {
          handleSelectWork(null);
        }
      }
      await loadDownloadsData();
    } catch (err: any) {
      showToast(`Erro ao remover: ${err.message}`, 'error');
    }
  }

  function handleCancelDelete() {
    confirmModal = null;
  }

  // Offline Reader Launcher (hydrates an independent chapter instance so library reloads never revoke active blobs)
  async function openHydratedOfflineChapter(
    chapter: OfflineChapter,
    work: DownloadedWorkGroup,
    isChapterSwitch = false
  ) {
    const prevActive = offlineReaderChapter;
    let hydrated: OfflineChapter | null = null;
    try {
      hydrated = await getOfflineChapter(chapter.chapterId);
    } catch {
      // Fallback to in-memory clone below
    }

    if (!hydrated) {
      // Fallback clone with fresh Object URLs when blobs exist in memory
      hydrated = {
        ...chapter,
        coverBlobUrl:
          chapter.coverBlob instanceof Blob && typeof URL !== 'undefined'
            ? URL.createObjectURL(chapter.coverBlob)
            : chapter.coverBlobUrl,
        pages: (chapter.pages || []).map((p) => ({
          ...p,
          blobUrl:
            p.blob instanceof Blob && typeof URL !== 'undefined'
              ? URL.createObjectURL(p.blob)
              : p.blobUrl
        }))
      };
    }

    if (!isChapterSwitch && typeof window !== 'undefined') {
      savedLibraryScrollY = window.scrollY || 0;
    }

    offlineDecodedImages.clear();
    visibleOfflinePages.clear();
    lastQueuedOfflinePage = 0;
    offlineCompletionQueued = false;

    const total = Math.max(1, hydrated.pages?.length || hydrated.totalPages || 1);
    let initialPage = 1;
    try {
      if (typeof localStorage !== 'undefined') {
        const saved = Number(localStorage.getItem(`nox_prog_${hydrated.chapterId}`) || 0);
        if (Number.isFinite(saved) && saved > 1 && saved < total) {
          initialPage = saved;
        }
      }
    } catch { /* ignore */ }

    offlineReaderChapter = hydrated;
    offlineReaderWork = work;
    readerCurrentPage = initialPage;
    showReaderSettingsModal = false;
    setOfflineReaderActive(true);
    resetReaderHideTimer();

    if (prevActive && prevActive.chapterId !== hydrated.chapterId) {
      revokeOfflineChapterUrls(prevActive);
    }

    if (typeof document !== 'undefined') {
      document.body.style.overflow = '';
      document.body.classList.add('in-offline-reader');
    }

    if (!isChapterSwitch && typeof window !== 'undefined' && !pushedReaderHistoryState) {
      pushedReaderHistoryState = true;
      window.history.pushState(
        { ...(window.history.state || {}), noxOfflineReader: true },
        '',
        window.location.href
      );
    }

    predecodeOfflineWindow(initialPage);

    if (typeof window !== 'undefined') {
      lastReaderScrollY = 0;
      requestAnimationFrame(() => {
        if (readerSettings.mode === 'webtoon' && initialPage > 1) {
          const el = document.getElementById(`pagina-${initialPage}`);
          if (el) {
            const y = el.getBoundingClientRect().top + window.scrollY - 64;
            window.scrollTo(0, Math.max(0, y));
            lastReaderScrollY = Math.max(0, y);
            return;
          }
        }
        window.scrollTo(0, 0);
      });
    }
  }

  function handleOpenOfflineReader(chapter: OfflineChapter, work: DownloadedWorkGroup) {
    void openHydratedOfflineChapter(chapter, work, false);
  }

  function closeOfflineReaderInternal() {
    const prev = offlineReaderChapter;
    offlineReaderChapter = null;
    offlineReaderWork = null;
    showReaderSettingsModal = false;
    setOfflineReaderActive(false);
    if (readerHideTimer) {
      clearTimeout(readerHideTimer);
      readerHideTimer = null;
    }
    offlineDecodedImages.clear();
    visibleOfflinePages.clear();
    if (prev) {
      revokeOfflineChapterUrls(prev);
    }
    if (typeof document !== 'undefined') {
      document.body.style.overflow = '';
      document.body.classList.remove('in-offline-reader');
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      }
    }
    readerFullscreen = false;
    if (typeof window !== 'undefined') {
      const restoreY = savedLibraryScrollY;
      requestAnimationFrame(() => {
        window.scrollTo(0, restoreY);
      });
    }
    if (needsLibraryRefreshOnClose) {
      needsLibraryRefreshOnClose = false;
      void loadDownloadsData();
    }
  }

  function handleCloseOfflineReader() {
    closeOfflineReaderInternal();
    if (pushedReaderHistoryState && typeof window !== 'undefined') {
      pushedReaderHistoryState = false;
      ignoreNextPopstate = true;
      window.history.back();
    }
  }

  function goToOfflinePaginatedPage(targetPage: number) {
    if (!offlineReaderChapter) return;
    const total = offlineTotalPages;
    const clamped = Math.max(1, Math.min(total, targetPage));
    readerCurrentPage = clamped;
    predecodeOfflineWindow(clamped);
    markOfflinePageProgress(clamped);
    if (typeof window !== 'undefined') {
      window.scrollTo(0, 0);
    }
  }

  function nextOfflinePaginatedPage() {
    if (!offlineReaderChapter) return;
    if (readerCurrentPage < offlineTotalPages) {
      goToOfflinePaginatedPage(readerCurrentPage + 1);
    } else {
      markOfflinePageProgress(offlineTotalPages);
      handleNextOfflineChapter();
    }
  }

  function prevOfflinePaginatedPage() {
    if (!offlineReaderChapter) return;
    if (readerCurrentPage > 1) {
      goToOfflinePaginatedPage(readerCurrentPage - 1);
    } else {
      handlePrevOfflineChapter();
    }
  }

  function handleNextOfflineChapter() {
    if (!offlineReaderChapter || !offlineReaderWork) return;
    markOfflinePageProgress(offlineTotalPages);
    const chapters = offlineReaderWork.chapters;
    const currentIndex = chapters.findIndex((c) => c.chapterId === offlineReaderChapter!.chapterId);
    if (currentIndex !== -1 && currentIndex < chapters.length - 1) {
      void openHydratedOfflineChapter(chapters[currentIndex + 1], offlineReaderWork, true);
    }
  }

  function handlePrevOfflineChapter() {
    if (!offlineReaderChapter || !offlineReaderWork) return;
    const chapters = offlineReaderWork.chapters;
    const currentIndex = chapters.findIndex((c) => c.chapterId === offlineReaderChapter!.chapterId);
    if (currentIndex > 0) {
      void openHydratedOfflineChapter(chapters[currentIndex - 1], offlineReaderWork, true);
    }
  }

  function toggleReaderFullscreen() {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().then(() => {
        readerFullscreen = true;
      }).catch(() => {});
    } else {
      document.exitFullscreen().then(() => {
        readerFullscreen = false;
      }).catch(() => {});
    }
  }

  function handleFullscreenChange() {
    readerFullscreen = typeof document !== 'undefined' && Boolean(document.fullscreenElement);
  }

  let offlineTouchStartX = 0;
  let offlineTouchStartY = 0;
  let offlineTouchStartTime = 0;
  let offlineMultiTouch = false;

  function handleOfflineTouchStart(e: TouchEvent) {
    if (readerSettings.mode !== 'paginated') return;
    if (e.touches.length > 1) {
      offlineMultiTouch = true;
      return;
    }
    offlineMultiTouch = false;
    const t = e.touches[0];
    offlineTouchStartX = t.clientX;
    offlineTouchStartY = t.clientY;
    offlineTouchStartTime = performance.now();
  }

  function handleOfflineTouchEnd(e: TouchEvent) {
    if (readerSettings.mode !== 'paginated' || offlineMultiTouch) {
      offlineMultiTouch = false;
      return;
    }
    if (e.touches.length > 0 || e.changedTouches.length !== 1) return;
    const viewportScale = typeof window !== 'undefined' ? (window.visualViewport?.scale ?? 1) : 1;
    if (viewportScale > 1.05) return;

    const target = e.target as HTMLElement | null;
    if (
      target?.closest('.nox-progress-system') ||
      target?.closest('.settings-sheet') ||
      target?.closest('.offline-reader-nav') ||
      target?.closest('.offline-reader-footer') ||
      target?.closest('.paginated-footer-controls') ||
      target?.closest('button') ||
      target?.closest('a')
    ) {
      return;
    }

    const t = e.changedTouches[0];
    const dx = t.clientX - offlineTouchStartX;
    const dy = t.clientY - offlineTouchStartY;
    const dt = performance.now() - offlineTouchStartTime;
    if (dt > 600 || Math.abs(dx) < 48 || Math.abs(dx) < Math.abs(dy) * 1.4) return;

    if (readerSettings.pagedDirection === 'rtl') {
      if (dx > 0) nextOfflinePaginatedPage();
      else prevOfflinePaginatedPage();
    } else {
      if (dx < 0) nextOfflinePaginatedPage();
      else prevOfflinePaginatedPage();
    }
  }

  function handleOfflineCanvasClick(e: MouseEvent) {
    const target = e.target as HTMLElement | null;
    if (
      target?.closest('button') ||
      target?.closest('a') ||
      target?.closest('input') ||
      target?.closest('.settings-sheet') ||
      target?.closest('.nox-progress-system') ||
      target?.closest('.offline-reader-nav') ||
      target?.closest('.offline-reader-footer') ||
      target?.closest('.paginated-footer-controls')
    ) {
      return;
    }

    if (readerSettings.mode === 'paginated') {
      const clickX = e.clientX;
      const screenWidth = window.innerWidth;
      const threshold = screenWidth * 0.3;
      if (readerSettings.pagedDirection === 'rtl') {
        if (clickX < threshold) nextOfflinePaginatedPage();
        else if (clickX > screenWidth - threshold) prevOfflinePaginatedPage();
        else toggleReaderUi();
      } else {
        if (clickX > screenWidth - threshold) nextOfflinePaginatedPage();
        else if (clickX < threshold) prevOfflinePaginatedPage();
        else toggleReaderUi();
      }
    } else {
      toggleReaderUi();
    }
  }

  function handleOfflineWindowScroll() {
    if (!offlineReaderChapter || typeof window === 'undefined') return;
    const curY = window.scrollY || 0;
    if (readerSettings.autoHideControls && !showReaderSettingsModal) {
      if (curY > lastReaderScrollY + 24 && readerUiVisible && curY > 80) {
        readerUiVisible = false;
        if (readerHideTimer) clearTimeout(readerHideTimer);
      } else if (readerUiVisible) {
        resetReaderHideTimer();
      }
    }
    lastReaderScrollY = curY;

    if (readerSettings.mode === 'webtoon') {
      const docHeight = document.documentElement.scrollHeight;
      if (docHeight > 0 && curY + window.innerHeight >= docHeight - 250) {
        markOfflinePageProgress(offlineTotalPages);
      }
    }
  }

  function handleOfflineKeydown(e: KeyboardEvent) {
    if (!offlineReaderChapter) return;
    const target = e.target as HTMLElement | null;
    const tag = target?.tagName;
    if (
      tag === 'INPUT' ||
      tag === 'TEXTAREA' ||
      tag === 'SELECT' ||
      target?.isContentEditable ||
      target?.closest('[contenteditable]')
    ) {
      if (e.key === 'Escape' && showReaderSettingsModal) {
        showReaderSettingsModal = false;
      }
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    if (showReaderSettingsModal) {
      if (e.key === 'Escape') {
        e.preventDefault();
        showReaderSettingsModal = false;
      }
      return;
    }

    const keyLower = e.key.toLowerCase();
    if (e.key === 'Escape') {
      e.preventDefault();
      handleCloseOfflineReader();
    } else if (e.key === 'ArrowRight' || e.code === 'KeyD' || keyLower === 'd') {
      if (readerSettings.mode === 'paginated') {
        e.preventDefault();
        if (readerSettings.pagedDirection === 'rtl') prevOfflinePaginatedPage();
        else nextOfflinePaginatedPage();
      }
    } else if (e.key === 'ArrowLeft' || e.code === 'KeyA' || keyLower === 'a') {
      if (readerSettings.mode === 'paginated') {
        e.preventDefault();
        if (readerSettings.pagedDirection === 'rtl') nextOfflinePaginatedPage();
        else prevOfflinePaginatedPage();
      }
    } else if (e.code === 'KeyM' || keyLower === 'm') {
      e.preventDefault();
      showReaderSettingsModal = !showReaderSettingsModal;
    }
  }

  function handlePopState() {
    if (ignoreNextPopstate) {
      ignoreNextPopstate = false;
      return;
    }
    if (offlineReaderChapter) {
      pushedReaderHistoryState = false;
      closeOfflineReaderInternal();
      return;
    }
    if (typeof window !== 'undefined') {
      const urlParams = new URLSearchParams(window.location.search);
      const obraParam = urlParams.get('obra');
      if (obraParam) {
        const match = groupedWorks.find(
          (w) => w.workId === obraParam || w.workSlug === obraParam
        );
        selectedWorkId = match ? match.workId : null;
      } else {
        selectedWorkId = null;
      }
    }
  }

  function handleOnlineStatus() {
    isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
    if (isOnline) {
      void syncOfflineEvents();
    }
  }

  function fallbackCover(node: HTMLImageElement) {
    const onError = () => {
      if (!node.src.includes('/brand/nox-symbol.webp')) {
        node.src = '/brand/nox-symbol.webp?v=3';
      }
    };
    node.addEventListener('error', onError);
    return {
      destroy() {
        node.removeEventListener('error', onError);
      }
    };
  }

  function formatShortDate(isoString: string): string {
    try {
      const d = new Date(isoString);
      return d.toLocaleDateString('pt-BR', {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric'
      });
    } catch {
      return '';
    }
  }

  let unsubscribeOfflineSync: (() => void) | null = null;
  let unsubscribeReaderSettingsSync: (() => void) | null = null;
  let activeDownloadPollTimer: ReturnType<typeof setInterval> | null = null;

  onMount(() => {
    isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
    readerSettings = loadReaderSettings();

    window.addEventListener('online', handleOnlineStatus);
    window.addEventListener('offline', handleOnlineStatus);
    window.addEventListener('popstate', handlePopState);
    window.addEventListener('keydown', handleOfflineKeydown);
    window.addEventListener('scroll', handleOfflineWindowScroll, { passive: true });
    document.addEventListener('fullscreenchange', handleFullscreenChange);

    loadDownloadsData().then(() => syncActiveDownloadStates());
    if (isOnline) {
      void syncOfflineEvents();
    }

    activeDownloadPollTimer = setInterval(() => {
      syncActiveDownloadStates();
    }, 1000);

    unsubscribeOfflineSync = subscribeOfflineChanges(() => {
      if (offlineReaderChapter) {
        needsLibraryRefreshOnClose = true;
        return;
      }
      loadDownloadsData().then(() => syncActiveDownloadStates());
    });
    unsubscribeReaderSettingsSync = subscribeReaderSettings((next) => {
      readerSettings = next;
    });
  });

  onDestroy(() => {
    setOfflineReaderActive(false);
    if (activeDownloadPollTimer) {
      clearInterval(activeDownloadPollTimer);
      activeDownloadPollTimer = null;
    }
    if (readerHideTimer) {
      clearTimeout(readerHideTimer);
      readerHideTimer = null;
    }
    if (unsubscribeOfflineSync) {
      unsubscribeOfflineSync();
      unsubscribeOfflineSync = null;
    }
    if (unsubscribeReaderSettingsSync) {
      unsubscribeReaderSettingsSync();
      unsubscribeReaderSettingsSync = null;
    }
    if (offlineReaderChapter) {
      revokeOfflineChapterUrls(offlineReaderChapter);
      offlineReaderChapter = null;
    }
    offlineDecodedImages.clear();
    revokeOfflineChapterUrls(allChapters);
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', handleOnlineStatus);
      window.removeEventListener('offline', handleOnlineStatus);
      window.removeEventListener('popstate', handlePopState);
      window.removeEventListener('keydown', handleOfflineKeydown);
      window.removeEventListener('scroll', handleOfflineWindowScroll);
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      document.body.style.overflow = '';
      document.body.classList.remove('in-offline-reader');
    }
  });
</script>

<svelte:head>
  <title>
    {selectedWork
      ? `${selectedWork.workTitle} · Downloads | Project Nox`
      : 'Downloads | Project Nox'}
  </title>
  <meta
    name="description"
    content="Biblioteca pessoal de capítulos baixados para leitura offline no Project Nox."
  />
</svelte:head>

<div class="downloads-page-root">
  <!-- Toast Notification -->
  {#if toast}
    <div class="toast-floating {toast.type}" role="status" aria-live="polite">
      <span>{toast.message}</span>
    </div>
  {/if}

  <div class="downloads-container" class:library-hidden={Boolean(offlineReaderChapter && offlineReaderWork)}>
    <!-- Header Section -->
    <header class="downloads-header">
      <div class="header-left">
        {#if selectedWork}
          <button
            type="button"
            class="btn-back-breadcrumb"
            onclick={() => handleSelectWork(null)}
          >
            <ArrowLeft size={16} />
            <span>Voltar para todas as obras</span>
          </button>
        {/if}

        <div class="title-with-badge">
          <div class="icon-halo">
            <Download size={22} class="header-icon" />
          </div>
          <div>
            <h1 class="page-title">
              {selectedWork ? selectedWork.workTitle : 'Biblioteca de Downloads'}
            </h1>
            <p class="page-subtitle">
              {selectedWork
                ? `Capítulos baixados desta obra disponíveis para leitura offline`
                : 'Capítulos salvos no seu dispositivo para ler sem internet'}
            </p>
          </div>
        </div>
      </div>

      <!-- Quick Metrics Bar -->
      <div class="header-metrics">
        <div class="metric-pill">
          <Layers size={14} class="metric-icon purple" />
          <span>
            <strong>{totalWorksCount}</strong> {totalWorksCount === 1 ? 'obra' : 'obras'}
          </span>
        </div>

        <div class="metric-pill">
          <Download size={14} class="metric-icon purple" />
          <span>
            <strong>{totalChaptersCount}</strong> {totalChaptersCount === 1 ? 'capítulo' : 'capítulos'}
          </span>
        </div>

        <div class="metric-pill">
          <HardDrive size={14} class="metric-icon gold" />
          <span>
            <strong>{formatStorageBytes(totalStorageBytes)}</strong> usados
            {#if storageEstimate.supported && storageEstimate.quota > 0}
              · {formatStorageBytes(storageEstimate.available)} livres
            {/if}
          </span>
        </div>

        <div class="metric-pill status-pill" class:is-online={isOnline}>
          {#if isOnline}
            <Wifi size={13} class="status-icon green" />
            <span class="status-text">Conectado</span>
          {:else}
            <WifiOff size={13} class="status-icon amber" />
            <span class="status-text">Modo Offline</span>
          {/if}
        </div>
      </div>
    </header>

    <!-- Main Content Area -->
    {#if loading}
      <div class="loading-state">
        <div class="spinner"></div>
        <p>Carregando sua biblioteca de capítulos salvos...</p>
      </div>
    {:else if groupedWorks.length === 0}
      <!-- Empty State -->
      <div class="empty-state-card">
        <div class="empty-icon-wrapper">
          <Download size={44} class="empty-icon" />
        </div>
        <h2 class="empty-title">Você ainda não possui capítulos baixados.</h2>
        <p class="empty-description">
          Acesse a página de qualquer obra no Project Nox e clique no botão de download para salvar capítulos no seu dispositivo e ler offline quando não tiver internet.
        </p>
        <div class="empty-actions">
          <a href="/catalogo" class="btn-primary-explore">
            <BookOpen size={16} />
            <span>Explorar Catálogo</span>
          </a>
        </div>
      </div>
    {:else if !selectedWork}
      <!-- 1. GROUPED WORKS GRID VIEW -->
      <div class="section-toolbar">
        <div class="toolbar-info">
          <span class="toolbar-heading">Obras com Capítulos Baixados</span>
          <span class="toolbar-count">({groupedWorks.length})</span>
        </div>

        {#if globalNextUnread}
          <button
            type="button"
            class="btn-read-offline-mode"
            onclick={() => handleOpenOfflineReader(globalNextUnread.chapter, globalNextUnread.work)}
            title="Continuar leitura offline no próximo capítulo não lido"
          >
            <BookOpen size={14} />
            <span>
              {globalNextUnread.allRead ? 'Reler último' : 'Próximo não lido'} · {globalNextUnread.work.workTitle} (Cap. {chapterDisplayNumber({ number: globalNextUnread.chapter.number, title: globalNextUnread.chapter.title })})
            </span>
          </button>
        {/if}
      </div>

      <div class="works-grid">
        {#each groupedWorks as work (work.workId)}
          <div
            class="work-card-interactive"
            onclick={() => handleSelectWork(work.workId)}
            role="button"
            tabindex="0"
            onkeydown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') handleSelectWork(work.workId);
            }}
          >
            <!-- Work Cover -->
            <div class="work-cover-wrapper">
              <img
                use:fallbackCover
                src={work.coverBlobUrl || resolveCoverUrl(work.coverId, work.workSlug, work.workId, { size: 'thumb' })}
                alt="Capa de {work.workTitle}"
                class="work-cover-img"
                loading="lazy"
                width="160"
                height="220"
              />

              <div class="cover-badge-top">
                {#if work.isFullyDownloaded}
                  <span class="badge-offline-ready">
                    <CheckCircle2 size={11} />
                    <span>Offline</span>
                  </span>
                {:else}
                  <span class="badge-offline-partial">
                    <AlertTriangle size={11} />
                    <span>Parcial</span>
                  </span>
                {/if}
              </div>

              <div class="cover-overlay-hover">
                <span class="hover-view-btn">
                  <span>Ver Capítulos</span>
                  <ChevronRight size={14} />
                </span>
              </div>
            </div>

            <!-- Work Meta -->
            <div class="work-meta">
              <h3 class="work-title" title={work.workTitle}>
                {work.workTitle}
              </h3>

              <div class="work-badges-row">
                <span class="chapters-count-tag">
                  <Download size={12} />
                  <span>{work.chaptersCount} {work.chaptersCount === 1 ? 'capítulo' : 'capítulos'}</span>
                </span>
                <span class="storage-tag">
                  {formatStorageBytes(work.totalStorageBytes)}
                </span>
              </div>

              <div class="work-footer-row">
                <span class="last-download-text">
                  Salvo em {formatShortDate(work.latestDownloadedAt)}
                </span>

                <button
                  type="button"
                  class="btn-icon-trash"
                  title="Remover todos os downloads de {work.workTitle}"
                  aria-label="Remover todos os downloads de {work.workTitle}"
                  onclick={(e) => handlePromptDeleteWork(e, work)}
                >
                  <Trash2 size={15} />
                </button>
              </div>
            </div>
          </div>
        {/each}
      </div>
    {:else}
      <!-- 2. WORK DETAIL CHAPTERS LIST VIEW -->
      <div class="work-detail-view">
        <!-- Selected Work Banner -->
        <div class="selected-work-hero">
          <div class="hero-cover-container">
            <img
              use:fallbackCover
              src={selectedWork.coverBlobUrl || resolveCoverUrl(selectedWork.coverId, selectedWork.workSlug, selectedWork.workId, { size: 'thumb' })}
              alt="Capa de {selectedWork.workTitle}"
              class="hero-cover-img"
              width="140"
              height="190"
            />
          </div>

          <div class="hero-info">
            <div class="hero-tags-row">
              <span class="badge-offline-ready">
                <CheckCircle2 size={12} />
                <span>Disponível no Dispositivo</span>
              </span>
              <span class="hero-stat-pill">
                {selectedWork.chaptersCount} {selectedWork.chaptersCount === 1 ? 'capítulo baixado' : 'capítulos baixados'}
              </span>
              <span class="hero-stat-pill">
                {formatStorageBytes(selectedWork.totalStorageBytes)} ocupados
              </span>
            </div>

            <h2 class="hero-title">{selectedWork.workTitle}</h2>

            <div class="hero-actions-row">
              {#if selectedWorkNextUnread}
                <button
                  type="button"
                  class="btn-read-offline-mode"
                  onclick={() => handleOpenOfflineReader(selectedWorkNextUnread.chapter, selectedWork!)}
                >
                  <BookOpen size={15} />
                  <span>
                    {selectedWorkNextUnread.allRead ? 'Reler último' : 'Próximo não lido'} · Cap. {chapterDisplayNumber({ number: selectedWorkNextUnread.chapter.number, title: selectedWorkNextUnread.chapter.title })}
                  </span>
                </button>
              {/if}

              {#if selectedWork.workSlug}
                <a
                  href="/obra/{selectedWork.workSlug}"
                  class="btn-secondary-link"
                >
                  <BookOpen size={15} />
                  <span>Página da Obra</span>
                  <ExternalLink size={13} />
                </a>
              {/if}

              <button
                type="button"
                class="btn-danger-outline"
                onclick={(e) => handlePromptDeleteWork(e, selectedWork!)}
              >
                <Trash2 size={15} />
                <span>Remover Todos os Downloads</span>
              </button>
            </div>
          </div>
        </div>

        <!-- Chapters List Toolbar -->
        <div class="chapters-toolbar">
          <div class="chapters-count-info">
            <span class="chapters-list-heading">Capítulos Baixados</span>
            <span class="chapters-list-badge">({sortedChaptersForSelectedWork.length})</span>
          </div>

          <div class="chapters-toolbar-actions">
            {#if sortedChaptersForSelectedWork.length > 0}
              <button
                type="button"
                class="btn-sort-toggle"
                onclick={toggleSelectAllInWork}
              >
                {#if sortedChaptersForSelectedWork.every((c) => selectedChapterIds.has(c.chapterId))}
                  <CheckSquare size={14} />
                  <span>Limpar seleção</span>
                {:else}
                  <Square size={14} />
                  <span>Selecionar todos</span>
                {/if}
              </button>
            {/if}

            {#if selectedChapterIds.size > 0}
              <button
                type="button"
                class="btn-danger-outline"
                onclick={handlePromptDeleteSelectedChapters}
              >
                <Trash2 size={14} />
                <span>Excluir ({selectedChapterIds.size})</span>
              </button>
            {/if}

            <button
              type="button"
              class="btn-sort-toggle"
              onclick={() => (sortOrder = sortOrder === 'asc' ? 'desc' : 'asc')}
              title="Inverter ordem de ordenação"
            >
              <ArrowUpDown size={14} />
              <span>{sortOrder === 'asc' ? 'Ordem Crescente (1 → 100)' : 'Ordem Decrescente (100 → 1)'}</span>
            </button>
          </div>
        </div>

        <!-- Chapters Table/Cards List -->
        <div class="chapters-list">
          {#each sortedChaptersForSelectedWork as chapter (chapter.chapterId)}
            {@const isComplete = chapter.pages && chapter.pages.length > 0 && chapter.pages.every((p) => !!p.blobUrl)}
            {@const isDownloadingNow = isDownloadActive(chapter.chapterId) || Boolean(activePolledIds[chapter.chapterId]) || retryingProgress[chapter.chapterId] !== undefined}
            {@const hasRetryError = Boolean(retryErrorById[chapter.chapterId])}
            {@const isChecked = selectedChapterIds.has(chapter.chapterId)}
            {@const chDisplay = chapterDisplayNumber({ number: chapter.number, title: chapter.title })}
            {@const chReaderHref = chapterReaderHref(
              chapter?.chapterId
                ? {
                    id: chapter.chapterId,
                    number: chapter.number,
                    title: chapter.title,
                    work_slug: selectedWork?.workSlug
                  }
                : undefined
            )}
            <div class="chapter-row-card" class:is-selected={isChecked}>
              <div class="chapter-main-info">
                <label class="chapter-checkbox-wrap" aria-label="Selecionar capítulo {chDisplay}">
                  <input
                    type="checkbox"
                    checked={isChecked}
                    onchange={() => toggleChapterSelection(chapter.chapterId)}
                    class="chapter-checkbox-input"
                  />
                </label>
                <div class="chapter-status-indicator" class:complete={isComplete} class:incomplete={!isComplete}>
                  {#if isComplete}
                    <CheckCircle2 size={17} class="status-check" />
                  {:else}
                    <AlertTriangle size={17} class="status-warn" />
                  {/if}
                </div>

                <div class="chapter-text-block">
                  <div class="chapter-title-line">
                    <span class="chapter-number-label">
                      Capítulo {chDisplay}
                    </span>
                    {#if chapter.title}
                      <span class="chapter-sub-title">— {chapter.title}</span>
                    {/if}
                  </div>

                  <div class="chapter-meta-line">
                    <span class="meta-item">{chapter.totalPages} páginas</span>
                    <span class="meta-dot">•</span>
                    <span class="meta-item">{formatStorageBytes(estimateChapterStorageBytes(chapter))}</span>
                    <span class="meta-dot">•</span>
                    <span class="meta-item">Baixado em {formatShortDate(chapter.downloadedAt)}</span>
                  </div>
                </div>
              </div>

              <!-- Chapter Actions -->
              <div class="chapter-actions-group">
                {#if isDownloadingNow}
                  <button
                    type="button"
                    class="btn-cancel-download"
                    title="Cancelar download em andamento"
                    onclick={() => handleCancelActiveDownload(chapter.chapterId, chDisplay)}
                  >
                    <X size={14} />
                    <span>Cancelar ({retryingProgress[chapter.chapterId] ?? 0}%)</span>
                  </button>
                {:else if !isComplete || hasRetryError}
                  <button
                    type="button"
                    class="btn-retry-download"
                    title="Tentar baixar este capítulo novamente"
                    onclick={() => handleRetryChapterDownload(chapter, selectedWork!)}
                  >
                    <RotateCw size={14} />
                    <span>Tentar novamente</span>
                  </button>
                {/if}

                <!-- Direct Offline Reader Button -->
                <button
                  type="button"
                  class="btn-read-offline-mode"
                  title="Abrir no leitor offline independente de conexão"
                  onclick={() => handleOpenOfflineReader(chapter, selectedWork!)}
                >
                  <Eye size={14} />
                  <span>Ler Offline</span>
                </button>

                <!-- Canonical Reader Link (if online) -->
                {#if isOnline && chReaderHref}
                  <a
                    href={chReaderHref}
                    class="btn-read-online"
                    title="Abrir no leitor completo com comentários e reações"
                  >
                    <BookOpen size={14} />
                    <span>Leitor Completo</span>
                  </a>
                {/if}

                <!-- Delete Single Chapter -->
                <button
                  type="button"
                  class="btn-icon-trash-chapter"
                  title="Remover Capítulo {chDisplay}"
                  aria-label="Remover Capítulo {chDisplay}"
                  onclick={(e) => handlePromptDeleteChapter(e, chapter, selectedWork!.workTitle)}
                >
                  <Trash2 size={16} />
                </button>
              </div>
            </div>
          {/each}
        </div>
      </div>
    {/if}
  </div>

  <!-- CONFIRMATION MODAL -->
  {#if confirmModal}
    <div
      class="modal-backdrop"
      onclick={handleCancelDelete}
      role="presentation"
    >
      <div
        class="modal-card"
        onclick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="modal-title"
      >
        <div class="modal-icon-badge danger">
          <Trash2 size={24} />
        </div>

        <h3 id="modal-title" class="modal-title">{confirmModal.title}</h3>
        <p class="modal-message">{confirmModal.message}</p>
        {#if confirmModal.submessage}
          <p class="modal-submessage">{confirmModal.submessage}</p>
        {/if}

        <div class="modal-actions">
          <button
            type="button"
            class="btn-modal-cancel"
            onclick={handleCancelDelete}
          >
            Cancelar
          </button>
          <button
            type="button"
            class="btn-modal-confirm-danger"
            onclick={handleConfirmDelete}
          >
            Confirmar Exclusão
          </button>
        </div>
      </div>
    </div>
  {/if}

  <!-- BUILT-IN OFFLINE READER VIEWER (FULL PARITY WITH ONLINE READER) -->
  {#if offlineReaderChapter && offlineReaderWork}
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <div
      class="offline-reader-modal theme-{readerSettings.theme}"
      class:is-fullscreen={readerFullscreen}
      class:is-paginated={readerMode === 'paginated'}
      onclick={handleOfflineCanvasClick}
      role="dialog"
      aria-modal="true"
      tabindex="-1"
      aria-label="Leitor Offline do Capítulo {offlineReaderChapter.number}"
    >
      <!-- Reader Header Bar -->
      <header
        class="offline-reader-nav"
        class:ui-hidden={!readerUiVisible && !showReaderSettingsModal}
      >
        <div class="nav-left">
          <button
            type="button"
            class="btn-reader-back"
            onclick={handleCloseOfflineReader}
            aria-label="Fechar leitor"
            title="Fechar leitor (Esc)"
          >
            <ArrowLeft size={16} />
            <span class="btn-back-label">Fechar</span>
          </button>

          <div class="reader-titles">
            <span class="reader-work-title">{offlineReaderWork.workTitle}</span>
            <span class="reader-chapter-pill">Cap. {offlineReaderChapter.number}</span>
          </div>
        </div>

        <div class="nav-right">
          <!-- Mode Switcher (desktop) -->
          <div class="reader-mode-toggle">
            <button
              type="button"
              class="btn-mode"
              class:active={readerMode === 'webtoon'}
              onclick={() => setReaderMode('webtoon')}
            >
              Webtoon
            </button>
            <button
              type="button"
              class="btn-mode"
              class:active={readerMode === 'paginated'}
              onclick={() => setReaderMode('paginated')}
            >
              Paginado
            </button>
          </div>

          <!-- Page Indicator -->
          <div class="page-counter-pill" title="Página atual / Total">
            {readerCurrentPage} / {offlineTotalPages}
          </div>

          <!-- Settings Modal Toggle -->
          <button
            type="button"
            class="btn-reader-icon"
            class:active={showReaderSettingsModal}
            title="Ajustes de Leitura (M)"
            aria-label="Ajustes de leitura"
            onclick={(e) => {
              e.stopPropagation();
              showReaderSettingsModal = !showReaderSettingsModal;
              resetReaderHideTimer();
            }}
          >
            <Sliders size={16} />
          </button>

          <!-- Fullscreen Toggle -->
          <button
            type="button"
            class="btn-reader-icon"
            title="Alternar Tela Cheia"
            aria-label="Alternar tela cheia"
            onclick={toggleReaderFullscreen}
          >
            {#if readerFullscreen}
              <Minimize2 size={16} />
            {:else}
              <Maximize2 size={16} />
            {/if}
          </button>

          <!-- Close Button -->
          <button
            type="button"
            class="btn-reader-icon btn-close-x"
            title="Fechar"
            aria-label="Fechar"
            onclick={handleCloseOfflineReader}
          >
            <X size={18} />
          </button>
        </div>
      </header>

      <!-- Reading Progress Bar (full parity with online reader) -->
      {#if readerSettings.progressPosition !== 'off'}
        <ReadingProgressBar
          mode={readerSettings.mode}
          pagedDirection={readerSettings.pagedDirection}
          currentPage={readerCurrentPage}
          totalPages={offlineTotalPages}
          position={readerSettings.progressPosition}
          display={readerSettings.progressDisplay}
          uiVisible={readerUiVisible}
          onPageJump={(p, opts) => {
            if (readerSettings.mode === 'paginated') {
              goToOfflinePaginatedPage(p);
            } else {
              readerCurrentPage = p;
              markOfflinePageProgress(p);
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

      <!-- Reader Body Content -->
      <div class="offline-reader-body" class:paginated-mode={readerMode === 'paginated'}>
        {#if readerMode === 'webtoon'}
          <!-- Webtoon continuous vertical scroll (uses .webtoon-stack for ReadingProgressBar parity) -->
          <div
            class="webtoon-stack webtoon-stream"
            class:has-gap={readerSettings.gap}
            style={readerSettings.fit === 'full' ? 'max-width: 100%;' : `max-width: ${readerSettings.width}px;`}
          >
            {#each offlineReaderChapter.pages as pageItem (pageItem.position)}
              <div
                id="pagina-{pageItem.position}"
                use:observeOfflinePage={pageItem.position}
                class="offline-page-item"
                style={pageItem.width && pageItem.height
                  ? `aspect-ratio:${pageItem.width}/${pageItem.height};`
                  : 'min-height: 300px;'}
              >
                {#if pageItem.blobUrl}
                  <img
                    src={pageItem.blobUrl}
                    alt="Página {pageItem.position}"
                    width={pageItem.width || undefined}
                    height={pageItem.height || undefined}
                    decoding="async"
                    class="offline-page-img"
                  />
                {:else}
                  <div class="offline-page-missing">
                    <AlertTriangle size={24} />
                    <span>Página {pageItem.position} indisponível offline</span>
                  </div>
                {/if}
              </div>
            {/each}
          </div>
        {:else}
          <!-- Paginated view with zero-flash 3-slot window & touch swipe -->
          {@const currentIdx = offlineReaderWork.chapters.findIndex((c) => c.chapterId === offlineReaderChapter!.chapterId)}
          {@const hasPrevChap = currentIdx > 0}
          {@const hasNextChap = currentIdx !== -1 && currentIdx < offlineReaderWork.chapters.length - 1}
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <div
            class="paginated-view"
            style={readerSettings.fit === 'full' ? 'max-width: 100%;' : `max-width: ${readerSettings.width}px;`}
            ontouchstart={handleOfflineTouchStart}
            ontouchend={handleOfflineTouchEnd}
          >
            <div class="offline-paginated-slots">
              {#each offlinePaginatedWindowPages as slot (slot.page.position)}
                <div
                  class="offline-paginated-wrap"
                  class:is-adjacent={!slot.isCurrent}
                  aria-hidden={!slot.isCurrent}
                >
                  {#if slot.page.blobUrl}
                    <img
                      src={slot.page.blobUrl}
                      alt="Página {slot.page.position}"
                      width={slot.page.width || undefined}
                      height={slot.page.height || undefined}
                      decoding="async"
                      class="offline-single-img"
                    />
                  {:else}
                    <div class="offline-page-missing">
                      <AlertTriangle size={28} />
                      <span>Página {slot.page.position} indisponível offline</span>
                    </div>
                  {/if}
                </div>
              {/each}
            </div>

            <nav class="paginated-footer-controls" aria-label="Navegação de páginas">
              <button
                type="button"
                class="paginated-foot-btn"
                onclick={(e) => {
                  e.stopPropagation();
                  if (readerSettings.pagedDirection === 'rtl') nextOfflinePaginatedPage();
                  else prevOfflinePaginatedPage();
                }}
                disabled={readerSettings.pagedDirection === 'rtl'
                  ? readerCurrentPage >= offlineTotalPages && !hasNextChap
                  : readerCurrentPage <= 1 && !hasPrevChap}
              >
                <ChevronLeft size={16} />
                <span>
                  {#if readerSettings.pagedDirection === 'rtl'}
                    {readerCurrentPage >= offlineTotalPages && hasNextChap ? 'Próx. Cap.' : 'Próxima'}
                  {:else}
                    {readerCurrentPage <= 1 && hasPrevChap ? 'Cap. Ant.' : 'Anterior'}
                  {/if}
                </span>
              </button>

              <span class="paginated-foot-indicator">
                {readerCurrentPage} / {offlineTotalPages}
              </span>

              <button
                type="button"
                class="paginated-foot-btn"
                onclick={(e) => {
                  e.stopPropagation();
                  if (readerSettings.pagedDirection === 'rtl') prevOfflinePaginatedPage();
                  else nextOfflinePaginatedPage();
                }}
                disabled={readerSettings.pagedDirection === 'rtl'
                  ? readerCurrentPage <= 1 && !hasPrevChap
                  : readerCurrentPage >= offlineTotalPages && !hasNextChap}
              >
                <span>
                  {#if readerSettings.pagedDirection === 'rtl'}
                    {readerCurrentPage <= 1 && hasPrevChap ? 'Cap. Ant.' : 'Anterior'}
                  {:else}
                    {readerCurrentPage >= offlineTotalPages && hasNextChap ? 'Próx. Cap.' : 'Próxima'}
                  {/if}
                </span>
                <ChevronRight size={16} />
              </button>
            </nav>
          </div>
        {/if}
      </div>

      <!-- Reader Footer Bar (using div instead of footer so app.css footer rule never applies) -->
      <div
        class="offline-reader-footer"
        class:ui-hidden={!readerUiVisible && !showReaderSettingsModal}
      >
        <button
          type="button"
          class="btn-footer-step"
          onclick={handlePrevOfflineChapter}
          disabled={offlineReaderWork.chapters.findIndex((c) => c.chapterId === offlineReaderChapter!.chapterId) <= 0}
        >
          <ArrowLeft size={15} />
          <span class="footer-step-full">Capítulo Anterior</span>
          <span class="footer-step-short">Anterior</span>
        </button>

        <span class="footer-center-tag">
          {offlineTotalPages} páginas offline
        </span>

        <button
          type="button"
          class="btn-footer-step"
          onclick={handleNextOfflineChapter}
          disabled={offlineReaderWork.chapters.findIndex((c) => c.chapterId === offlineReaderChapter!.chapterId) >= offlineReaderWork.chapters.length - 1}
        >
          <span class="footer-step-full">Próximo Capítulo</span>
          <span class="footer-step-short">Próximo</span>
          <ChevronRight size={15} />
        </button>
      </div>

      {#if showReaderSettingsModal}
        <ReaderSettingsModal
          settings={readerSettings}
          totalPages={offlineTotalPages}
          currentPage={readerCurrentPage}
          onClose={() => (showReaderSettingsModal = false)}
          onUpdate={(s) => {
            const prevMode = readerSettings.mode;
            readerSettings = s;
            saveReaderSettings(s);
            if (s.mode !== prevMode) {
              visibleOfflinePages.clear();
            }
          }}
          onJumpPage={(p) => {
            if (readerSettings.mode === 'paginated') {
              goToOfflinePaginatedPage(p);
            } else {
              readerCurrentPage = p;
              markOfflinePageProgress(p);
              const el = document.getElementById(`pagina-${p}`);
              if (el) {
                const y = el.getBoundingClientRect().top + window.scrollY - 64;
                window.scrollTo(0, Math.max(0, y));
              }
            }
          }}
        />
      {/if}
    </div>
  {/if}
</div>

<style>
  /* ----------------------------------------------------
     BASE & LAYOUT
  ---------------------------------------------------- */
  :global(body.in-offline-reader .site-header),
  :global(body.in-offline-reader .mobile-bottom),
  :global(body.in-offline-reader .site-footer) {
    display: none !important;
  }

  :global(body.in-offline-reader) .downloads-page-root {
    padding-bottom: 0;
  }

  .downloads-page-root {
    min-height: 100vh;
    background: #06070c;
    color: #eceaf1;
    padding-bottom: 80px;
  }

  .downloads-container.library-hidden {
    display: none;
  }

  .downloads-container {
    max-width: 1280px;
    margin: 0 auto;
    padding: 32px 20px 48px;
  }

  /* ----------------------------------------------------
     HEADER
  ---------------------------------------------------- */
  .downloads-header {
    display: flex;
    flex-direction: column;
    gap: 20px;
    margin-bottom: 32px;
    padding-bottom: 24px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  }

  @media (min-width: 860px) {
    .downloads-header {
      flex-direction: row;
      align-items: flex-end;
      justify-content: space-between;
    }
  }

  .header-left {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .btn-back-breadcrumb {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    background: transparent;
    border: none;
    color: #b59af5;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    padding: 4px 0;
    transition: color 0.2s ease, transform 0.2s ease;
    align-self: flex-start;
  }

  .btn-back-breadcrumb:hover {
    color: #dfc28d;
    transform: translateX(-3px);
  }

  .title-with-badge {
    display: flex;
    align-items: center;
    gap: 16px;
  }

  .icon-halo {
    width: 48px;
    height: 48px;
    border-radius: 12px;
    background: linear-gradient(135deg, rgba(124, 58, 237, 0.25), rgba(201, 170, 115, 0.15));
    border: 1px solid rgba(181, 154, 245, 0.3);
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    box-shadow: 0 0 20px rgba(124, 58, 237, 0.25);
  }

  :global(.header-icon) {
    color: #b59af5;
  }

  .page-title {
    font-size: 26px;
    font-weight: 800;
    color: #f2f0f7;
    margin: 0;
    letter-spacing: -0.02em;
    line-height: 1.2;
  }

  @media (min-width: 640px) {
    .page-title {
      font-size: 30px;
    }
  }

  .page-subtitle {
    font-size: 14px;
    color: #9d99ab;
    margin: 4px 0 0 0;
  }

  /* ----------------------------------------------------
     HEADER METRICS
  ---------------------------------------------------- */
  .header-metrics {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }

  .metric-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 12px;
    border-radius: 999px;
    background: rgba(13, 16, 26, 0.85);
    border: 1px solid rgba(255, 255, 255, 0.08);
    font-size: 12px;
    color: #c5c2d3;
  }

  .metric-pill strong {
    color: #f2f0f7;
    font-weight: 700;
  }

  :global(.metric-icon.purple) {
    color: #b59af5;
  }

  :global(.metric-icon.gold) {
    color: #dfc28d;
  }

  .status-pill {
    border-color: rgba(255, 255, 255, 0.12);
  }

  .status-pill.is-online {
    background: rgba(16, 185, 129, 0.12);
    border-color: rgba(16, 185, 129, 0.3);
  }

  :global(.status-icon.green) {
    color: #10b981;
  }

  :global(.status-icon.amber) {
    color: #f59e0b;
  }

  .status-text {
    font-weight: 600;
  }

  .is-online .status-text {
    color: #6ee7b7;
  }

  /* ----------------------------------------------------
     EMPTY STATE
  ---------------------------------------------------- */
  .empty-state-card {
    text-align: center;
    padding: 64px 24px;
    border-radius: 20px;
    background: rgba(11, 13, 23, 0.7);
    border: 1px dashed rgba(181, 154, 245, 0.25);
    max-width: 580px;
    margin: 40px auto;
  }

  .empty-icon-wrapper {
    width: 80px;
    height: 80px;
    margin: 0 auto 20px;
    border-radius: 24px;
    background: linear-gradient(135deg, rgba(124, 58, 237, 0.2), rgba(201, 170, 115, 0.1));
    border: 1px solid rgba(181, 154, 245, 0.3);
    display: flex;
    align-items: center;
    justify-content: center;
    box-shadow: 0 8px 32px rgba(124, 58, 237, 0.2);
  }

  :global(.empty-icon) {
    color: #b59af5;
  }

  .empty-title {
    font-size: 20px;
    font-weight: 750;
    color: #f2f0f7;
    margin: 0 0 10px;
  }

  .empty-description {
    font-size: 14px;
    color: #9d99ab;
    line-height: 1.6;
    margin: 0 0 24px;
  }

  .btn-primary-explore {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 12px 24px;
    border-radius: 12px;
    background: linear-gradient(135deg, #7c3aed, #6d28d9);
    border: 1px solid rgba(181, 154, 245, 0.4);
    color: #ffffff;
    font-size: 14px;
    font-weight: 700;
    cursor: pointer;
    box-shadow: 0 4px 16px rgba(124, 58, 237, 0.4);
    transition: transform 0.2s ease, box-shadow 0.2s ease;
  }

  .btn-primary-explore:hover {
    transform: translateY(-2px);
    box-shadow: 0 6px 24px rgba(124, 58, 237, 0.55);
  }

  /* ----------------------------------------------------
     SECTION TOOLBAR
  ---------------------------------------------------- */
  .section-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 20px;
  }

  .toolbar-info {
    display: flex;
    align-items: baseline;
    gap: 8px;
  }

  .toolbar-heading {
    font-size: 18px;
    font-weight: 750;
    color: #eceaf1;
  }

  .toolbar-count {
    font-size: 14px;
    color: #dfc28d;
    font-weight: 700;
  }

  /* ----------------------------------------------------
     WORKS GRID (MAIN VIEW)
  ---------------------------------------------------- */
  .works-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
  }

  @media (min-width: 640px) {
    .works-grid {
      grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
      gap: 20px;
    }
  }

  @media (min-width: 1024px) {
    .works-grid {
      grid-template-columns: repeat(3, 1fr);
      gap: 24px;
    }
  }

  @media (min-width: 1360px) {
    .works-grid {
      grid-template-columns: repeat(4, 1fr);
      gap: 24px;
    }
  }

  .work-card-interactive {
    display: flex;
    flex-direction: column;
    background: rgba(11, 13, 23, 0.85);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 14px;
    overflow: hidden;
    cursor: pointer;
    transition: transform 0.25s cubic-bezier(0.16, 1, 0.3, 1),
                border-color 0.25s ease,
                box-shadow 0.25s ease;
    user-select: none;
  }

  @media (min-width: 640px) {
    .work-card-interactive {
      border-radius: 16px;
    }
  }

  .work-card-interactive:hover {
    transform: translateY(-4px);
    border-color: rgba(181, 154, 245, 0.35);
    box-shadow: 0 12px 32px rgba(10, 12, 24, 0.8), 0 0 20px rgba(124, 58, 237, 0.2);
  }

  .work-cover-wrapper {
    position: relative;
    width: 100%;
    aspect-ratio: 3 / 4;
    background: #080a12;
    overflow: hidden;
  }

  .work-cover-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    transition: transform 0.35s ease;
  }

  .work-card-interactive:hover .work-cover-img {
    transform: scale(1.04);
  }

  .cover-badge-top {
    position: absolute;
    top: 8px;
    left: 8px;
    z-index: 2;
  }

  @media (min-width: 640px) {
    .cover-badge-top {
      top: 10px;
      left: 10px;
    }
  }

  .badge-offline-ready {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    background: rgba(6, 78, 59, 0.9);
    border: 1px solid rgba(52, 211, 153, 0.4);
    color: #a7f3d0;
    font-size: 10px;
    font-weight: 700;
    padding: 2px 7px;
    border-radius: 6px;
    backdrop-filter: blur(6px);
  }

  @media (min-width: 640px) {
    .badge-offline-ready {
      font-size: 11px;
      padding: 3px 8px;
    }
  }

  .badge-offline-partial {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    background: rgba(120, 53, 15, 0.9);
    border: 1px solid rgba(251, 191, 36, 0.4);
    color: #fde68a;
    font-size: 10px;
    font-weight: 700;
    padding: 2px 7px;
    border-radius: 6px;
    backdrop-filter: blur(6px);
  }

  @media (min-width: 640px) {
    .badge-offline-partial {
      font-size: 11px;
      padding: 3px 8px;
    }
  }

  .cover-overlay-hover {
    position: absolute;
    inset: 0;
    background: linear-gradient(to top, rgba(6, 7, 12, 0.95) 0%, rgba(6, 7, 12, 0.4) 60%, transparent 100%);
    display: flex;
    align-items: flex-end;
    justify-content: center;
    padding-bottom: 16px;
    opacity: 0;
    transition: opacity 0.25s ease;
    z-index: 3;
  }

  .work-card-interactive:hover .cover-overlay-hover {
    opacity: 1;
  }

  .hover-view-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    background: #b59af5;
    color: #0c091f;
    font-size: 12px;
    font-weight: 750;
    padding: 6px 14px;
    border-radius: 999px;
    box-shadow: 0 4px 12px rgba(181, 154, 245, 0.4);
    transform: translateY(6px);
    transition: transform 0.25s ease;
  }

  .work-card-interactive:hover .hover-view-btn {
    transform: translateY(0);
  }

  .work-meta {
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    flex-grow: 1;
  }

  @media (min-width: 640px) {
    .work-meta {
      padding: 14px 16px;
      gap: 8px;
    }
  }

  .work-title {
    font-size: 13px;
    font-weight: 750;
    color: #f2f0f7;
    margin: 0;
    line-height: 1.3;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    text-overflow: ellipsis;
    min-height: 2.6em;
  }

  @media (min-width: 640px) {
    .work-title {
      font-size: 15px;
      min-height: 2.7em;
    }
  }

  .work-badges-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }

  .chapters-count-tag {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    font-weight: 700;
    color: #b59af5;
  }

  @media (min-width: 640px) {
    .chapters-count-tag {
      font-size: 12px;
    }
  }

  .storage-tag {
    font-size: 10px;
    font-weight: 600;
    color: #9d99ab;
    background: rgba(255, 255, 255, 0.05);
    padding: 2px 6px;
    border-radius: 4px;
  }

  @media (min-width: 640px) {
    .storage-tag {
      font-size: 11px;
      padding: 2px 7px;
    }
  }

  .work-footer-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-top: 2px;
    padding-top: 6px;
    border-top: 1px solid rgba(255, 255, 255, 0.06);
  }

  @media (min-width: 640px) {
    .work-footer-row {
      margin-top: 4px;
      padding-top: 8px;
    }
  }

  .last-download-text {
    font-size: 10px;
    color: #7d7a8d;
  }

  @media (min-width: 640px) {
    .last-download-text {
      font-size: 11px;
    }
  }

  .btn-icon-trash {
    background: transparent;
    border: none;
    color: #7d7a8d;
    cursor: pointer;
    padding: 6px;
    border-radius: 8px;
    transition: color 0.2s ease, background 0.2s ease;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .btn-icon-trash:hover {
    color: #ef4444;
    background: rgba(239, 68, 68, 0.12);
  }

  /* ----------------------------------------------------
     WORK DETAIL VIEW
  ---------------------------------------------------- */
  .work-detail-view {
    display: flex;
    flex-direction: column;
    gap: 20px;
  }

  @media (min-width: 680px) {
    .work-detail-view {
      gap: 24px;
    }
  }

  .selected-work-hero {
    display: flex;
    flex-direction: row;
    align-items: center;
    gap: 16px;
    background: rgba(11, 13, 23, 0.85);
    border: 1px solid rgba(181, 154, 245, 0.2);
    border-radius: 16px;
    padding: 16px;
  }

  @media (min-width: 680px) {
    .selected-work-hero {
      padding: 24px 28px;
      gap: 28px;
      border-radius: 20px;
    }
  }

  .hero-cover-container {
    width: 80px;
    height: 108px;
    border-radius: 10px;
    overflow: hidden;
    flex-shrink: 0;
    border: 1px solid rgba(181, 154, 245, 0.3);
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.6);
  }

  @media (min-width: 680px) {
    .hero-cover-container {
      width: 120px;
      height: 160px;
      border-radius: 12px;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.6);
    }
  }

  .hero-cover-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .hero-info {
    display: flex;
    flex-direction: column;
    gap: 8px;
    flex-grow: 1;
    min-width: 0;
  }

  @media (min-width: 680px) {
    .hero-info {
      gap: 12px;
    }
  }

  .hero-tags-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }

  .hero-stat-pill {
    font-size: 11px;
    font-weight: 600;
    color: #dfc28d;
    background: rgba(201, 170, 115, 0.1);
    border: 1px solid rgba(201, 170, 115, 0.25);
    padding: 2px 8px;
    border-radius: 999px;
  }

  @media (min-width: 680px) {
    .hero-stat-pill {
      font-size: 12px;
      padding: 3px 10px;
    }
  }

  .hero-title {
    font-size: 18px;
    font-weight: 800;
    color: #f2f0f7;
    margin: 0;
    line-height: 1.25;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  @media (min-width: 680px) {
    .hero-title {
      font-size: 28px;
      white-space: normal;
    }
  }

  .hero-actions-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin-top: 2px;
  }

  @media (min-width: 680px) {
    .hero-actions-row {
      gap: 12px;
      margin-top: 4px;
    }
  }

  .btn-secondary-link {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 12px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.12);
    color: #eceaf1;
    font-size: 12px;
    font-weight: 600;
    transition: background 0.2s ease, border-color 0.2s ease;
  }

  @media (min-width: 680px) {
    .btn-secondary-link {
      padding: 8px 14px;
      border-radius: 10px;
      font-size: 13px;
    }
  }

  .btn-secondary-link:hover {
    background: rgba(255, 255, 255, 0.1);
    border-color: rgba(181, 154, 245, 0.4);
  }

  .btn-danger-outline {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 12px;
    border-radius: 8px;
    background: rgba(239, 68, 68, 0.08);
    border: 1px solid rgba(239, 68, 68, 0.3);
    color: #fca5a5;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    transition: background 0.2s ease, border-color 0.2s ease;
  }

  @media (min-width: 680px) {
    .btn-danger-outline {
      padding: 8px 14px;
      border-radius: 10px;
      font-size: 13px;
    }
  }

  .btn-danger-outline:hover {
    background: rgba(239, 68, 68, 0.18);
    border-color: rgba(239, 68, 68, 0.5);
  }

  /* ----------------------------------------------------
     CHAPTERS TOOLBAR & LIST
  ---------------------------------------------------- */
  .chapters-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-top: 12px;
    padding: 4px 0;
  }

  .chapters-toolbar-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }

  .chapter-row-card.is-selected {
    border-color: rgba(181, 154, 245, 0.55);
    background: rgba(181, 154, 245, 0.08);
  }

  .chapter-checkbox-wrap {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    flex-shrink: 0;
  }

  .chapter-checkbox-input {
    width: 17px;
    height: 17px;
    accent-color: #b59af5;
    cursor: pointer;
  }

  .chapters-count-info {
    display: flex;
    align-items: baseline;
    gap: 8px;
  }

  .chapters-list-heading {
    font-size: 17px;
    font-weight: 750;
    color: #f2f0f7;
  }

  .chapters-list-badge {
    font-size: 14px;
    color: #b59af5;
    font-weight: 700;
  }

  .btn-sort-toggle {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    background: rgba(13, 16, 26, 0.85);
    border: 1px solid rgba(255, 255, 255, 0.1);
    color: #c5c2d3;
    font-size: 12px;
    font-weight: 600;
    padding: 6px 12px;
    border-radius: 8px;
    cursor: pointer;
    transition: border-color 0.2s ease, color 0.2s ease;
  }

  .btn-sort-toggle:hover {
    border-color: rgba(181, 154, 245, 0.4);
    color: #f2f0f7;
  }

  .chapters-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .chapter-row-card {
    display: flex;
    flex-direction: column;
    gap: 12px;
    background: rgba(11, 13, 23, 0.85);
    border: 1px solid rgba(255, 255, 255, 0.07);
    border-radius: 14px;
    padding: 14px 16px;
    transition: border-color 0.2s ease, background 0.2s ease;
  }

  @media (min-width: 720px) {
    .chapter-row-card {
      flex-direction: row;
      align-items: center;
      justify-content: space-between;
      padding: 12px 18px;
    }
  }

  .chapter-row-card:hover {
    border-color: rgba(181, 154, 245, 0.3);
    background: rgba(14, 18, 32, 0.9);
  }

  .chapter-main-info {
    display: flex;
    align-items: center;
    gap: 14px;
  }

  .chapter-status-indicator {
    width: 32px;
    height: 32px;
    border-radius: 8px;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }

  .chapter-status-indicator.complete {
    background: rgba(16, 185, 129, 0.12);
    border: 1px solid rgba(16, 185, 129, 0.3);
  }

  .chapter-status-indicator.incomplete {
    background: rgba(245, 158, 11, 0.12);
    border: 1px solid rgba(245, 158, 11, 0.3);
  }

  :global(.status-check) {
    color: #10b981;
  }

  :global(.status-warn) {
    color: #f59e0b;
  }

  .chapter-text-block {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }

  .chapter-title-line {
    display: flex;
    align-items: baseline;
    gap: 6px;
  }

  .chapter-number-label {
    font-size: 15px;
    font-weight: 750;
    color: #f2f0f7;
  }

  .chapter-sub-title {
    font-size: 13px;
    color: #9d99ab;
  }

  .chapter-meta-line {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    color: #7d7a8d;
  }

  .meta-dot {
    color: #4b4859;
  }

  .chapter-actions-group {
    display: flex;
    align-items: center;
    gap: 8px;
    align-self: flex-end;
  }

  @media (min-width: 720px) {
    .chapter-actions-group {
      align-self: center;
    }
  }

  .btn-read-offline-mode {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 8px 14px;
    border-radius: 10px;
    background: linear-gradient(135deg, #7c3aed, #6d28d9);
    border: 1px solid rgba(181, 154, 245, 0.4);
    color: #ffffff;
    font-size: 13px;
    font-weight: 700;
    cursor: pointer;
    box-shadow: 0 2px 10px rgba(124, 58, 237, 0.3);
    transition: transform 0.2s ease, box-shadow 0.2s ease;
  }

  .btn-read-offline-mode:hover {
    transform: translateY(-1px);
    box-shadow: 0 4px 16px rgba(124, 58, 237, 0.5);
  }

  .btn-cancel-download,
  .btn-retry-download {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 8px 12px;
    border-radius: 10px;
    font-size: 13px;
    font-weight: 700;
    cursor: pointer;
    transition: background 0.15s ease, border-color 0.15s ease;
  }

  .btn-cancel-download {
    background: rgba(239, 68, 68, 0.14);
    border: 1px solid rgba(239, 68, 68, 0.4);
    color: #fca5a5;
  }

  .btn-cancel-download:hover {
    background: rgba(239, 68, 68, 0.25);
    color: #ffffff;
  }

  .btn-retry-download {
    background: rgba(245, 158, 11, 0.14);
    border: 1px solid rgba(245, 158, 11, 0.42);
    color: #fde68a;
  }

  .btn-retry-download:hover {
    background: rgba(245, 158, 11, 0.26);
    color: #ffffff;
  }

  .btn-read-online {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 8px 12px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.1);
    color: #c5c2d3;
    font-size: 12px;
    font-weight: 600;
    transition: background 0.2s ease, color 0.2s ease;
  }

  .btn-read-online:hover {
    background: rgba(255, 255, 255, 0.12);
    color: #f2f0f7;
  }

  .btn-icon-trash-chapter {
    width: 36px;
    height: 36px;
    border-radius: 8px;
    background: transparent;
    border: 1px solid transparent;
    color: #7d7a8d;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    transition: all 0.2s ease;
  }

  .btn-icon-trash-chapter:hover {
    color: #ef4444;
    background: rgba(239, 68, 68, 0.12);
    border-color: rgba(239, 68, 68, 0.3);
  }

  /* ----------------------------------------------------
     CONFIRMATION MODAL
  ---------------------------------------------------- */
  .modal-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(5, 7, 12, 0.85);
    backdrop-filter: blur(8px);
    z-index: 1000;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
  }

  .modal-card {
    background: #0d0f1a;
    border: 1px solid rgba(239, 68, 68, 0.4);
    border-radius: 20px;
    padding: 28px;
    max-width: 440px;
    width: 100%;
    box-shadow: 0 16px 48px rgba(0, 0, 0, 0.8), 0 0 32px rgba(239, 68, 68, 0.15);
    text-align: center;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 12px;
  }

  .modal-icon-badge.danger {
    width: 56px;
    height: 56px;
    border-radius: 16px;
    background: rgba(239, 68, 68, 0.15);
    border: 1px solid rgba(239, 68, 68, 0.4);
    color: #ef4444;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .modal-title {
    font-size: 19px;
    font-weight: 800;
    color: #f2f0f7;
    margin: 4px 0 0;
  }

  .modal-message {
    font-size: 14px;
    color: #c5c2d3;
    line-height: 1.5;
    margin: 0;
  }

  .modal-submessage {
    font-size: 12px;
    color: #9d99ab;
    line-height: 1.4;
    margin: 0;
  }

  .modal-actions {
    display: flex;
    align-items: center;
    gap: 12px;
    width: 100%;
    margin-top: 12px;
  }

  .btn-modal-cancel {
    flex: 1;
    padding: 10px 16px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.08);
    border: 1px solid rgba(255, 255, 255, 0.15);
    color: #eceaf1;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    transition: background 0.2s ease;
  }

  .btn-modal-cancel:hover {
    background: rgba(255, 255, 255, 0.14);
  }

  .btn-modal-confirm-danger {
    flex: 1;
    padding: 10px 16px;
    border-radius: 10px;
    background: #dc2626;
    border: 1px solid rgba(239, 68, 68, 0.6);
    color: #ffffff;
    font-size: 13px;
    font-weight: 700;
    cursor: pointer;
    box-shadow: 0 4px 14px rgba(220, 38, 38, 0.4);
    transition: background 0.2s ease, transform 0.2s ease;
  }

  .btn-modal-confirm-danger:hover {
    background: #b91c1c;
    transform: translateY(-1px);
  }

  /* ----------------------------------------------------
     OFFLINE READER VIEWER (FULL PARITY WITH ONLINE READER)
  ---------------------------------------------------- */
  .offline-reader-modal {
    min-height: 100vh;
    width: 100%;
    max-width: 100%;
    position: relative;
    display: flex;
    flex-direction: column;
    overflow-x: hidden;
    user-select: none;
    -webkit-user-select: none;
    transition: background-color 0.3s ease;
    box-sizing: border-box;
  }

  .offline-reader-modal.theme-dark {
    background-color: #06070c;
    color: #e2e8f0;
  }

  .offline-reader-modal.theme-oled {
    background-color: #000000;
    color: #e2e8f0;
  }

  .offline-reader-modal.theme-sepia {
    background-color: #1c1917;
    color: #fef3c7;
  }

  .offline-reader-nav {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    height: 58px;
    box-sizing: border-box;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 14px;
    padding-top: calc(8px + env(safe-area-inset-top, 0px));
    background: rgba(7, 8, 14, 0.96);
    border-bottom: 1px solid rgba(255, 255, 255, 0.09);
    box-shadow: 0 4px 20px rgba(0, 0, 0, 0.55);
    backdrop-filter: blur(10px);
    z-index: 80;
    transition: transform 0.24s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.22s ease;
  }

  .offline-reader-nav.ui-hidden {
    transform: translateY(-100%);
    opacity: 0;
    pointer-events: none;
  }

  .nav-left {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
    flex: 1 1 auto;
  }

  .btn-reader-back {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 10px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.08);
    border: 1px solid rgba(255, 255, 255, 0.12);
    color: #eceaf1;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    flex-shrink: 0;
    transition: background 0.2s ease;
  }

  .btn-reader-back:hover {
    background: rgba(255, 255, 255, 0.15);
  }

  .btn-back-label {
    display: none;
  }

  @media (min-width: 640px) {
    .btn-back-label {
      display: inline;
    }
  }

  .reader-titles {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    flex: 1 1 auto;
  }

  .reader-work-title {
    font-size: 13px;
    font-weight: 750;
    color: #f2f0f7;
    min-width: 0;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .reader-chapter-pill {
    font-size: 11px;
    font-weight: 700;
    background: rgba(181, 154, 245, 0.18);
    border: 1px solid rgba(181, 154, 245, 0.35);
    color: #dfc28d;
    padding: 2px 7px;
    border-radius: 6px;
    white-space: nowrap;
    flex-shrink: 0;
  }

  .nav-right {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }

  .reader-mode-toggle {
    display: none;
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 8px;
    padding: 2px;
  }

  @media (min-width: 768px) {
    .reader-mode-toggle {
      display: flex;
    }
    .offline-reader-nav {
      padding: 10px 18px;
    }
    .nav-right {
      gap: 10px;
    }
  }

  .btn-mode {
    background: transparent;
    border: none;
    color: #9d99ab;
    font-size: 11px;
    font-weight: 600;
    padding: 4px 10px;
    border-radius: 6px;
    cursor: pointer;
  }

  .btn-mode.active {
    background: #7c3aed;
    color: #ffffff;
  }

  .page-counter-pill {
    font-size: 11px;
    font-weight: 700;
    color: #dfc28d;
    background: rgba(201, 170, 115, 0.12);
    border: 1px solid rgba(201, 170, 115, 0.3);
    padding: 3px 7px;
    border-radius: 6px;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }

  .btn-reader-icon {
    width: 32px;
    height: 32px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.1);
    color: #eceaf1;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    flex-shrink: 0;
  }

  .btn-reader-icon:hover,
  .btn-reader-icon.active {
    background: rgba(124, 58, 237, 0.25);
    border-color: rgba(168, 85, 247, 0.45);
  }

  .btn-close-x:hover {
    background: rgba(239, 68, 68, 0.2);
    border-color: rgba(239, 68, 68, 0.4);
    color: #ef4444;
  }

  /* ----------------------------------------------------
     READER CONTENT BODY
  ---------------------------------------------------- */
  .offline-reader-body {
    width: 100%;
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    padding-top: 58px;
    padding-bottom: 68px;
    box-sizing: border-box;
  }

  .offline-reader-body.paginated-mode {
    min-height: 100vh;
    justify-content: center;
  }

  .webtoon-stream {
    width: 100%;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    align-items: center;
    transition: max-width 0.2s ease;
  }

  .webtoon-stream.has-gap {
    gap: 12px;
  }

  .offline-page-item {
    width: 100%;
    position: relative;
    background: #121217;
  }

  .offline-page-img {
    width: 100%;
    height: auto;
    display: block;
    user-select: none;
  }

  .offline-page-missing {
    width: 100%;
    min-height: 280px;
    background: rgba(245, 158, 11, 0.08);
    border: 1px dashed rgba(245, 158, 11, 0.4);
    border-radius: 12px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 8px;
    color: #fde68a;
    font-size: 13px;
    font-weight: 600;
  }

  /* Paginated View (Zero-flash 3-slot window + Swipe) */
  .paginated-view {
    position: relative;
    width: 100%;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 12px;
    padding: 8px 0 16px;
    touch-action: pan-y pinch-zoom;
  }

  .offline-paginated-slots {
    position: relative;
    width: 100%;
    display: flex;
    justify-content: center;
  }

  .offline-paginated-wrap {
    width: 100%;
    display: flex;
    justify-content: center;
    position: relative;
    z-index: 1;
  }

  .offline-paginated-wrap.is-adjacent {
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

  .offline-single-img {
    max-width: 100%;
    max-height: 82vh;
    width: auto;
    height: auto;
    object-fit: contain;
    box-shadow: 0 8px 32px rgba(0, 0, 0, 0.8);
    border-radius: 4px;
    user-select: none;
    display: block;
  }

  .paginated-footer-controls {
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 12px;
    box-sizing: border-box;
  }

  .paginated-foot-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    min-height: 36px;
    padding: 6px 12px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.12);
    color: #e2e8f0;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    transition: background-color 0.18s ease, border-color 0.18s ease;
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

  /* ----------------------------------------------------
     OFFLINE READER FOOTER (DIV, AUTO-HIDE)
  ---------------------------------------------------- */
  .offline-reader-footer {
    position: fixed;
    bottom: 0;
    left: 0;
    right: 0;
    box-sizing: border-box;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 10px 14px;
    padding-bottom: calc(10px + env(safe-area-inset-bottom, 0px));
    background: rgba(7, 8, 14, 0.96);
    border-top: 1px solid rgba(255, 255, 255, 0.09);
    backdrop-filter: blur(10px);
    z-index: 80;
    transition: transform 0.24s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.22s ease;
  }

  .offline-reader-footer.ui-hidden {
    transform: translateY(100%);
    opacity: 0;
    pointer-events: none;
  }

  .btn-footer-step {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 7px 12px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.08);
    border: 1px solid rgba(255, 255, 255, 0.12);
    color: #eceaf1;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
    flex-shrink: 0;
    transition: background 0.2s ease;
  }

  .footer-step-full {
    display: none;
  }

  .footer-step-short {
    display: inline;
  }

  .footer-center-tag {
    display: none;
    font-size: 11px;
    color: #9d99ab;
    white-space: nowrap;
  }

  @media (min-width: 640px) {
    .offline-reader-footer {
      padding: 10px 18px;
    }
    .footer-step-full {
      display: inline;
    }
    .footer-step-short {
      display: none;
    }
    .footer-center-tag {
      display: inline;
    }
  }

  .btn-footer-step:disabled {
    opacity: 0.35;
    cursor: not-allowed;
  }

  .btn-footer-step:not(:disabled):hover {
    background: rgba(181, 154, 245, 0.2);
    border-color: rgba(181, 154, 245, 0.4);
    color: #f2f0f7;
  }

  .footer-center-tag {
    font-size: 11px;
    color: #9d99ab;
  }

  /* ----------------------------------------------------
     TOAST FLOATING
  ---------------------------------------------------- */
  .toast-floating {
    position: fixed;
    bottom: 24px;
    right: 24px;
    z-index: 9999;
    padding: 12px 20px;
    border-radius: 12px;
    font-size: 13px;
    font-weight: 600;
    box-shadow: 0 8px 32px rgba(0, 0, 0, 0.7);
    animation: toastSlideUp 0.3s cubic-bezier(0.16, 1, 0.3, 1);
  }

  .toast-floating.success {
    background: #064e3b;
    border: 1px solid #10b981;
    color: #ecfdf5;
  }

  .toast-floating.info {
    background: #1e1b4b;
    border: 1px solid #818cf8;
    color: #e0e7ff;
  }

  .toast-floating.error {
    background: #7f1d1d;
    border: 1px solid #ef4444;
    color: #fef2f2;
  }

  @keyframes toastSlideUp {
    from {
      transform: translateY(20px);
      opacity: 0;
    }
    to {
      transform: translateY(0);
      opacity: 1;
    }
  }

  /* ----------------------------------------------------
     LOADING STATE
  ---------------------------------------------------- */
  .loading-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 16px;
    padding: 80px 20px;
    color: #9d99ab;
    font-size: 14px;
  }

  .spinner {
    width: 36px;
    height: 36px;
    border: 3px solid rgba(181, 154, 245, 0.2);
    border-top-color: #b59af5;
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
  }

  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
</style>
