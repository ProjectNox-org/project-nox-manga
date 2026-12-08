<script lang="ts" module>
  const compactViewsFormatter = new Intl.NumberFormat('pt-BR', {
    notation: 'compact',
    compactDisplay: 'short'
  });
  const NEW_CHAPTER_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
  const VIRTUALIZE_THRESHOLD = 40;
  const VIRTUAL_OVERSCAN = 10;
  const VIRTUAL_ROW_GAP = 6;
  const DESKTOP_ROW_HEIGHT = 74;
  const MOBILE_ROW_HEIGHT = 76;
</script>

<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { SvelteMap, SvelteSet } from 'svelte/reactivity';
  import {
    BookOpen,
    Heart,
    Bookmark,
    ArrowDown,
    ArrowUp,
    Sparkles,
    CheckCircle2,
    ChevronDown,
    ChevronUp,
    Flag,
    Eye,
    EyeOff,
    Users,
    Download,
    Loader2,
    Search,
    Calendar,
    Share2,
    Tag,
    Languages,
    SlidersHorizontal,
    X,
    CheckCheck,
    ListChecks,
    Trash2,
    Square,
    CheckSquare,
    Edit3,
    Ticket
  } from '@lucide/svelte';
  import { goto, invalidateAll } from '$app/navigation';
  import { action } from '$lib/actions';
  import { kindLabels, statusLabels, date } from '$lib/types';
  import { resolveCoverUrl, resolveCoverSrcSet, resolveOriginalCoverUrl, coverVariantUrl } from '$lib/covers';
  import { decodeHtmlEntities } from '$lib/html-entities';
  import { isAdultWork } from '$lib/adult-classification';
  import {
    chapterDisplayNumber,
    chapterIdentityLabel,
    chapterReaderHref,
    compareChapterIdentity
  } from '$lib/chapter-identity';
  import { scheduleChapterPrewarm } from '$lib/client/chapter-prewarm';
  import Comments from '$lib/components/Comments.svelte';
  import ReportModal from '$lib/components/ReportModal.svelte';
  import WorkRating from '$lib/components/WorkRating.svelte';
  import {
    getOfflineChapters,
    saveChapterOffline,
    removeOfflineChapter,
    removeOfflineChapters,
    isOfflineSupported,
    registerDownloadController,
    unregisterDownloadController,
    cancelChapterDownload,
    syncOfflineEvents,
    subscribeOfflineChanges
  } from '$lib/offline-storage';

  let { data } = $props();

  let decodedTitle = $derived(decodeHtmlEntities(data.work.title));
  let decodedSynopsis = $derived(decodeHtmlEntities(data.work.synopsis || data.work.description || ''));
  let obraCover = $derived(resolveCoverUrl(data.work.cover_id, data.work.slug, data.work.id, { size: 'detail' }));
  let obraCoverSrcSet = $derived(resolveCoverSrcSet(data.work.cover_id, [325, 650]));
  let backdropCover = $derived(coverVariantUrl(data.work.cover_id, 325) || obraCover);

  function fallbackWorkCover(node: HTMLImageElement) {
    const onError = () => {
      node.removeAttribute('srcset');
      node.removeAttribute('sizes');
      if (node.src.includes('size=thumb') || node.src.includes('size=hero') || /[?&]w=\d+/.test(node.src)) {
        node.src = resolveOriginalCoverUrl(node.src);
      } else if (!node.src.includes('/brand/nox-symbol.webp')) {
        node.src = '/brand/nox-symbol.webp?v=3';
      }
    };
    node.addEventListener('error', onError);
    return { destroy: () => node.removeEventListener('error', onError) };
  }

  let notice = $state(''),
    busy = $state(false),
    ascending = $state(false),
    search = $state(''),
    synopsisExpanded = $state(false),
    aliasesExpanded = $state(false),
    tagsExpanded = $state(false),
    showReportModal = $state(false);

  // Bindable rating state initialized from SSR
  let currentRating = $state(data.rating || {
    average: null,
    count: 0,
    userRating: null,
    distribution: { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }
  });

  let downloadedChapterIds = new SvelteSet<string>();
  let downloadingChapterIds = $state<Record<string, number>>({});
  let batchDownloading = $state(false);
  let batchProgress = $state({ current: 0, total: 0 });
  let batchAbortController: AbortController | null = null;

  function chapterPresentationLabel(chapter: any): string {
    const qualifiers = [chapter.edition, chapter.language]
      .map((value) => String(value ?? '').trim())
      .filter((value) => !['', 'default', 'und', 'pt-br'].includes(value.toLocaleLowerCase('pt-BR')));
    const number = chapterDisplayNumber(chapter);
    return qualifiers.length ? `${number} · ${qualifiers.join(' · ')}` : number;
  }

  function maybeRevalidateViews() {
    try {
      const marker = sessionStorage.getItem('nox:view-counted');
      if (!marker) return;
      const parsed = JSON.parse(marker) as { workId?: string; ts?: number };
      const fresh = typeof parsed.ts === 'number' && Date.now() - parsed.ts < 30 * 60 * 1000;
      if (fresh && parsed.workId && parsed.workId === data.work.id) {
        sessionStorage.removeItem('nox:view-counted');
        void invalidateAll();
      }
    } catch {
      /* revalidacao best-effort */
    }
  }

  onMount(() => {
    // Volta do leitor: o SvelteKit restaura a posicao da entrada de historico e pode
    // cair no fim da pagina. Se esta obra veio do leitor, fixa o topo ate o usuario interagir.
    if (typeof window !== 'undefined' && !window.location.hash) {
      let fromReader: boolean;
      try {
        const markerWork = sessionStorage.getItem('nox:from-reader');
        if (markerWork) sessionStorage.removeItem('nox:from-reader');
        fromReader = markerWork === data.work.id;
      } catch {
        fromReader = false;
      }
      if (fromReader) {
        const startedAt = performance.now();
        let stopped = false;
        const stop = () => { stopped = true; };
        for (const ev of ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const) {
          window.addEventListener(ev, stop, { passive: true, once: true });
        }
        const holdTop = () => {
          if (stopped) return;
          window.scrollTo(0, 0);
          if (performance.now() - startedAt < 1600) requestAnimationFrame(holdTop);
        };
        window.scrollTo(0, 0);
        requestAnimationFrame(holdTop);
      }
    }
    maybeRevalidateViews();
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) maybeRevalidateViews();
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') maybeRevalidateViews();
    };
    window.addEventListener('pageshow', onPageShow);
    document.addEventListener('visibilitychange', onVisible);

    if (isOfflineSupported()) {
      void (async () => {
        try {
          const offlineList = await getOfflineChapters();
          const currentWorkOffline = offlineList.filter((oc) => oc.workId === data.work.id);
          downloadedChapterIds.clear();
          for (const chapter of currentWorkOffline) downloadedChapterIds.add(chapter.chapterId);
        } catch (err) {
          console.error('Falha ao carregar capítulos offline:', err);
        }
      })();
      if (typeof navigator !== 'undefined' && navigator.onLine) {
        void syncOfflineEvents();
      }
    }

    const onOnline = () => {
      void syncOfflineEvents();
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('scroll', scheduleVirtualUpdate, { passive: true });
    window.addEventListener('resize', handleWindowResize, { passive: true });
    window.addEventListener('hashchange', scrollToChapterFromHash);
    scheduleVirtualUpdate();
    scrollToChapterFromHash();
    const unsubscribeOffline = subscribeOfflineChanges(async () => {
      if (!isOfflineSupported()) return;
      try {
        const offlineList = await getOfflineChapters();
        const currentWorkOffline = offlineList.filter((oc) => oc.workId === data.work.id);
        downloadedChapterIds.clear();
        for (const chapter of currentWorkOffline) downloadedChapterIds.add(chapter.chapterId);
      } catch {
        // Offline IDB unavailable in this browser context
      }
    });

    return () => {
      window.removeEventListener('pageshow', onPageShow);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('scroll', scheduleVirtualUpdate);
      window.removeEventListener('resize', handleWindowResize);
      window.removeEventListener('hashchange', scrollToChapterFromHash);
      if (virtualRafId !== null) {
        window.cancelAnimationFrame(virtualRafId);
        virtualRafId = null;
      }
      if (longPressTimer) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
      if (suppressClickResetTimer) {
        clearTimeout(suppressClickResetTimer);
        suppressClickResetTimer = null;
      }
      unsubscribeOffline();
    };
  });

  async function handleToggleDownload(chapter: any, e: MouseEvent) {
    e.preventDefault();
    e.stopPropagation();

    // If already downloading, clicking cancels the download immediately
    if (downloadingChapterIds[chapter.id] !== undefined) {
      cancelChapterDownload(chapter.id);
      notice = `Download do capítulo ${chapterPresentationLabel(chapter)} cancelado.`;
      return;
    }

    if (downloadedChapterIds.has(chapter.id)) {
      if (confirm(`Remover capítulo ${chapterIdentityLabel(chapter)} do armazenamento offline?`)) {
        await removeOfflineChapter(chapter.id);
        downloadedChapterIds.delete(chapter.id);
        notice = `Capítulo ${chapterIdentityLabel(chapter)} removido do armazenamento offline.`;
      }
      return;
    }

    const controller = new AbortController();
    registerDownloadController(chapter.id, controller);

    try {
      downloadingChapterIds = { ...downloadingChapterIds, [chapter.id]: 0 };
      const res = await fetch(`/api/chapters/${chapter.id}/pages`, { signal: controller.signal });
      if (!res.ok) throw new Error('Não foi possível obter páginas do capítulo');
      const payload = await res.json();
      if (!payload.pages || !payload.pages.length) throw new Error('Capítulo não contém páginas');

      await saveChapterOffline(
        { id: chapter.id, work_id: data.work.id, number: chapterIdentityLabel(chapter), title: chapter.title },
        { title: data.work.title, slug: data.work.slug, cover_id: data.work.cover_id },
        payload.pages,
        (loaded, total) => {
          const pct = Math.round((loaded / total) * 100);
          downloadingChapterIds = { ...downloadingChapterIds, [chapter.id]: pct };
        },
        controller.signal
      );

      downloadedChapterIds.add(chapter.id);
      notice = `Capítulo ${chapterPresentationLabel(chapter)} salvo com sucesso para leitura offline!`;
      if (data.profile && typeof window !== 'undefined') {
        void fetch('/api/achievements/event', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'OFFLINE_DOWNLOAD', chapterId: chapter.id })
        })
          .then((r) => {
            if (r.ok) window.dispatchEvent(new CustomEvent('nox:achievement-check'));
          })
          .catch(() => {});
      }
    } catch (err: any) {
      if (err?.name === 'AbortError' || controller.signal.aborted) {
        notice = `Download do capítulo ${chapterPresentationLabel(chapter)} cancelado.`;
        await removeOfflineChapter(chapter.id).catch(() => {});
        downloadedChapterIds.delete(chapter.id);
      } else {
        notice = `Erro ao baixar capítulo ${chapterPresentationLabel(chapter)}: ${err.message}`;
      }
    } finally {
      unregisterDownloadController(chapter.id);
      const copy = { ...downloadingChapterIds };
      delete copy[chapter.id];
      downloadingChapterIds = copy;
    }
  }

  function handleCancelBatchDownload(e?: MouseEvent) {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }
    if (batchAbortController) {
      batchAbortController.abort();
      for (const chId of Object.keys(downloadingChapterIds)) {
        cancelChapterDownload(chId);
        removeOfflineChapter(chId).catch(() => {});
      }
      notice = 'Download em lote cancelado.';
      batchDownloading = false;
    }
  }

  async function runBatchDownloadQueue(targets: any[]) {
    if (batchDownloading) {
      handleCancelBatchDownload();
      return;
    }
    if (!targets.length) return;
    const toDownload = targets.filter((c) => !downloadedChapterIds.has(c.id));
    if (!toDownload.length) {
      notice = 'Os capítulos selecionados já estão disponíveis offline!';
      return;
    }

    batchDownloading = true;
    batchAbortController = new AbortController();
    batchProgress = { current: 0, total: toDownload.length };
    const batchCompletedIds: string[] = [];

    try {
      for (let i = 0; i < toDownload.length; i++) {
        if (batchAbortController.signal.aborted) break;

        const chapter = toDownload[i];
        batchProgress = { current: i + 1, total: toDownload.length };
        downloadingChapterIds = { ...downloadingChapterIds, [chapter.id]: 0 };

        const chapterController = new AbortController();
        registerDownloadController(chapter.id, chapterController);

        const onBatchAbort = () => chapterController.abort();
        batchAbortController.signal.addEventListener('abort', onBatchAbort, { once: true });

        try {
          const res = await fetch(`/api/chapters/${chapter.id}/pages`, { signal: chapterController.signal });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const payload = await res.json();
          if (payload.pages && payload.pages.length) {
            await saveChapterOffline(
              { id: chapter.id, work_id: data.work.id, number: chapterIdentityLabel(chapter), title: chapter.title },
              { title: data.work.title, slug: data.work.slug, cover_id: data.work.cover_id },
              payload.pages,
              (loaded, total) => {
                const pct = Math.max(0, Math.min(100, Math.round((loaded / total) * 100)));
                const prev = downloadingChapterIds[chapter.id] ?? 0;
                downloadingChapterIds = { ...downloadingChapterIds, [chapter.id]: Math.max(prev, pct) };
              },
              chapterController.signal
            );
            downloadedChapterIds.add(chapter.id);
            batchCompletedIds.push(chapter.id);
          }
        } catch (e: any) {
          if (e?.name === 'AbortError' || chapterController.signal.aborted || batchAbortController.signal.aborted) {
            await removeOfflineChapter(chapter.id).catch(() => {});
            downloadedChapterIds.delete(chapter.id);
            break;
          } else {
            console.error(`Erro ao baixar capítulo ${chapterIdentityLabel(chapter)}:`, e);
          }
        } finally {
          batchAbortController.signal.removeEventListener('abort', onBatchAbort);
          unregisterDownloadController(chapter.id);
          const copy = { ...downloadingChapterIds };
          delete copy[chapter.id];
          downloadingChapterIds = copy;
        }
      }

      if (!batchAbortController.signal.aborted) {
        notice = 'Download dos capítulos concluído!';
        if (data.profile && batchCompletedIds.length > 0 && typeof window !== 'undefined') {
          void fetch('/api/achievements/event', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              type: 'OFFLINE_BATCH',
              workId: data.work.id,
              chapterIds: batchCompletedIds.slice(0, 200)
            })
          })
            .then((r) => {
              if (r.ok) window.dispatchEvent(new CustomEvent('nox:achievement-check'));
            })
            .catch(() => {});
        }
      }
    } catch (err: any) {
      if (err?.name === 'AbortError' || batchAbortController?.signal.aborted) {
        notice = 'Download em lote cancelado.';
      } else {
        notice = `Erro no download em lote: ${err.message}`;
      }
    } finally {
      batchDownloading = false;
      batchAbortController = null;
    }
  }

  async function handleBatchDownload() {
    if (batchDownloading) {
      handleCancelBatchDownload();
      return;
    }
    if (!data.chapters.length) return;
    await runBatchDownloadQueue(data.chapters);
  }

  function formatViews(n: number = 0) {
    return compactViewsFormatter.format(n);
  }

  let isAdult = $derived(data.work.content_rating === 'ADULT_18');
  let alternativeTitles = $derived.by(() => {
    const primary = decodeHtmlEntities(data.work.title || '')
      .normalize('NFKC')
      .replace(/\s+/g, ' ')
      .trim()
      .toLocaleLowerCase('pt-BR');
    const seen = new SvelteSet<string>();

    return (data.work.aliases || []).filter((alias: string) => {
      const key = decodeHtmlEntities(alias || '')
        .normalize('NFKC')
        .replace(/\s+/g, ' ')
        .trim()
        .toLocaleLowerCase('pt-BR');
      if (!key || key === primary || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  });

  let visibleAliases = $derived(aliasesExpanded ? alternativeTitles : alternativeTitles.slice(0, 3));
  let visibleTags = $derived(tagsExpanded ? data.tags.filter(Boolean) : data.tags.filter(Boolean).slice(0, 9));

  let legitimateAuthor = $derived.by(() => {
    const author = (data.work.author || '').trim();
    if (!author) return null;
    // Check if author looks like a scan team (ends with scan/scans/scanlator or contains scan)
    if (/\b(scan|scans|scanlator|scanlation)\b/i.test(author) || /(scan|scans|scanlator)$/i.test(author)) {
      return null;
    }
    return author;
  });

  let legitimateArtist = $derived.by(() => {
    const artist = (data.work.artist || '').trim();
    if (!artist) return null;
    if (/\b(scan|scans|scanlator|scanlation)\b/i.test(artist) || /(scan|scans|scanlator)$/i.test(artist)) {
      return null;
    }
    return artist;
  });

  type ChapterViewModel = {
    chapter: any;
    id: string;
    presentationLabel: string;
    identityLabelLower: string;
    trimmedTitle: string;
    titleLower: string;
    showSubTitle: boolean;
    href: string | null;
    rawViews: number;
    formattedViews: string;
    publishedAt: string | null;
    formattedDate: string | null;
    isNew: boolean;
  };

  let allChapterViewModels = $derived.by((): ChapterViewModel[] => {
    const source = data.chapters || [];
    const workSlug = data.work?.slug;
    const nowMs = Date.now();
    return source.map((chapter: any) => {
      const presentationLabel = chapterPresentationLabel(chapter);
      const trimmedTitle = String(chapter.title ?? '').trim();
      const showSubTitle = Boolean(
        trimmedTitle &&
          trimmedTitle.toLocaleLowerCase('pt-BR') !== `capítulo ${presentationLabel}`.toLocaleLowerCase('pt-BR')
      );
      const rawViews = chapter.views_total ?? 0;
      const publishedAt = chapter.published_at || null;
      const publishedMs = publishedAt ? new Date(publishedAt).getTime() : NaN;
      const isNew = Number.isFinite(publishedMs) && nowMs - publishedMs < NEW_CHAPTER_WINDOW_MS;

      return {
        chapter,
        id: chapter.id,
        presentationLabel,
        identityLabelLower: chapterIdentityLabel(chapter).toLowerCase(),
        trimmedTitle,
        titleLower: trimmedTitle.toLowerCase(),
        showSubTitle,
        href: chapterReaderHref(chapter, '', workSlug) || null,
        rawViews,
        formattedViews: compactViewsFormatter.format(rawViews),
        publishedAt,
        formattedDate: publishedAt ? date(publishedAt) : null,
        isNew
      };
    });
  });

  let chapterViewModels = $derived.by((): ChapterViewModel[] => {
    const ordered = ascending ? [...allChapterViewModels].reverse() : allChapterViewModels;
    const term = search.trim().toLowerCase();
    if (!term) return ordered;
    return ordered.filter(
      (vm) => vm.identityLabelLower.includes(term) || vm.titleLower.includes(term)
    );
  });

  let chaptersListEl = $state<HTMLDivElement | null>(null);
  let viewportWidth = $state(typeof window !== 'undefined' ? window.innerWidth : 1280);
  let measuredRowHeight = $state<number | null>(null);

  let isVirtualized = $derived(chapterViewModels.length > VIRTUALIZE_THRESHOLD);
  let defaultRowHeight = $derived(viewportWidth <= 768 ? MOBILE_ROW_HEIGHT : DESKTOP_ROW_HEIGHT);
  let rowHeight = $derived(measuredRowHeight ?? defaultRowHeight);
  let rowPitch = $derived(rowHeight + VIRTUAL_ROW_GAP);

  let visibleStartIndex = $state(0);
  let visibleEndIndex = $state(VIRTUALIZE_THRESHOLD);
  let virtualRafId: number | null = null;

  function computeVirtualRange() {
    const total = chapterViewModels.length;
    if (!isVirtualized || total === 0) {
      if (visibleStartIndex !== 0) visibleStartIndex = 0;
      if (visibleEndIndex !== total) visibleEndIndex = total;
      return;
    }
    if (!chaptersListEl || typeof window === 'undefined') {
      const initialEnd = Math.min(total, VIRTUALIZE_THRESHOLD);
      if (visibleStartIndex !== 0) visibleStartIndex = 0;
      if (visibleEndIndex !== initialEnd) visibleEndIndex = initialEnd;
      return;
    }

    const rect = chaptersListEl.getBoundingClientRect();
    const viewportH = window.innerHeight || 800;
    const pitch = rowPitch;

    const rawStart = Math.floor(Math.max(0, -rect.top) / pitch);
    const rawEnd = Math.ceil(Math.max(0, viewportH - rect.top) / pitch);

    const clampedMaxStart = Math.max(0, total - VIRTUAL_OVERSCAN);
    const nextStart = Math.max(0, Math.min(clampedMaxStart, rawStart - VIRTUAL_OVERSCAN));
    const minInitialWindow = rawStart === 0 ? Math.min(total, 24) : 0;
    const nextEnd = Math.max(
      Math.min(total, nextStart + 1),
      Math.min(total, Math.max(rawEnd + VIRTUAL_OVERSCAN, minInitialWindow))
    );

    if (nextStart !== visibleStartIndex) visibleStartIndex = nextStart;
    if (nextEnd !== visibleEndIndex) visibleEndIndex = nextEnd;
  }

  function scheduleVirtualUpdate() {
    if (typeof window === 'undefined') return;
    if (virtualRafId !== null) return;
    virtualRafId = window.requestAnimationFrame(() => {
      virtualRafId = null;
      computeVirtualRange();
    });
  }

  function handleWindowResize() {
    if (typeof window !== 'undefined') {
      viewportWidth = window.innerWidth;
    }
    scheduleVirtualUpdate();
  }

  function scrollToChapterIndex(index: number, behavior: 'smooth' | 'auto' | 'instant' = 'smooth') {
    if (index < 0 || index >= chapterViewModels.length || typeof window === 'undefined') return;
    const targetVm = chapterViewModels[index];
    if (isVirtualized && chaptersListEl) {
      const total = chapterViewModels.length;
      const preStart = Math.max(
        0,
        Math.min(Math.max(0, total - VIRTUAL_OVERSCAN), index - VIRTUAL_OVERSCAN)
      );
      const preEnd = Math.min(total, Math.max(preStart + 1, index + VIRTUAL_OVERSCAN + 1));
      visibleStartIndex = preStart;
      visibleEndIndex = preEnd;

      const listTop = window.scrollY + chaptersListEl.getBoundingClientRect().top;
      const viewportOffset = Math.max(80, Math.round((window.innerHeight - rowHeight) * 0.35));
      const targetY = Math.max(0, listTop + index * rowPitch - viewportOffset);
      window.scrollTo({ top: targetY, behavior });
      scheduleVirtualUpdate();
      return;
    }

    const rowEl = chaptersListEl?.querySelector<HTMLElement>(
      `[data-chapter-id="${CSS.escape(targetVm.id)}"]`
    );
    rowEl?.scrollIntoView({ behavior, block: 'center' });
  }

  function scrollToChapterFromHash() {
    if (typeof window === 'undefined' || !window.location.hash) return;
    const hash = window.location.hash.slice(1).trim();
    if (!hash) return;
    let idx = -1;
    if (hash.startsWith('chapter-')) {
      const id = decodeURIComponent(hash.slice('chapter-'.length));
      idx = chapterViewModels.findIndex((vm) => vm.id === id);
    } else if (hash.startsWith('cap-')) {
      const label = decodeURIComponent(hash.slice('cap-'.length)).toLowerCase();
      idx = chapterViewModels.findIndex(
        (vm) => vm.identityLabelLower === label || vm.presentationLabel.toLowerCase() === label
      );
    }
    if (idx >= 0) {
      requestAnimationFrame(() => scrollToChapterIndex(idx, 'auto'));
    }
  }

  $effect(() => {
    void chapterViewModels;
    void isVirtualized;
    void chaptersListEl;
    void rowPitch;
    untrack(() => {
      computeVirtualRange();
    });
  });

  $effect(() => {
    const el = chaptersListEl;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (typeof window !== 'undefined') {
        viewportWidth = window.innerWidth;
      }
      if (isVirtualized) {
        const firstCard = el.querySelector<HTMLElement>('.chapter-card');
        if (firstCard) {
          const h = Math.round(firstCard.getBoundingClientRect().height);
          if (h > 0 && h !== measuredRowHeight) {
            measuredRowHeight = h;
          }
        }
      } else if (measuredRowHeight !== null) {
        measuredRowHeight = null;
      }
      scheduleVirtualUpdate();
    });
    ro.observe(el);
    return () => ro.disconnect();
  });

  let effectiveStartIndex = $derived(
    isVirtualized ? Math.min(visibleStartIndex, Math.max(0, chapterViewModels.length - 1)) : 0
  );
  let effectiveEndIndex = $derived(
    isVirtualized
      ? Math.max(effectiveStartIndex, Math.min(visibleEndIndex, chapterViewModels.length))
      : chapterViewModels.length
  );
  let renderedChapterViewModels = $derived(
    isVirtualized
      ? chapterViewModels.slice(effectiveStartIndex, effectiveEndIndex)
      : chapterViewModels
  );
  let virtualPaddingTop = $derived(isVirtualized ? effectiveStartIndex * rowPitch : 0);
  let virtualPaddingBottom = $derived(
    isVirtualized ? (chapterViewModels.length - effectiveEndIndex) * rowPitch : 0
  );

  // Reactive local progress synced with SSR data so manual read/unread updates immediately without F5
  // eslint-disable-next-line svelte/prefer-writable-derived
  let progressList = $state<any[]>(untrack(() => data.progress || []));
  $effect(() => {
    progressList = data.progress || [];
  });

  let readChapterIds = $derived(
    new Set(progressList.filter((p: any) => p?.completed_at).map((p: any) => p?.chapter_id))
  );

  let ascChapters = $derived(
    [...(data.chapters || [])].sort(compareChapterIdentity)
  );

  let nextUnreadTarget = $derived.by(() => {
    if (!ascChapters.length) return null;
    let lastReadIdx = -1;
    for (let i = ascChapters.length - 1; i >= 0; i--) {
      if (readChapterIds.has(ascChapters[i].id)) {
        lastReadIdx = i;
        break;
      }
    }
    if (lastReadIdx >= 0) {
      for (let i = lastReadIdx + 1; i < ascChapters.length; i++) {
        if (!readChapterIds.has(ascChapters[i].id)) return ascChapters[i];
      }
      for (let i = 0; i < lastReadIdx; i++) {
        if (!readChapterIds.has(ascChapters[i].id)) return ascChapters[i];
      }
      return ascChapters[ascChapters.length - 1];
    }

    const inProgressIds = new Set(progressList.map((p: any) => p?.chapter_id).filter(Boolean));
    for (const p of progressList) {
      if (!p?.chapter_id || !inProgressIds.has(p.chapter_id)) continue;
      const found = ascChapters.find((c) => c.id === p.chapter_id);
      if (found) return found;
    }
    return ascChapters[0];
  });

  let resumeHref = $derived(
    nextUnreadTarget ? chapterReaderHref(nextUnreadTarget, '', data.work?.slug) : null
  );

  let resumeLabel = $derived.by(() => {
    if (!nextUnreadTarget || !progressList.length) return 'Começar a ler';
    const allRead = ascChapters.length > 0 && ascChapters.every((c) => readChapterIds.has(c.id));
    if (allRead) return 'Reler último';
    if (readChapterIds.size > 0) return `Próximo não lido · Cap. ${chapterPresentationLabel(nextUnreadTarget)}`;
    return 'Continuar leitura';
  });

  // Mihon-style multi-select state
  let selectedChapterIds = new SvelteSet<string>();
  let manualSelectionActive = $state(false);
  let selectionMode = $derived(manualSelectionActive || selectedChapterIds.size > 0);
  let lastSelectedAnchorId = $state<string | null>(null);
  let selectionBusy = $state(false);

  let longPressTimer: ReturnType<typeof setTimeout> | null = null;
  let suppressClickResetTimer: ReturnType<typeof setTimeout> | null = null;
  let longPressStartPos: { x: number; y: number } | null = null;
  let suppressNextChapterClick = false;

  let selectedChaptersList = $derived(
    (data.chapters || []).filter((c: any) => selectedChapterIds.has(c.id))
  );
  let downloadableSelectedCount = $derived(
    selectedChaptersList.filter((c: any) => !downloadedChapterIds.has(c.id)).length
  );
  let downloadedSelectedCount = $derived(
    selectedChaptersList.filter((c: any) => downloadedChapterIds.has(c.id)).length
  );

  function toggleChapterSelection(chapterId: string) {
    if (selectedChapterIds.has(chapterId)) {
      selectedChapterIds.delete(chapterId);
    } else {
      selectedChapterIds.add(chapterId);
    }
    lastSelectedAnchorId = chapterId;
  }

  function selectContiguousRange(targetId: string) {
    const list = chapterViewModels;
    const anchorId = lastSelectedAnchorId || list.find((vm) => selectedChapterIds.has(vm.id))?.id;
    if (!anchorId) {
      selectedChapterIds.add(targetId);
      lastSelectedAnchorId = targetId;
      return;
    }
    const idxA = list.findIndex((vm) => vm.id === anchorId);
    const idxB = list.findIndex((vm) => vm.id === targetId);
    if (idxA === -1 || idxB === -1) {
      selectedChapterIds.add(targetId);
      lastSelectedAnchorId = targetId;
      return;
    }
    const [start, end] = idxA <= idxB ? [idxA, idxB] : [idxB, idxA];
    for (let i = start; i <= end; i++) {
      selectedChapterIds.add(list[i].id);
    }
    lastSelectedAnchorId = targetId;
  }

  function selectRangeBetweenSelected() {
    if (selectedChapterIds.size < 2) return;
    let min = -1;
    let max = -1;
    for (let i = 0; i < chapterViewModels.length; i++) {
      if (selectedChapterIds.has(chapterViewModels[i].id)) {
        if (min === -1) min = i;
        max = i;
      }
    }
    if (min === -1 || max <= min) return;
    for (let i = min; i <= max; i++) {
      selectedChapterIds.add(chapterViewModels[i].id);
    }
  }

  function selectAllChapters() {
    for (const vm of chapterViewModels) {
      selectedChapterIds.add(vm.id);
    }
  }

  function selectUnreadChapters() {
    selectedChapterIds.clear();
    manualSelectionActive = true;
    for (const vm of chapterViewModels) {
      if (!readChapterIds.has(vm.id)) {
        selectedChapterIds.add(vm.id);
      }
    }
  }

  function clearChapterSelection() {
    selectedChapterIds.clear();
    manualSelectionActive = false;
    lastSelectedAnchorId = null;
  }

  function toggleSelectionModeToolbar() {
    if (selectionMode) {
      clearChapterSelection();
    } else {
      manualSelectionActive = true;
    }
  }

  function handleListPointerDown(e: PointerEvent) {
    if (e.pointerType !== 'touch') return;
    const target = e.target as HTMLElement | null;
    if (!target || target.closest('.chapter-actions-col, .chapter-select-box')) return;
    const card = target.closest<HTMLElement>('[data-chapter-id]');
    const chapterId = card?.dataset.chapterId;
    if (!chapterId) return;

    if (longPressTimer) clearTimeout(longPressTimer);
    longPressStartPos = { x: e.clientX, y: e.clientY };
    longPressTimer = setTimeout(() => {
      longPressTimer = null;
      suppressNextChapterClick = true;
      manualSelectionActive = true;
      toggleChapterSelection(chapterId);
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        try {
          navigator.vibrate(12);
        } catch {
          // Vibration API ignored cleanly
        }
      }
    }, 450);
  }

  function handleListPointerMove(e: PointerEvent) {
    if (!longPressTimer || !longPressStartPos) return;
    const dist = Math.hypot(e.clientX - longPressStartPos.x, e.clientY - longPressStartPos.y);
    if (dist > 8) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
      longPressStartPos = null;
    }
  }

  function handleListPointerEnd() {
    if (longPressTimer) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }
    longPressStartPos = null;
    if (suppressNextChapterClick) {
      if (suppressClickResetTimer) clearTimeout(suppressClickResetTimer);
      suppressClickResetTimer = setTimeout(() => {
        suppressClickResetTimer = null;
        suppressNextChapterClick = false;
      }, 150);
    }
  }

  function handleChapterCardClick(chapter: any, e: MouseEvent) {
    if (suppressNextChapterClick) {
      e.preventDefault();
      suppressNextChapterClick = false;
      return;
    }
    if (e.shiftKey) {
      e.preventDefault();
      manualSelectionActive = true;
      selectContiguousRange(chapter.id);
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      manualSelectionActive = true;
      toggleChapterSelection(chapter.id);
      return;
    }
    if (selectionMode) {
      e.preventDefault();
      toggleChapterSelection(chapter.id);
    }
  }

  async function applyManualReadState(chapterIds: string[], markAsRead: boolean) {
    if (!data.profile) {
      goto('/entrar');
      return;
    }
    const uniqueIds = Array.from(new Set(chapterIds.filter(Boolean)));
    if (!uniqueIds.length || selectionBusy) return;

    const prevSnapshot = [...progressList];
    const nowIso = new Date().toISOString();
    const idSet = new Set(uniqueIds);

    if (markAsRead) {
      const existingMap = new SvelteMap(progressList.map((p: any) => [p.chapter_id, p]));
      for (const cid of uniqueIds) {
        const existing = existingMap.get(cid);
        existingMap.set(cid, {
          ...(existing || { chapter_id: cid, page: 1 }),
          completed_at: existing?.completed_at || nowIso
        });
      }
      progressList = Array.from(existingMap.values());
    } else {
      progressList = progressList.filter((p: any) => !idSet.has(p.chapter_id));
    }

    selectionBusy = true;
    try {
      const actionName = markAsRead ? 'mark_chapters_read' : 'unmark_chapters_read';
      for (let i = 0; i < uniqueIds.length; i += 400) {
        const chunk = uniqueIds.slice(i, i + 400);
        await action('member', actionName, {
          chapterIds: chunk,
          workId: data.work.id
        });
      }
      notice =
        uniqueIds.length === 1
          ? markAsRead
            ? 'Capítulo marcado como lido.'
            : 'Capítulo marcado como não lido.'
          : markAsRead
            ? `${uniqueIds.length} capítulos marcados como lidos.`
            : `${uniqueIds.length} capítulos marcados como não lidos.`;
    } catch (e: any) {
      progressList = prevSnapshot;
      notice = e?.message || 'Não foi possível atualizar o status de leitura.';
    } finally {
      selectionBusy = false;
    }
  }

  async function handleDownloadSelected() {
    if (!selectedChaptersList.length) return;
    await runBatchDownloadQueue(selectedChaptersList);
  }

  async function handleDeleteSelectedDownloads() {
    const ids = selectedChaptersList
      .filter((c: any) => downloadedChapterIds.has(c.id))
      .map((c: any) => c.id);
    if (!ids.length) return;
    if (!confirm(`Remover ${ids.length} ${ids.length === 1 ? 'capítulo baixado' : 'capítulos baixados'} do dispositivo?`)) {
      return;
    }
    const deleted = await removeOfflineChapters(ids);
    for (const id of ids) {
      downloadedChapterIds.delete(id);
    }
    notice = `${deleted} ${deleted === 1 ? 'download removido' : 'downloads removidos'} do dispositivo.`;
  }

  let optimisticFavorite = $state<boolean | null>(null);
  let isFavorite = $derived(
    optimisticFavorite !== null ? optimisticFavorite : Boolean(data.library?.favorite)
  );

  let optimisticLiked = $state<boolean | null>(null);
  let optimisticLikeDelta = $state<number>(0);
  let serverLikesCount = $derived(Number(data.likesCount || 0));
  let isLiked = $derived.by(() => {
    if (optimisticLiked !== null) return optimisticLiked;
    return Boolean(data.viewerHasLiked);
  });
  let likeCount = $derived(Math.max(0, serverLikesCount + optimisticLikeDelta));

  async function library(update: Record<string, unknown>) {
    if (!data.profile) {
      goto('/entrar');
      return;
    }
    const previousFavorite = isFavorite;
    if ('favorite' in update) {
      optimisticFavorite = Boolean(update.favorite);
    }
    busy = true;
    try {
      const res = (await action('member', 'library', {
        work_id: data.work.id,
        work_slug: data.work.slug,
        work_title: data.work.title,
        status: data.library?.status || 'READING',
        favorite: update.favorite !== undefined ? update.favorite : (data.library?.favorite || false),
        following: data.library?.following ?? true,
        ...update
      })) as any;

      if (res?.xp_award?.awarded && typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('nox-xp-awarded', {
            detail: {
              amount: res.xp_award.amount,
              total_xp: res.xp_award.total_xp ?? res.xp_award.xp,
              title: 'Obra adicionada aos favoritos',
              kind: 'FAVORITE_WORK'
            }
          })
        );
      }
      if (data.library) {
        data.library = { ...data.library, ...update };
      } else {
        data.library = {
          work_id: data.work.id,
          status: 'READING',
          favorite: Boolean(update.favorite),
          following: true,
          ...update
        };
      }
      optimisticFavorite = null;
      notice = 'Biblioteca atualizada com sucesso.';
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('nox:achievement-check'));
      }
    } catch (e) {
      optimisticFavorite = previousFavorite;
      notice = (e as Error).message;
    } finally {
      busy = false;
    }
  }

  async function like() {
    if (!data.profile) {
      goto('/entrar');
      return;
    }
    if (busy) return;
    const previousLiked = isLiked;
    const nextLiked = !previousLiked;
    optimisticLiked = nextLiked;
    optimisticLikeDelta += nextLiked ? 1 : -1;
    busy = true;
    try {
      const res = (await action('member', 'like', {
        work_id: data.work.id,
        work_slug: data.work.slug,
        work_title: data.work.title
      })) as any;
      if (typeof res?.liked === 'boolean') {
        optimisticLiked = res.liked;
      }
      if (res?.xp_award?.awarded && typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('nox-xp-awarded', {
            detail: {
              amount: res.xp_award.amount,
              total_xp: res.xp_award.total_xp ?? res.xp_award.xp,
              title: 'Obra curtida',
              kind: 'LIKE_WORK'
            }
          })
        );
      }
      const confirmedLiked = typeof res?.liked === 'boolean' ? res.liked : nextLiked;
      optimisticLiked = confirmedLiked;
      optimisticLikeDelta = (confirmedLiked ? 1 : 0) - (previousLiked ? 1 : 0);
    } catch (e) {
      optimisticLiked = previousLiked;
      optimisticLikeDelta += previousLiked ? 1 : -1;
      notice = (e as Error).message;
    } finally {
      busy = false;
    }
  }

  function handleShare() {
    if (typeof navigator !== 'undefined' && navigator.share) {
      navigator.share({
        title: decodedTitle,
        url: window.location.href
      }).catch(() => {});
    } else if (typeof navigator !== 'undefined' && navigator.clipboard) {
      navigator.clipboard.writeText(window.location.href);
      notice = 'Link copiado para a área de transferência!';
    }
  }
</script>

<svelte:head>
  <title>{decodedTitle} | Project Nox</title>
  {#if data.work.cover_id}
    <link rel="preload" as="image" href={obraCover} imagesrcset={obraCoverSrcSet} imagesizes="(max-width: 640px) 180px, 280px" fetchpriority="high" />
  {/if}
  <meta name="description" content={decodedSynopsis ? decodedSynopsis.slice(0, 160) : `Leia ${decodedTitle} online na Project Nox.`} />
  <meta property="og:title" content={decodedTitle} />
  <meta property="og:description" content={decodedSynopsis ? decodedSynopsis.slice(0, 200) : `Leia ${decodedTitle} online na Project Nox.`} />
  <meta property="og:image" content={data.metaImage} />
  <meta property="og:image:alt" content="Capa de {decodedTitle}" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:image" content={data.metaImage} />
  <meta name="twitter:title" content="{decodedTitle} — Ler na Project Nox" />
  <meta name="twitter:description" content={decodedSynopsis ? decodedSynopsis.slice(0, 200) : `Leia ${decodedTitle} online na Project Nox.`} />
  <link rel="canonical" href={data.canonical} />
  <meta property="og:url" content={data.canonical} />
  <meta property="og:type" content="book" />
  <meta property="og:site_name" content="Project Nox" />
  <meta property="og:locale" content="pt_BR" />
  <!-- Only the server-generated, HTML-escaped JSON-LD envelope is allowed here. -->
  <!-- eslint-disable-next-line svelte/no-at-html-tags -->
  {@html data.structuredData}
</svelte:head>

<!-- Cinematic Ambient Backdrop -->
<div class="work-backdrop" aria-hidden="true">
  <img src={backdropCover} alt="" class="backdrop-img" decoding="async" />
  <div class="backdrop-gradient"></div>
</div>

<div class="container work-page-root spacer-bottom">
  <!-- Breadcrumb Navigation -->
  <nav class="work-breadcrumb" aria-label="Navegação estrutural">
    <a href="/catalogo">Catálogo</a>
    <span class="crumb-separator" aria-hidden="true">/</span>
    <span class="crumb-current">{decodedTitle}</span>
  </nav>

  <!-- Hero Presentation Section -->
  <section class="work-hero-section" aria-labelledby="work-title">
    <!-- Left Column on Desktop / Centered Top on Mobile: Cover + Classification Badges -->
    <div class="work-cover-column">
      <div class="work-cover-wrapper">
        <img
          use:fallbackWorkCover
          src={obraCover}
          srcset={obraCoverSrcSet}
          sizes="(max-width: 640px) 180px, 280px"
          alt="Capa de {decodedTitle}"
          width="280"
          height="392"
          class="work-cover-img"
          fetchpriority="high"
          loading="eager"
          decoding="async"
        />
        {#if isAdult}
          <span class="badge-adult-seal">+18</span>
        {/if}
        {#if data.work.featured}
          <span class="badge-featured-seal">
            <Sparkles size={13} /> Destaque
          </span>
        {/if}
      </div>

      <!-- Integrated Indicators Group Directly Below Cover -->
      <div class="cover-indicators-group" aria-label="Classificações da obra">
        <span class="indicator-badge badge-kind">{kindLabels[data.work.kind] || data.work.kind || 'Mangá'}</span>
        <span class="indicator-badge badge-status">{statusLabels[data.work.status] || data.work.status}</span>
        {#if isAdult}
          <span class="indicator-badge badge-rating-adult">+18 Adulto</span>
        {:else if data.work.age_rating}
          <span class="indicator-badge badge-rating-age">{data.work.age_rating} anos</span>
        {:else}
          <span class="indicator-badge badge-rating-free">Livre</span>
        {/if}
      </div>
    </div>

    <!-- Right Column on Desktop / Below Cover on Mobile: Full Work Details -->
    <div class="work-details-column">
      <!-- Main Title (Top aligned with cover) -->
      <h1 id="work-title" class="work-title">{decodedTitle}</h1>

      <!-- Star Rating Component (1 to 5 Stars) -->
      <WorkRating
        workId={data.work.id}
        bind:rating={currentRating}
        profile={data.profile}
        onNotice={(msg) => (notice = msg)}
      />

      <!-- Interactive Controls Group (40-44px Height Reference) -->
      <div class="work-hero-actions" aria-label="Controles de interação">
        <div class="actions-buttons-cluster">
          <button
            type="button"
            class="btn-action-control"
            class:is-active={isFavorite}
            onclick={() => library({ favorite: !isFavorite })}
            disabled={busy}
            title={isFavorite ? 'Remover dos favoritos' : 'Adicionar aos favoritos'}
          >
            <Bookmark size={18} fill={isFavorite ? 'currentColor' : 'none'} />
            <span>{isFavorite ? 'Favoritado' : 'Favoritar'}</span>
          </button>

          <button
            type="button"
            class="btn-action-control btn-like"
            class:is-active={isLiked}
            onclick={like}
            disabled={busy}
            title={isLiked ? 'Descurtir obra' : 'Curtir obra'}
          >
            <Heart size={18} fill={isLiked ? 'currentColor' : 'none'} />
            <span>{likeCount}</span>
          </button>

          <button
            type="button"
            class="btn-action-control"
            onclick={handleShare}
            title="Compartilhar obra"
          >
            <Share2 size={18} />
            <span class="btn-text-desktop">Compartilhar</span>
          </button>

          <button
            type="button"
            class="btn-action-control btn-report"
            onclick={() => (showReportModal = true)}
            title="Reportar problema nesta obra"
          >
            <Flag size={18} />
            <span class="btn-text-desktop">Reportar</span>
          </button>
        </div>

        <!-- Library Status Selector -->
        <div class="library-dropdown-wrap">
          <select
            class="library-select-hero"
            aria-label="Organizar na biblioteca"
            value={data.library?.status || ''}
            onchange={(e) => library({ status: e.currentTarget.value })}
            disabled={busy}
          >
            <option value="" disabled>Adicionar à biblioteca…</option>
            <option value="READING">Lendo atualmente</option>
            <option value="PLANNED">Quero ler</option>
            <option value="COMPLETED">Concluído</option>
          </select>
        </div>
      </div>

      {#if data.staffTools}
        <div class="work-staff-shortcuts" role="region" aria-label="Atalhos da equipe">
          <a href={data.staffTools.editHref} class="staff-shortcut-link">
            <Edit3 size={14} />
            <span>Editar no Painel</span>
          </a>
          <a
            href={data.staffTools.ticketsHref}
            class="staff-shortcut-link"
            class:has-open-tickets={data.staffTools.openTicketCount > 0}
          >
            <Ticket size={14} />
            <span>Ver Tickets ({data.staffTools.openTicketCount})</span>
          </a>
        </div>
      {/if}

      <!-- Essential Metrics Inline (Clean, unbloated, high-contrast) -->
      <div class="work-metrics-inline" aria-label="Estatísticas da obra">
        <span class="metric-inline-item" title="{data.work.views_total || 0} visualizações totais auditadas">
          <Eye size={14} class="metric-icon" />
          <strong>{formatViews(data.work.views_total || 0)}</strong>
          <span class="metric-lbl">views</span>
        </span>
        <span class="metric-dot" aria-hidden="true">•</span>
        <span class="metric-inline-item" title="{data.metrics?.readers || 0} leitores que concluíram capítulos">
          <Users size={14} class="metric-icon" />
          <strong>{formatViews(data.metrics?.readers || 0)}</strong>
          <span class="metric-lbl">leitores</span>
        </span>
        <span class="metric-dot" aria-hidden="true">•</span>
        <span class="metric-inline-item" title="{data.chapters.length} capítulos disponíveis">
          <BookOpen size={14} class="metric-icon" />
          <strong>{data.chapters.length}</strong>
          <span class="metric-lbl">caps</span>
        </span>
        <span class="metric-dot" aria-hidden="true">•</span>
        <span class="metric-inline-item" title="{serverLikesCount} curtidas na comunidade">
          <Heart size={14} class="metric-icon" />
          <strong>{serverLikesCount}</strong>
          <span class="metric-lbl">curtidas</span>
        </span>
      </div>

      <!-- Synopsis Section (Editorial Refined Presentation) -->
      {#if decodedSynopsis}
        {@const synopsisIsLong = decodedSynopsis.length > 320}
        <div class="work-synopsis-card" aria-label="Sinopse da obra">
          <div class="synopsis-card-header">
            <h2 class="synopsis-heading">Sinopse</h2>
          </div>
          <div class="synopsis-body">
            <p class="synopsis-paragraph" class:clamped={synopsisIsLong && !synopsisExpanded}>
              {decodedSynopsis}
            </p>
            {#if synopsisIsLong}
              <button
                type="button"
                class="btn-expand-synopsis"
                onclick={() => (synopsisExpanded = !synopsisExpanded)}
                aria-expanded={synopsisExpanded}
              >
                <span>{synopsisExpanded ? 'Recolher sinopse' : 'Ler sinopse completa'}</span>
                {#if synopsisExpanded}<ChevronUp size={13} />{:else}<ChevronDown size={13} />{/if}
              </button>
            {/if}
          </div>
        </div>
      {/if}
    </div>
  </section>

  <!-- Notice Feedback Toast -->
  {#if notice}
    <div class="work-notice-bar" role="status">
      <span>{notice}</span>
      <button type="button" class="btn-notice-dismiss" onclick={() => (notice = '')} aria-label="Fechar aviso">
        ×
      </button>
    </div>
  {/if}

  <!-- Redesigned Editorial Ficha Técnica (Single Unified Panel) -->
  <section class="work-specs-section work-specs-editorial work-sidebar" aria-label="Ficha técnica e detalhes da obra">
    <div class="specs-section-header">
      <div class="specs-heading-wrap">
        <SlidersHorizontal size={18} class="specs-header-icon" />
        <h2 class="specs-main-title">Ficha Técnica & Detalhes</h2>
      </div>
      <span class="specs-subtext">Informações editoriais, créditos e catalogação da obra</span>
    </div>

    <!-- Single Unified Panel with True 2x2 Symmetric Grid on Desktop -->
    <div class="specs-unified-panel">
      <!-- Subseção 1 (Row 1, Col 1): Informações da Obra -->
      <div class="specs-subpanel" id="subpanel-info">
        <div class="subpanel-header">
          <BookOpen size={16} class="subpanel-icon" />
          <h3 class="subpanel-title">Informações da Obra</h3>
        </div>
        <dl class="specs-table">
          <div class="specs-row">
            <dt>Formato</dt>
            <dd>{kindLabels[data.work.kind] || data.work.kind || 'Mangá'}</dd>
          </div>
          <div class="specs-row">
            <dt>Status de Publicação</dt>
            <dd>
              <span class="status-indicator-dot" class:is-ongoing={data.work.status !== 'COMPLETED'}></span>
              {statusLabels[data.work.status] || data.work.status}
            </dd>
          </div>
          {#if data.work.year}
            <div class="specs-row">
              <dt>Ano de Lançamento</dt>
              <dd>{data.work.year}</dd>
            </div>
          {/if}
          <div class="specs-row">
            <dt>Classificação Indicativa</dt>
            <dd>
              {#if isAdult}
                <span class="age-pill adult">+18 Adulto</span>
              {:else if data.work.age_rating}
                <span class="age-pill">{data.work.age_rating} anos</span>
              {:else}
                <span class="age-pill free">Livre</span>
              {/if}
            </dd>
          </div>
          <div class="specs-row">
            <dt>Capítulos Catalogados</dt>
            <dd>{data.chapters.length} {data.chapters.length === 1 ? 'capítulo' : 'capítulos'}</dd>
          </div>
        </dl>
      </div>

      <!-- Subseção 2 (Row 1, Col 2): Equipe & Créditos -->
      <div class="specs-subpanel" id="subpanel-credits">
        <div class="subpanel-header">
          <Users size={16} class="subpanel-icon" />
          <h3 class="subpanel-title">Equipe & Créditos</h3>
        </div>
        <dl class="specs-table">
          <div class="specs-row">
            <dt>Roteiro / História</dt>
            <dd>
              {#if legitimateAuthor}
                <strong>{legitimateAuthor}</strong>
              {:else}
                <span class="unassigned-spec" title="Autor não identificado">?</span>
              {/if}
            </dd>
          </div>
          <div class="specs-row">
            <dt>Arte / Ilustração</dt>
            <dd>
              {#if legitimateArtist}
                <strong>{legitimateArtist}</strong>
              {:else if legitimateAuthor}
                <span>{legitimateAuthor}</span>
              {:else}
                <span class="unassigned-spec" title="Artista não identificado">?</span>
              {/if}
            </dd>
          </div>
          <div class="specs-row scans-row">
            <dt>Tradução / Scanlator</dt>
            <dd class="scans-chips-wrap">
              {#if data.scans && data.scans.length > 0}
                {#each data.scans as scan (scan.id || scan.slug)}
                  <a href="/scans/{scan.slug}" class="scan-pill-link" title="Visitar perfil da scan parceira">
                    <Users size={12} />
                    <span>{scan.name}</span>
                  </a>
                {/each}
              {:else}
                <span class="unassigned-spec" title="Tradução não atribuída a uma scan parceira">?</span>
              {/if}
            </dd>
          </div>
          <div class="specs-row">
            <dt>Idioma</dt>
            <dd>Português (Brasil)</dd>
          </div>
        </dl>
      </div>

      <!-- Subseção 3 (Row 2, Col 1): Gêneros & Temas (Equilibrado e Simétrico com Aliases) -->
      <div class="specs-subpanel" id="subpanel-genres">
        <div class="subpanel-header">
          <Tag size={16} class="subpanel-icon" />
          <h3 class="subpanel-title">Gêneros & Temas</h3>
          {#if data.tags?.length}
            <span class="subpanel-count-badge">{data.tags.filter(Boolean).length}</span>
          {/if}
        </div>
        {#if visibleTags.length}
          <div class="genres-card-body" class:is-sparse={visibleTags.length <= 5}>
            <div class="editorial-tags-wrap">
              {#each visibleTags as tag (tag.id)}
                {@const tagSlug = String(tag.slug || '').toLowerCase()}
                {@const includeAdultParam =
                  isAdultWork(data.work) ||
                  tagSlug === 'adulto-18' ||
                  tagSlug === 'pornhwa' ||
                  tagSlug === 'hentai'}
                <a
                  href="/catalogo?tag={tag.slug}{includeAdultParam ? '&adult=1' : ''}"
                  class="editorial-tag-pill"
                >
                  {tag.name}
                </a>
              {/each}
            </div>
            {#if data.tags.filter(Boolean).length > 9}
              <button
                type="button"
                class="btn-toggle-subpanel"
                onclick={() => (tagsExpanded = !tagsExpanded)}
                aria-expanded={tagsExpanded}
              >
                <span>{tagsExpanded ? 'Mostrar menos gêneros' : `Ver todos os ${data.tags.filter(Boolean).length} gêneros`}</span>
                {#if tagsExpanded}<ChevronUp size={13} />{:else}<ChevronDown size={13} />{/if}
              </button>
            {/if}
          </div>
        {:else}
          <div class="genres-empty-wrap">
            <p class="empty-spec-text">Nenhum gênero catalogado para esta obra.</p>
          </div>
        {/if}
      </div>

      <!-- Subseção 4 (Row 2, Col 2): Títulos Alternativos (Expansível In-Place) -->
      <div class="specs-subpanel" id="subpanel-aliases">
        <div class="subpanel-header">
          <Languages size={16} class="subpanel-icon" />
          <h3 class="subpanel-title">Títulos Alternativos</h3>
          {#if alternativeTitles.length}
            <span class="subpanel-count-badge">{alternativeTitles.length}</span>
          {/if}
        </div>
        {#if alternativeTitles.length}
          <ul class="aliases-editorial-list">
            {#each visibleAliases as alias, i (alias)}
              <li class="alias-editorial-row">
                <span class="alias-index-num">#{i + 1}</span>
                <span class="alias-text">{decodeHtmlEntities(alias)}</span>
              </li>
            {/each}
          </ul>
          {#if alternativeTitles.length > 3}
            <button
              type="button"
              class="btn-toggle-subpanel"
              onclick={() => (aliasesExpanded = !aliasesExpanded)}
              aria-expanded={aliasesExpanded}
            >
              <span>{aliasesExpanded ? 'Recolher títulos' : `Ver todos os ${alternativeTitles.length} títulos`}</span>
              {#if aliasesExpanded}<ChevronUp size={13} />{:else}<ChevronDown size={13} />{/if}
            </button>
          {/if}
        {:else}
          <p class="empty-spec-text">Esta obra não possui outros títulos registrados.</p>
        {/if}
      </div>
    </div>
  </section>

  <!-- Chapter List Section (Wide, Full-Width Reading Area) -->
  <section class="work-chapters-section" aria-labelledby="chapters-heading">
      <div class="chapters-header">
        <div class="chapters-title-wrap">
          <h2 id="chapters-heading" class="chapters-title">Capítulos</h2>
          <p class="chapters-subtitle">
            {chapterViewModels.length} disponíveis · Atualizado em {date(data.work.updated_at)}
          </p>
        </div>
        {#if resumeHref}
          <a
            class="btn-read-primary"
            href={resumeHref}
            onpointerenter={() => scheduleChapterPrewarm(nextUnreadTarget?.id, resumeHref)}
            onfocus={() => scheduleChapterPrewarm(nextUnreadTarget?.id, resumeHref)}
          >
            <BookOpen size={18} />
            <span>{resumeLabel}</span>
          </a>
        {/if}
      </div>

      <!-- Chapter Search & Filter Controls -->
      <div class="chapters-toolbar">
        <div class="search-input-wrap">
          <Search size={16} class="search-icon" />
          <input
            bind:value={search}
            placeholder="Buscar número ou título do capítulo…"
            aria-label="Buscar capítulo"
            class="chapters-search-input"
          />
          {#if search}
            <button type="button" class="btn-clear-search" onclick={() => (search = '')} aria-label="Limpar busca">
              ×
            </button>
          {/if}
        </div>

        <div class="toolbar-buttons">
          <button
            type="button"
            class="btn-toolbar"
            onclick={() => (ascending = !ascending)}
            title="Alternar ordem dos capítulos"
          >
            {#if ascending}
              <ArrowUp size={16} />
              <span>Mais antigos</span>
            {:else}
              <ArrowDown size={16} />
              <span>Mais recentes</span>
            {/if}
          </button>

          <button
            type="button"
            class="btn-toolbar"
            class:is-active={selectionMode}
            onclick={toggleSelectionModeToolbar}
            disabled={!data.chapters.length}
            title="Selecionar múltiplos capítulos (ou segure um capítulo no celular / Ctrl+Clique)"
          >
            <ListChecks size={16} />
            <span>{selectionMode ? 'Concluir' : 'Selecionar'}</span>
          </button>

          <button
            type="button"
            class="btn-toolbar download-batch-btn"
            class:is-busy={batchDownloading}
            onclick={batchDownloading ? handleCancelBatchDownload : handleBatchDownload}
            disabled={!data.chapters.length}
            title={batchDownloading ? 'Clique para cancelar download em lote' : 'Baixar todos os capítulos para leitura offline'}
            aria-label={batchDownloading ? 'Cancelar download em lote' : 'Baixar todos os capítulos offline'}
          >
            {#if batchDownloading}
              <Loader2 size={16} class="spin batch-spinner" />
              <span>Cancelar ({batchProgress.current}/{batchProgress.total})</span>
              <X size={15} class="batch-cancel-x" />
            {:else}
              <Download size={16} />
              <span>Offline</span>
            {/if}
          </button>
        </div>
      </div>

      {#if selectionMode}
        <div class="selection-quick-bar" role="region" aria-label="Opções de seleção de capítulos">
          <span class="selection-count-badge">
            {selectedChapterIds.size} {selectedChapterIds.size === 1 ? 'selecionado' : 'selecionados'}
          </span>
          <div class="selection-quick-pills">
            <button type="button" class="btn-sel-pill" onclick={selectAllChapters}>
              Selecionar todos
            </button>
            <button type="button" class="btn-sel-pill" onclick={selectUnreadChapters}>
              Selecionar não lidos
            </button>
            {#if selectedChapterIds.size >= 2}
              <button type="button" class="btn-sel-pill" onclick={selectRangeBetweenSelected}>
                Intervalo
              </button>
            {/if}
            <button type="button" class="btn-sel-pill is-clear" onclick={clearChapterSelection}>
              Limpar seleção
            </button>
          </div>
        </div>
      {/if}

      <!-- Chapter Cards List -->
      <div
        bind:this={chaptersListEl}
        class="chapter-list-wrap"
        class:is-virtualized={isVirtualized}
        style:padding-top={isVirtualized ? `${virtualPaddingTop}px` : undefined}
        style:padding-bottom={isVirtualized ? `${virtualPaddingBottom}px` : undefined}
        role="list"
        aria-live="polite"
        onpointerdown={handleListPointerDown}
        onpointermove={handleListPointerMove}
        onpointerup={handleListPointerEnd}
        onpointercancel={handleListPointerEnd}
      >
        {#each renderedChapterViewModels as vm (vm.id)}
          {@const isRead = readChapterIds.has(vm.id)}
          {@const isSelected = selectedChapterIds.has(vm.id)}
          {@const isDownloaded = downloadedChapterIds.has(vm.id)}
          {@const downloadProgress = downloadingChapterIds[vm.id]}

          <div
            class="chapter-card"
            data-chapter-id={vm.id}
            role="listitem"
            class:is-read={isRead}
            class:is-selected={isSelected}
          >
            {#if selectionMode}
              <button
                type="button"
                class="chapter-select-box"
                class:checked={isSelected}
                onclick={(e) => {
                  e.stopPropagation();
                  if (e.shiftKey) selectContiguousRange(vm.id);
                  else toggleChapterSelection(vm.id);
                }}
                aria-label="Selecionar capítulo {vm.presentationLabel}"
                aria-pressed={isSelected}
              >
                {#if isSelected}
                  <CheckSquare size={18} />
                {:else}
                  <Square size={18} />
                {/if}
              </button>
            {/if}
            {#if vm.href}
              <a
                href={vm.href}
                class="chapter-card-link"
                onclick={(e) => handleChapterCardClick(vm.chapter, e)}
                onpointerenter={() => scheduleChapterPrewarm(vm.id, vm.href)}
                onfocus={() => scheduleChapterPrewarm(vm.id, vm.href)}
              >
                <span class="chapter-number-badge">
                  {vm.presentationLabel}
                </span>

                <div class="chapter-info-col">
                  <div class="chapter-name-line">
                    <span class="chapter-label">Capítulo {vm.presentationLabel}</span>
                    {#if vm.isNew}
                      <span class="badge-new-pill">Novo</span>
                    {/if}
                    {#if isRead}
                      <span class="badge-read-pill"><CheckCircle2 size={12} /> Lido</span>
                    {/if}
                  </div>

                  {#if vm.showSubTitle}
                    <span class="chapter-sub-title">{vm.trimmedTitle}</span>
                  {/if}

                  <!-- Restored Chapter Views & Date Meta Line -->
                  <div class="chapter-card-meta">
                    <span class="chapter-meta-views" title="{vm.rawViews} visualizações">
                      <Eye size={12} />
                      <span>{vm.formattedViews}</span>
                    </span>
                    {#if vm.publishedAt && vm.formattedDate}
                      <span class="meta-dot" aria-hidden="true">·</span>
                      <time class="chapter-meta-date" datetime={vm.publishedAt}>
                        <Calendar size={12} />
                        <span>{vm.formattedDate}</span>
                      </time>
                    {/if}
                  </div>
                </div>
              </a>
            {:else}
              <div class="chapter-card-link is-disabled" aria-disabled="true">
                <span class="chapter-number-badge">
                  {vm.presentationLabel}
                </span>
                <div class="chapter-info-col">
                  <div class="chapter-name-line">
                    <span class="chapter-label">Capítulo {vm.presentationLabel}</span>
                  </div>
                </div>
              </div>
            {/if}

            <div class="chapter-actions-col">
              <!-- Individual Manual Mark Read/Unread -->
              <button
                type="button"
                class="btn-chapter-read-toggle"
                class:is-read={isRead}
                disabled={selectionBusy}
                onclick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  void applyManualReadState([vm.id], !isRead);
                }}
                title={isRead ? 'Marcar como não lido' : 'Marcar como lido'}
                aria-label={isRead
                  ? `Marcar capítulo ${vm.presentationLabel} como não lido`
                  : `Marcar capítulo ${vm.presentationLabel} como lido`}
              >
                {#if isRead}
                  <EyeOff size={15} />
                {:else}
                  <CheckCheck size={15} />
                {/if}
              </button>

              <!-- Offline Download Button (with active download cancellation support) -->
              <button
                type="button"
                class="btn-chapter-download"
                class:is-downloaded={isDownloaded}
                class:is-downloading={downloadProgress !== undefined}
                onclick={(e) => handleToggleDownload(vm.chapter, e)}
                title={downloadProgress !== undefined
                  ? `Cancelar download (${downloadProgress}%)`
                  : isDownloaded
                    ? 'Remover do armazenamento offline'
                    : 'Baixar para ler offline'}
                aria-label={downloadProgress !== undefined
                  ? `Cancelar download do capítulo ${vm.presentationLabel} (${downloadProgress}%)`
                  : isDownloaded
                    ? `Remover capítulo ${vm.presentationLabel} do armazenamento offline`
                    : `Baixar capítulo ${vm.presentationLabel} para ler offline`}
              >
                {#if downloadProgress !== undefined}
                  <span class="download-active-wrap">
                    <Loader2 size={13} class="spin icon-loading" />
                    <X size={14} class="icon-cancel-hover" />
                    <span class="download-pct">{downloadProgress}%</span>
                  </span>
                {:else if isDownloaded}
                  <CheckCircle2 size={16} class="icon-downloaded" />
                {:else}
                  <Download size={16} class="icon-download" />
                {/if}
              </button>

              {#if vm.href}
                <a
                  href={vm.href}
                  class="btn-chapter-read-icon"
                  aria-label="Ler capítulo {vm.presentationLabel}"
                >
                  <BookOpen size={17} />
                </a>
              {:else}
                <span class="btn-chapter-read-icon is-disabled" aria-disabled="true">
                  <BookOpen size={17} />
                </span>
              {/if}
            </div>
          </div>
        {/each}

        {#if !chapterViewModels.length}
          <div class="chapter-empty-state">
            <BookOpen size={36} class="empty-icon" />
            <p>{search ? `Nenhum capítulo encontrado para “${search}”.` : 'Nenhum capítulo disponível no momento.'}</p>
          </div>
        {/if}
      </div>
    </section>

  <!-- Comments Section -->
  <Comments comments={data.comments} workId={data.work.id} profile={data.profile} role={data.role} />

  <!-- Report Modal -->
  {#if showReportModal}
    <ReportModal
      targetType="WORK"
      workId={data.work.id}
      targetTitle={data.work.title}
      onclose={() => (showReportModal = false)}
      onsuccess={() => {
        showReportModal = false;
        notice = 'Denúncia enviada com sucesso para a moderação.';
      }}
    />
  {/if}
  {#if selectionMode && selectedChapterIds.size > 0}
    <div class="floating-selection-bar" role="region" aria-label="Ações em lote para capítulos selecionados">
      <div class="floating-sel-summary">
        <span class="floating-sel-count">
          {selectedChapterIds.size} {selectedChapterIds.size === 1 ? 'capítulo' : 'capítulos'}
        </span>
        <button type="button" class="btn-floating-close" onclick={clearChapterSelection} aria-label="Fechar seleção">
          <X size={16} />
        </button>
      </div>
      <div class="floating-sel-actions">
        <button
          type="button"
          class="btn-sel-action"
          disabled={batchDownloading || downloadableSelectedCount === 0}
          onclick={handleDownloadSelected}
        >
          <Download size={15} />
          <span>Baixar selecionados ({downloadableSelectedCount})</span>
        </button>

        {#if downloadedSelectedCount > 0}
          <button
            type="button"
            class="btn-sel-action is-danger"
            onclick={handleDeleteSelectedDownloads}
          >
            <Trash2 size={15} />
            <span>Excluir downloads ({downloadedSelectedCount})</span>
          </button>
        {/if}

        <button
          type="button"
          class="btn-sel-action is-read"
          disabled={selectionBusy}
          onclick={() => void applyManualReadState(Array.from(selectedChapterIds), true)}
        >
          <CheckCheck size={15} />
          <span>Marcar como lido</span>
        </button>

        <button
          type="button"
          class="btn-sel-action"
          disabled={selectionBusy}
          onclick={() => void applyManualReadState(Array.from(selectedChapterIds), false)}
        >
          <EyeOff size={15} />
          <span>Marcar como não lido</span>
        </button>
      </div>
    </div>
  {/if}
</div>

<style>
  /* Ambient Cinematic Backdrop */
  .work-backdrop {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    height: 520px;
    overflow: hidden;
    contain: layout paint;
    pointer-events: none;
    z-index: 0;
    opacity: 0.35;
    -webkit-mask-image: linear-gradient(to bottom, rgba(0, 0, 0, 0.9) 0%, rgba(0, 0, 0, 0.4) 60%, transparent 100%);
    mask-image: linear-gradient(to bottom, rgba(0, 0, 0, 0.9) 0%, rgba(0, 0, 0, 0.4) 60%, transparent 100%);
  }

  .backdrop-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    object-position: center 20%;
    filter: blur(28px) brightness(0.35) saturate(1.25);
    transform: scale(1.12);
    contain: paint;
  }

  .backdrop-gradient {
    position: absolute;
    inset: 0;
    background: linear-gradient(
      to bottom,
      rgba(13, 10, 28, 0.35) 0%,
      rgba(7, 6, 17, 0.55) 60%,
      transparent 100%
    );
  }

  /* Page Root */
  .work-page-root {
    position: relative;
    max-width: 1220px;
    margin: 0 auto;
    padding-top: 1.25rem;
  }

  /* Breadcrumb */
  .work-breadcrumb {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 0.88rem;
    color: rgba(226, 232, 240, 0.6);
    margin-bottom: 24px;
    flex-wrap: wrap;
  }

  .work-breadcrumb a {
    color: rgba(226, 232, 240, 0.7);
    text-decoration: none;
    transition: color 0.15s;
  }

  .work-breadcrumb a:hover {
    color: #a78bfa;
  }

  .crumb-separator {
    color: rgba(181, 154, 245, 0.3);
  }

  .crumb-current {
    color: #f1f5f9;
    font-weight: 500;
  }

  /* Hero Section */
  .work-hero-section {
    display: grid;
    grid-template-columns: 280px 1fr;
    gap: 36px;
    align-items: start;
    margin-bottom: 28px;
  }

  /* Cover Column */
  .work-cover-column {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 12px;
    position: sticky;
    top: 90px;
    max-width: 280px;
    width: 100%;
  }

  .work-cover-wrapper {
    position: relative;
    border-radius: 16px;
    overflow: hidden;
    box-shadow: 0 16px 36px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(181, 154, 245, 0.18);
    background: #090b14;
    aspect-ratio: 280 / 392;
    width: 100%;
  }

  .work-cover-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
    transition: transform 0.3s ease;
  }

  .work-cover-wrapper:hover .work-cover-img {
    transform: scale(1.025);
  }

  .badge-adult-seal {
    position: absolute;
    top: 12px;
    left: 12px;
    background: #ef4444;
    color: #ffffff;
    font-size: 0.75rem;
    font-weight: 800;
    padding: 3px 8px;
    border-radius: 6px;
    box-shadow: 0 4px 12px rgba(239, 68, 68, 0.5);
  }

  .badge-featured-seal {
    position: absolute;
    top: 12px;
    right: 12px;
    display: flex;
    align-items: center;
    gap: 4px;
    background: rgba(167, 139, 250, 0.85);
    backdrop-filter: blur(8px);
    color: #ffffff;
    font-size: 0.75rem;
    font-weight: 700;
    padding: 3px 8px;
    border-radius: 6px;
    box-shadow: 0 4px 12px rgba(167, 139, 250, 0.4);
  }

  /* Integrated Indicators Group Below Cover (Balanced Distribution across 280px) */
  .cover-indicators-group {
    display: flex;
    align-items: stretch;
    gap: 8px;
    width: 100%;
    max-width: 280px;
    margin-top: 10px;
    box-sizing: border-box;
  }

  .indicator-badge {
    flex: 1 1 auto;
    min-width: 0;
    min-height: 32px;
    padding: 5px 8px;
    font-size: 0.8125rem;
    font-weight: 700;
    border-radius: 8px;
    line-height: 1.25;
    text-align: center;
    white-space: nowrap;
    letter-spacing: 0.015em;
    box-sizing: border-box;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
    transition: border-color 0.15s ease, background-color 0.15s ease;
  }

  .indicator-badge.badge-kind {
    color: #f1f5f9;
    background: rgba(167, 139, 250, 0.22);
    border: 1px solid rgba(167, 139, 250, 0.45);
  }

  .indicator-badge.badge-status {
    color: #6ee7b7;
    background: rgba(16, 185, 129, 0.18);
    border: 1px solid rgba(52, 211, 153, 0.42);
  }

  .indicator-badge.badge-rating-adult {
    color: #fca5a5;
    background: rgba(239, 68, 68, 0.2);
    border: 1px solid rgba(239, 68, 68, 0.48);
  }

  .indicator-badge.badge-rating-age {
    color: #fde68a;
    background: rgba(251, 191, 36, 0.18);
    border: 1px solid rgba(251, 191, 36, 0.42);
  }

  .indicator-badge.badge-rating-free {
    color: #a7f3d0;
    background: rgba(16, 185, 129, 0.18);
    border: 1px solid rgba(16, 185, 129, 0.42);
  }

  /* Details Column */
  .work-details-column {
    display: flex;
    flex-direction: column;
    gap: 14px;
    min-width: 0;
  }

  /* Title (Starts directly at top of right column) */
  .work-title {
    font-size: clamp(1.75rem, 3.2vw, 2.5rem);
    font-weight: 800;
    line-height: 1.16;
    color: #f8fafc;
    letter-spacing: -0.02em;
    margin: 0;
    word-break: break-word;
  }

  /* Interactions Row: Height 42px reference, balanced and elegant */
  .work-hero-actions {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
    margin: 4px 0 12px;
  }

  .actions-buttons-cluster {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .btn-action-control {
    height: 42px;
    min-height: 42px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    padding: 0 14px;
    font-size: 0.88rem;
    font-weight: 600;
    color: #cbd5e1;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(181, 154, 245, 0.16);
    border-radius: 10px;
    cursor: pointer;
    transition: all 0.2s ease;
    white-space: nowrap;
    text-decoration: none;
    box-sizing: border-box;
  }

  .btn-action-control:hover:not(:disabled) {
    background: rgba(181, 154, 245, 0.12);
    border-color: rgba(181, 154, 245, 0.35);
    color: #ffffff;
    transform: translateY(-1px);
  }

  .btn-action-control:focus-visible {
    outline: 2px solid #a78bfa;
    outline-offset: 2px;
  }

  .btn-action-control.is-active {
    color: #ffd154;
    background: rgba(255, 209, 84, 0.12);
    border-color: rgba(255, 209, 84, 0.38);
  }

  .btn-action-control.btn-like.is-active {
    color: #fb7185;
    background: rgba(244, 63, 94, 0.12);
    border-color: rgba(244, 63, 94, 0.38);
  }

  .library-dropdown-wrap {
    min-width: 190px;
    flex: 1;
    max-width: 250px;
  }

  .library-select-hero {
    width: 100%;
    height: 42px;
    min-height: 42px;
    padding: 0 14px;
    background: rgba(18, 14, 28, 0.85);
    border: 1px solid rgba(181, 154, 245, 0.18);
    border-radius: 10px;
    color: #e2e8f0;
    font-size: 0.86rem;
    font-weight: 600;
    outline: none;
    cursor: pointer;
    transition: border-color 0.2s, background 0.2s;
    box-sizing: border-box;
  }

  .library-select-hero:hover:not(:disabled) {
    border-color: rgba(181, 154, 245, 0.35);
  }

  .library-select-hero:focus {
    border-color: #a78bfa;
    box-shadow: 0 0 0 2px rgba(167, 139, 250, 0.25);
  }

  /* Inline Essential Metrics (Clean, unbloated, high-contrast) */
  .work-metrics-inline {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    margin: 6px 0 10px;
  }

  .metric-inline-item {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 0.84rem;
    color: rgba(226, 232, 240, 0.7);
  }

  .metric-inline-item strong {
    color: #f1f5f9;
    font-weight: 700;
  }

  .metric-inline-item .metric-lbl {
    color: rgba(226, 232, 240, 0.5);
    font-size: 0.78rem;
  }

  .metric-dot {
    color: rgba(181, 154, 245, 0.35);
    font-size: 0.8rem;
  }

  /* Editorial Refined Synopsis */
  .work-synopsis-card {
    background: rgba(13, 11, 24, 0.42);
    border: 1px solid rgba(181, 154, 245, 0.08);
    border-radius: 12px;
    padding: 16px 20px;
    backdrop-filter: blur(6px);
    margin-top: 4px;
    transition: border-color 0.2s ease, background 0.2s ease;
  }

  .work-synopsis-card:hover {
    border-color: rgba(181, 154, 245, 0.16);
    background: rgba(16, 13, 30, 0.52);
  }

  .synopsis-card-header {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-bottom: 8px;
  }

  .synopsis-heading {
    font-size: 0.8rem;
    font-weight: 700;
    color: #a78bfa;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    margin: 0;
  }

  .synopsis-body {
    display: flex;
    flex-direction: column;
  }

  .synopsis-paragraph {
    font-size: 0.96rem;
    line-height: 1.64;
    color: rgba(241, 245, 249, 0.9);
    margin: 0;
    white-space: pre-line;
    font-weight: 400;
    letter-spacing: 0.01em;
  }

  .synopsis-paragraph.clamped {
    display: -webkit-box;
    -webkit-line-clamp: 4;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }

  .btn-expand-synopsis {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    margin-top: 8px;
    align-self: flex-start;
    font-size: 0.82rem;
    font-weight: 600;
    color: #a78bfa;
    background: none;
    border: none;
    padding: 0;
    cursor: pointer;
    transition: color 0.15s ease;
  }

  .btn-expand-synopsis:hover {
    color: #c4b5fd;
    text-decoration: underline;
  }

  /* Notice Bar */
  .work-notice-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 12px 18px;
    background: rgba(124, 58, 237, 0.2);
    border: 1px solid rgba(167, 139, 250, 0.4);
    border-radius: 12px;
    color: #f1f5f9;
    font-size: 0.9rem;
    font-weight: 500;
    margin: 20px 0;
  }

  /* Redesigned Thematic Editorial Ficha Técnica (Balanced 2 Columns on Desktop) */
  .work-specs-section {
    margin: 28px 0 38px;
  }

  .specs-section-header {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-bottom: 20px;
    padding-bottom: 12px;
    border-bottom: 1px solid rgba(181, 154, 245, 0.1);
  }

  .specs-heading-wrap {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  :global(.specs-header-icon) {
    color: #a78bfa;
  }

  .specs-main-title {
    font-size: 1.15rem;
    font-weight: 800;
    color: #f8fafc;
    margin: 0;
    letter-spacing: -0.01em;
  }

  .specs-subtext {
    font-size: 0.82rem;
    color: rgba(226, 232, 240, 0.55);
  }

  /* Single Unified Editorial Panel (True 2x2 Grid on Desktop, independent row 2 alignment) */
  .specs-unified-panel {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 20px;
    background: rgba(11, 13, 24, 0.65);
    border: 1px solid rgba(181, 154, 245, 0.16);
    border-radius: 16px;
    padding: 22px;
    backdrop-filter: blur(10px);
    width: 100%;
    box-sizing: border-box;
    align-items: start;
  }

  /* Subpanel: Defined internal identity; row 2 panels expand independently */
  .specs-subpanel {
    display: flex;
    flex-direction: column;
    background: rgba(18, 16, 32, 0.55);
    border: 1px solid rgba(181, 154, 245, 0.12);
    border-radius: 12px;
    padding: 20px 22px;
    min-width: 0;
    min-height: 0;
    height: auto;
    box-sizing: border-box;
    transition: border-color 0.2s ease, background 0.2s ease;
  }

  .specs-subpanel:hover {
    border-color: rgba(181, 154, 245, 0.24);
    background: rgba(22, 19, 40, 0.65);
  }

  #subpanel-info {
    grid-column: 1;
    grid-row: 1;
    align-self: stretch;
    height: 100%;
  }

  #subpanel-credits {
    grid-column: 2;
    grid-row: 1;
    align-self: stretch;
    height: 100%;
  }

  #subpanel-genres {
    grid-column: 1;
    grid-row: 2;
    align-self: start;
  }

  #subpanel-aliases {
    grid-column: 2;
    grid-row: 2;
    align-self: start;
  }

  .subpanel-header {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 16px;
    padding-bottom: 10px;
    border-bottom: 1px solid rgba(181, 154, 245, 0.08);
  }

  :global(.subpanel-icon) {
    color: #a78bfa;
    flex-shrink: 0;
  }

  .subpanel-title {
    font-size: 0.88rem;
    font-weight: 700;
    color: #f1f5f9;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    margin: 0;
  }

  .subpanel-count-badge {
    margin-left: auto;
    font-size: 0.72rem;
    font-weight: 700;
    color: #c4b5fd;
    background: rgba(167, 139, 250, 0.15);
    border: 1px solid rgba(167, 139, 250, 0.25);
    padding: 1px 7px;
    border-radius: 999px;
  }

  .unassigned-spec {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 22px;
    height: 22px;
    padding: 0 6px;
    font-size: 0.82rem;
    font-weight: 700;
    color: rgba(226, 232, 240, 0.5);
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 6px;
  }

  .specs-table {
    display: flex;
    flex-direction: column;
    gap: 10px;
    margin: 0;
    flex: 1;
  }

  .specs-row {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 12px;
    padding-bottom: 8px;
    border-bottom: 1px dashed rgba(181, 154, 245, 0.08);
  }

  .specs-row:last-child {
    border-bottom: none;
    padding-bottom: 0;
  }

  .specs-row dt {
    font-size: 0.86rem;
    font-weight: 500;
    color: #94a3b8;
    margin: 0;
    white-space: nowrap;
  }

  .specs-row dd {
    font-size: 0.92rem;
    font-weight: 600;
    color: #f1f5f9;
    margin: 0;
    text-align: right;
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .status-indicator-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: #34d399;
    box-shadow: 0 0 8px rgba(52, 211, 153, 0.6);
    display: inline-block;
  }

  .status-indicator-dot.is-ongoing {
    background: #60a5fa;
    box-shadow: 0 0 8px rgba(96, 165, 250, 0.6);
  }

  .age-pill {
    font-size: 0.76rem;
    font-weight: 700;
    padding: 2px 8px;
    border-radius: 6px;
    background: rgba(255, 255, 255, 0.08);
    color: #e2e8f0;
  }

  .age-pill.adult {
    background: rgba(239, 68, 68, 0.18);
    color: #fca5a5;
    border: 1px solid rgba(239, 68, 68, 0.35);
  }

  .age-pill.free {
    background: rgba(16, 185, 129, 0.15);
    color: #6ee7b7;
    border: 1px solid rgba(16, 185, 129, 0.3);
  }

  .scans-chips-wrap {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    justify-content: flex-end;
  }

  .scan-pill-link {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 0.8rem;
    font-weight: 600;
    color: #c4b5fd;
    background: rgba(167, 139, 250, 0.12);
    border: 1px solid rgba(167, 139, 250, 0.24);
    padding: 2px 8px;
    border-radius: 6px;
    text-decoration: none;
    transition: all 0.15s ease;
  }

  .scan-pill-link:hover {
    background: rgba(167, 139, 250, 0.22);
    color: #ffffff;
  }

  .muted-spec {
    font-size: 0.84rem;
    color: rgba(226, 232, 240, 0.5);
    font-weight: 400;
  }

  /* Genres Card Body & Balanced Tags Distribution */
  .genres-card-body {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-height: 0;
    justify-content: flex-start;
  }

  .genres-card-body.is-sparse {
    justify-content: center;
  }

  .genres-empty-wrap {
    display: flex;
    align-items: center;
    justify-content: center;
    flex: 1;
  }

  .editorial-tags-wrap {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    margin: 2px 0 0;
  }

  .editorial-tag-pill {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: 35px;
    height: 35px;
    padding: 0 15px;
    font-size: 0.85rem;
    font-weight: 600;
    line-height: 1;
    color: #e2e8f0;
    background: rgba(255, 255, 255, 0.045);
    border: 1px solid rgba(181, 154, 245, 0.15);
    border-radius: 8px;
    text-decoration: none;
    white-space: nowrap;
    width: auto;
    flex: 0 0 auto;
    box-sizing: border-box;
    transition: all 0.15s ease;
  }

  .editorial-tag-pill:hover {
    color: #ffffff;
    background: rgba(167, 139, 250, 0.2);
    border-color: rgba(167, 139, 250, 0.45);
    transform: translateY(-1px);
  }

  /* Alternative Titles List (Prominent, High Legibility, In-Place Expansion) */
  .aliases-editorial-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    list-style: none;
    padding: 0;
    margin: 0;
    flex: 1;
    min-width: 0;
  }

  .alias-editorial-row {
    display: flex;
    align-items: baseline;
    gap: 8px;
    padding: 6px 10px;
    background: rgba(255, 255, 255, 0.025);
    border: 1px solid rgba(181, 154, 245, 0.08);
    border-radius: 8px;
    min-width: 0;
  }

  .alias-index-num {
    font-size: 0.72rem;
    font-weight: 700;
    color: #a78bfa;
    font-family: monospace;
    flex-shrink: 0;
    user-select: none;
  }

  .alias-text {
    font-size: 0.88rem;
    font-weight: 500;
    color: #f1f5f9;
    line-height: 1.45;
    min-width: 0;
    word-break: break-word;
    overflow-wrap: anywhere;
    user-select: text;
  }

  .btn-toggle-subpanel {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin-top: auto;
    padding-top: 12px;
    align-self: flex-start;
    font-size: 0.82rem;
    font-weight: 600;
    color: #a78bfa;
    background: none;
    border: none;
    padding-left: 0;
    padding-right: 0;
    cursor: pointer;
    transition: color 0.15s ease;
  }

  .btn-toggle-subpanel:hover {
    color: #c4b5fd;
  }

  .empty-spec-text {
    font-size: 0.85rem;
    color: rgba(226, 232, 240, 0.45);
    font-style: italic;
    margin: 0;
  }

  /* Chapters Section (Full Width, Reading Centered) */
  .work-chapters-section {
    width: 100%;
    min-width: 0;
    contain: layout style;
    margin-bottom: 48px;
  }

  .chapters-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 16px;
    flex-wrap: wrap;
    gap: 12px;
  }

  .chapters-title-wrap {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .chapters-title {
    font-size: 1.35rem;
    font-weight: 800;
    color: #f8fafc;
    margin: 0 0 4px;
    letter-spacing: -0.01em;
  }

  .chapters-subtitle {
    font-size: 0.82rem;
    color: rgba(226, 232, 240, 0.55);
    margin: 0;
  }

  .btn-read-primary {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
    min-height: 44px;
    padding: 10px 22px;
    background: linear-gradient(135deg, #7c3aed 0%, #6d28d9 100%);
    color: #ffffff;
    font-weight: 700;
    font-size: 0.95rem;
    border-radius: 12px;
    text-decoration: none;
    box-shadow: 0 8px 24px rgba(124, 58, 237, 0.35);
    transition: all 0.2s ease;
    white-space: nowrap;
    box-sizing: border-box;
  }

  .btn-read-primary:hover {
    background: linear-gradient(135deg, #8b5cf6 0%, #7c3aed 100%);
    box-shadow: 0 10px 28px rgba(124, 58, 237, 0.48);
    transform: translateY(-1px);
  }

  /* Chapters Toolbar */
  .chapters-toolbar {
    display: flex;
    gap: 10px;
    margin-bottom: 16px;
    flex-wrap: wrap;
  }

  .search-input-wrap {
    flex: 1;
    min-width: 220px;
    position: relative;
    display: flex;
    align-items: center;
  }

  :global(.search-icon) {
    position: absolute;
    left: 12px;
    color: rgba(226, 232, 240, 0.4);
    pointer-events: none;
  }

  .chapters-search-input {
    width: 100%;
    min-height: 42px;
    padding: 8px 36px 8px 36px;
    background: rgba(18, 14, 28, 0.8);
    border: 1px solid rgba(181, 154, 245, 0.16);
    border-radius: 10px;
    color: #f1f5f9;
    font-size: 0.88rem;
    outline: none;
    transition: border-color 0.2s;
  }

  .chapters-search-input:focus {
    border-color: #a78bfa;
  }

  .btn-clear-search {
    position: absolute;
    right: 10px;
    background: none;
    border: none;
    color: rgba(255, 255, 255, 0.6);
    font-size: 1.2rem;
    cursor: pointer;
    line-height: 1;
  }

  .toolbar-buttons {
    display: flex;
    gap: 8px;
  }

  .btn-toolbar {
    min-height: 42px;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 8px 14px;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(181, 154, 245, 0.14);
    border-radius: 10px;
    color: #cbd5e1;
    font-size: 0.82rem;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.15s;
    white-space: nowrap;
  }

  .btn-toolbar:hover {
    background: rgba(181, 154, 245, 0.12);
    color: #ffffff;
  }

  .btn-toolbar.is-active {
    background: rgba(167, 139, 250, 0.22);
    border-color: rgba(167, 139, 250, 0.55);
    color: #ffffff;
  }

  .selection-quick-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 10px 12px;
    margin-bottom: 10px;
    background: rgba(20, 18, 36, 0.85);
    border: 1px solid rgba(167, 139, 250, 0.3);
    border-radius: 12px;
  }

  .selection-count-badge {
    font-size: 0.82rem;
    font-weight: 700;
    color: #e9d5ff;
  }

  .selection-quick-pills {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .btn-sel-pill {
    padding: 5px 10px;
    border-radius: 999px;
    font-size: 0.76rem;
    font-weight: 600;
    background: rgba(167, 139, 250, 0.14);
    border: 1px solid rgba(167, 139, 250, 0.3);
    color: #ddd6fe;
    cursor: pointer;
    transition: background 0.15s ease;
  }

  .btn-sel-pill:hover {
    background: rgba(167, 139, 250, 0.28);
    color: #ffffff;
  }

  .btn-sel-pill.is-clear {
    background: rgba(255, 255, 255, 0.05);
    border-color: rgba(255, 255, 255, 0.14);
    color: #cbd5e1;
  }

  .chapter-card.is-selected {
    border-color: rgba(167, 139, 250, 0.65);
    background: rgba(167, 139, 250, 0.12);
    opacity: 1;
  }

  .chapter-select-box {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 30px;
    height: 30px;
    margin-right: 8px;
    background: transparent;
    border: none;
    color: rgba(203, 213, 225, 0.7);
    cursor: pointer;
    flex-shrink: 0;
  }

  .chapter-select-box.checked {
    color: #c4b5fd;
  }

  .btn-chapter-read-toggle {
    min-width: 34px;
    height: 34px;
    padding: 0 6px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(181, 154, 245, 0.12);
    border-radius: 8px;
    color: rgba(226, 232, 240, 0.65);
    cursor: pointer;
    transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
    box-sizing: border-box;
  }

  .btn-chapter-read-toggle:hover {
    color: #ffffff;
    background: rgba(167, 139, 250, 0.16);
    border-color: rgba(167, 139, 250, 0.35);
  }

  .btn-chapter-read-toggle.is-read {
    color: #34d399;
    background: rgba(52, 211, 153, 0.1);
    border-color: rgba(52, 211, 153, 0.3);
  }

  .floating-selection-bar {
    position: fixed;
    left: 50%;
    transform: translateX(-50%);
    bottom: 20px;
    z-index: 60;
    width: min(780px, calc(100vw - 24px));
    background: rgba(13, 15, 28, 0.97);
    border: 1px solid rgba(167, 139, 250, 0.45);
    border-radius: 16px;
    padding: 12px 14px;
    box-shadow: 0 18px 42px rgba(0, 0, 0, 0.65);
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .floating-sel-summary {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }

  .floating-sel-count {
    font-size: 0.86rem;
    font-weight: 800;
    color: #f3e8ff;
  }

  .btn-floating-close {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    border-radius: 8px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(255, 255, 255, 0.05);
    color: #cbd5e1;
    cursor: pointer;
  }

  .floating-sel-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }

  .btn-sel-action {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 8px 12px;
    border-radius: 10px;
    border: 1px solid rgba(167, 139, 250, 0.3);
    background: rgba(167, 139, 250, 0.14);
    color: #f1f5f9;
    font-size: 0.8rem;
    font-weight: 700;
    cursor: pointer;
    transition: background-color 0.12s ease, border-color 0.12s ease;
    background: rgba(167, 139, 250, 0.28);
  }

  .btn-sel-action:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  .btn-sel-action.is-read {
    border-color: rgba(52, 211, 153, 0.4);
    background: rgba(52, 211, 153, 0.14);
    color: #a7f3d0;
  }

  .btn-sel-action.is-danger {
    border-color: rgba(248, 113, 113, 0.4);
    background: rgba(239, 68, 68, 0.14);
    color: #fecaca;
  }

  @media (max-width: 900px) {
    .floating-selection-bar {
      bottom: calc(68px + env(safe-area-inset-bottom, 0px) + 12px);
    }
  }

  .btn-toolbar.download-batch-btn.is-busy {
    color: #fbbf24;
    background: rgba(251, 191, 36, 0.14);
    border-color: rgba(251, 191, 36, 0.35);
    cursor: pointer;
  }

  .btn-toolbar.download-batch-btn.is-busy:hover {
    color: #f87171;
    background: rgba(239, 68, 68, 0.16);
    border-color: rgba(239, 68, 68, 0.45);
  }

  .batch-cancel-x {
    display: none;
    margin-left: 2px;
  }

  .btn-toolbar.download-batch-btn.is-busy:hover .batch-spinner {
    display: none;
  }

  .btn-toolbar.download-batch-btn.is-busy:hover .batch-cancel-x {
    display: inline-block;
  }

  /* Chapter Cards */
  .chapter-list-wrap {
    display: flex;
    flex-direction: column;
    gap: 6px;
    box-sizing: border-box;
  }

  .chapter-card {
    min-height: 54px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 14px;
    box-sizing: border-box;
    contain: layout style paint;
    background: rgba(14, 16, 26, 0.6);
    border: 1px solid rgba(181, 154, 245, 0.1);
    border-radius: 12px;
    transition: background-color 0.12s ease, border-color 0.12s ease;
  }

  .chapter-list-wrap.is-virtualized .chapter-card {
    height: 74px;
    min-height: 74px;
    max-height: 74px;
    overflow: hidden;
  }

  .chapter-card:hover {
    background: rgba(22, 25, 40, 0.8);
    border-color: rgba(167, 139, 250, 0.25);
  }

  .chapter-card.is-read {
    opacity: 0.72;
    background: rgba(10, 11, 18, 0.4);
  }

  .chapter-card-link {
    flex: 1;
    display: flex;
    align-items: center;
    gap: 12px;
    text-decoration: none;
    min-width: 0;
  }

  .chapter-number-badge {
    min-width: 44px;
    max-width: 112px;
    height: 34px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 0.85rem;
    font-weight: 800;
    color: #a78bfa;
    background: rgba(167, 139, 250, 0.12);
    border-radius: 8px;
    padding: 0 8px;
    flex-shrink: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .chapter-info-col {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  .chapter-name-line {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: nowrap;
    min-width: 0;
  }

  .chapter-label {
    font-size: 0.92rem;
    font-weight: 600;
    color: #f1f5f9;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
  }

  .badge-new-pill {
    font-size: 0.68rem;
    font-weight: 800;
    color: #10b981;
    background: rgba(16, 185, 129, 0.14);
    border: 1px solid rgba(16, 185, 129, 0.3);
    padding: 1px 6px;
    border-radius: 999px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    flex-shrink: 0;
  }

  .badge-read-pill {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    font-size: 0.68rem;
    font-weight: 700;
    color: #34d399;
    background: rgba(52, 211, 153, 0.14);
    border: 1px solid rgba(52, 211, 153, 0.35);
    padding: 1px 6px;
    border-radius: 999px;
    flex-shrink: 0;
  }

  .chapter-sub-title {
    font-size: 0.78rem;
    color: rgba(226, 232, 240, 0.55);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .chapter-actions-col {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
    margin-left: 8px;
  }

  .chapter-card-meta {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 0.74rem;
    color: rgba(226, 232, 240, 0.55);
    margin-top: 2px;
    white-space: nowrap;
    overflow: hidden;
  }

  .chapter-meta-views {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: #c4b5fd;
    font-weight: 600;
  }

  .chapter-meta-date {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: rgba(226, 232, 240, 0.5);
  }

  .meta-dot {
    color: rgba(181, 154, 245, 0.35);
  }

  .btn-chapter-download {
    min-width: 34px;
    height: 34px;
    padding: 0 6px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(181, 154, 245, 0.12);
    border-radius: 8px;
    color: rgba(226, 232, 240, 0.6);
    cursor: pointer;
    transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
    box-sizing: border-box;
  }

  .btn-chapter-download:hover {
    color: #ffffff;
    background: rgba(167, 139, 250, 0.16);
    border-color: rgba(167, 139, 250, 0.3);
  }

  .btn-chapter-download.is-downloaded {
    color: #34d399;
    border-color: rgba(52, 211, 153, 0.3);
    background: rgba(52, 211, 153, 0.1);
  }

  .btn-chapter-download.is-downloaded:hover {
    color: #f87171;
    border-color: rgba(239, 68, 68, 0.35);
    background: rgba(239, 68, 68, 0.12);
  }

  .btn-chapter-download.is-downloading {
    min-width: 62px;
    width: auto;
    color: #fbbf24;
    background: rgba(251, 191, 36, 0.12);
    border-color: rgba(251, 191, 36, 0.35);
    padding: 0 8px;
  }

  .btn-chapter-download.is-downloading:hover {
    color: #f87171;
    background: rgba(239, 68, 68, 0.16);
    border-color: rgba(239, 68, 68, 0.45);
  }

  .download-active-wrap {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 0.74rem;
    font-weight: 700;
  }

  .btn-chapter-download .icon-cancel-hover {
    display: none;
  }

  .btn-chapter-download.is-downloading:hover .icon-loading {
    display: none;
  }

  .btn-chapter-download.is-downloading:hover .icon-cancel-hover {
    display: inline-block;
  }

  .btn-chapter-read-icon {
    width: 34px;
    height: 34px;
    display: flex;
    align-items: center;
    justify-content: center;
    background: rgba(167, 139, 250, 0.1);
    border: 1px solid rgba(167, 139, 250, 0.2);
    border-radius: 8px;
    color: #c4b5fd;
    text-decoration: none;
    transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
  }

  .btn-chapter-read-icon:hover {
    background: rgba(167, 139, 250, 0.25);
    color: #ffffff;
  }

  .chapter-empty-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 12px;
    padding: 40px 20px;
    background: rgba(14, 16, 26, 0.4);
    border-radius: 12px;
    color: rgba(226, 232, 240, 0.6);
    text-align: center;
  }

  :global(.empty-icon) {
    color: rgba(181, 154, 245, 0.3);
  }

  /* ========================================================================= */
  /* RESPONSIVE DESIGN: TABLET & MOBILE REORGANIZATION */
  /* ========================================================================= */

  @media (max-width: 991px) {
    .work-synopsis-card {
      padding: 13px 15px;
      border-radius: 10px;
      margin-top: 4px;
    }

    .synopsis-paragraph {
      font-size: 0.93rem;
      line-height: 1.6;
    }

    .editorial-tags-wrap {
      gap: 8px;
    }

    .specs-unified-panel {
      display: flex;
      flex-direction: column;
      gap: 14px;
      padding: 14px;
    }

    .specs-subpanel {
      padding: 16px 16px;
      height: auto;
    }

    #subpanel-info {
      order: 1;
    }

    #subpanel-credits {
      order: 2;
    }

    #subpanel-genres {
      order: 3;
    }

    #subpanel-aliases {
      order: 4;
    }
  }

  @media (max-width: 768px) {
    .work-page-root {
      padding-top: 0.5rem;
    }

    /* Transform Hero to Single Vertical Flow */
    .work-hero-section {
      grid-template-columns: 1fr;
      gap: 18px;
      margin-bottom: 22px;
      text-align: center;
    }

    .work-cover-column {
      position: static;
      align-items: center;
      max-width: 100%;
      margin: 0 auto;
    }

    /* Centered, proportional cover on mobile */
    .work-cover-wrapper {
      width: 160px;
      height: 224px;
      aspect-ratio: auto;
      margin: 0 auto;
    }

    /* Integrated Indicators below cover on mobile */
    .cover-indicators-group {
      width: 100%;
      max-width: 260px;
      margin: 8px auto 0;
      gap: 6px;
      align-items: stretch;
    }

    .indicator-badge {
      min-height: 30px;
      font-size: 0.77rem;
      padding: 4px 6px;
      border-radius: 7px;
    }

    /* Hero actions on mobile: full width, comfortable touch targets >= 44px */
    .work-hero-actions {
      flex-direction: column;
      align-items: stretch;
      gap: 10px;
      margin: 12px 0 14px;
    }

    .actions-buttons-cluster {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 8px;
      width: 100%;
    }

    .btn-action-control {
      min-height: 48px;
      height: 48px;
      padding: 0 4px;
      font-size: 0.74rem;
      gap: 4px;
      flex-direction: column;
    }

    .btn-action-control :global(svg) {
      width: 18px;
      height: 18px;
    }

    .btn-text-desktop {
      display: block;
      font-size: 0.7rem;
    }

    .library-dropdown-wrap {
      width: 100%;
      max-width: 100%;
      min-width: 100%;
    }

    .library-select-hero {
      height: 46px;
      min-height: 46px;
      font-size: 0.9rem;
    }

    /* Center title, metrics on mobile */
    .work-title {
      font-size: 1.55rem;
      line-height: 1.25;
      text-align: center;
    }

    .work-metrics-inline {
      justify-content: center;
    }

    /* Chapter Header adjustments */
    .chapters-header {
      flex-direction: column;
      align-items: stretch;
      gap: 12px;
    }

    .btn-read-primary {
      width: 100%;
      justify-content: center;
    }

    /* Chapter list adjustments */
    .chapters-toolbar {
      flex-direction: column;
    }

    .toolbar-buttons {
      width: 100%;
    }

    .toolbar-buttons .btn-toolbar {
      flex: 1;
      justify-content: center;
    }

    .chapter-card {
      padding: 8px 10px;
    }

    .chapter-list-wrap.is-virtualized .chapter-card {
      height: 76px;
      min-height: 76px;
      max-height: 76px;
    }
  }

  @media (max-width: 380px) {
    .work-cover-wrapper {
      width: 140px;
      height: 196px;
    }

    .work-title {
      font-size: 1.35rem;
    }

    .actions-buttons-cluster {
      grid-template-columns: repeat(2, 1fr);
    }
  }

  .work-staff-shortcuts {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin-top: 10px;
  }

  .staff-shortcut-link {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 11px;
    border-radius: 999px;
    font-size: 0.78rem;
    font-weight: 600;
    color: var(--text-muted, #cbd5e1);
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.12);
    text-decoration: none;
    transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
  }

  .staff-shortcut-link:hover {
    color: #fff;
    background: rgba(255, 255, 255, 0.1);
    border-color: rgba(255, 255, 255, 0.24);
  }

  .staff-shortcut-link.has-open-tickets {
    color: #fde68a;
    background: rgba(245, 158, 11, 0.14);
    border-color: rgba(245, 158, 11, 0.35);
  }

  .staff-shortcut-link.has-open-tickets:hover {
    color: #fef3c7;
    background: rgba(245, 158, 11, 0.22);
    border-color: rgba(245, 158, 11, 0.55);
  }
</style>
