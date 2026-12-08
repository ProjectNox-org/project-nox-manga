<script module lang="ts">
  import { getAdaptiveBudget } from '$lib/perf-tier';

  type ObserverCallback = (entry: IntersectionObserverEntry) => void;

  const preloadCallbacks = new WeakMap<Element, ObserverCallback>();
  const visibleCallbacks = new WeakMap<Element, ObserverCallback>();

  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- non-reactive internal observer map
  const sharedPreloadObservers = new Map<string, IntersectionObserver>();
  let sharedVisibleObserver: IntersectionObserver | null = null;

  function getSharedPreloadObserver(): IntersectionObserver | null {
    if (typeof window === 'undefined' || typeof IntersectionObserver === 'undefined') return null;
    const rootMargin = getAdaptiveBudget().readerPreloadRootMargin;
    let obs = sharedPreloadObservers.get(rootMargin);
    if (!obs) {
      obs = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const cb = preloadCallbacks.get(entry.target);
            if (cb) cb(entry);
          }
        },
        { rootMargin }
      );
      sharedPreloadObservers.set(rootMargin, obs);
    }
    return obs;
  }

  function getSharedVisibleObserver(): IntersectionObserver | null {
    if (typeof window === 'undefined' || typeof IntersectionObserver === 'undefined') return null;
    if (!sharedVisibleObserver) {
      sharedVisibleObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const cb = visibleCallbacks.get(entry.target);
            if (cb) cb(entry);
          }
        },
        { rootMargin: '0px', threshold: [0.05, 0.25, 0.5] }
      );
    }
    return sharedVisibleObserver;
  }
</script>

<script lang="ts">
  import { onMount, onDestroy, untrack } from 'svelte';
  import { purgeMediaFromClientCache } from '$lib/client/sw-purge';
  import { resolveReaderMediaUrl } from '$lib/reader-media';

  let {
    page,
    onSeen,
    eager = false,
    activeWindow = undefined,
    deferDirectSrc = false,
    mediaBaseUrl = '',
    variantWidth = 0,
    allowHdUpgrade = true,
    isFirstPriority = false,
    onImgStart = undefined,
    onImgLoad = undefined,
    onImgError = undefined
  }: {
    page: { position: number; media_id: string; width: number; height: number; blobUrl?: string };
    onSeen: (page: number, visible: boolean) => void;
    eager?: boolean;
    activeWindow?: boolean;
    deferDirectSrc?: boolean;
    mediaBaseUrl?: string;
    variantWidth?: number;
    allowHdUpgrade?: boolean;
    isFirstPriority?: boolean;
    onImgStart?: (mediaId: string, position: number) => void;
    onImgLoad?: (
      mediaId: string,
      position: number,
      img: HTMLImageElement,
      timing?: { transferSize: number; durationMs: number; loadedSrc: string }
    ) => void;
    onImgError?: (mediaId: string, position: number) => void;
  } = $props();

  let root: HTMLDivElement;
  let loaded = $state(false);
  let visibleNow = false;
  let near = $state(false);
  let broken = $state(false);
  let ignoreBlob = $state(false);
  let forceOriginal = $state(false);
  let retry = $state(0);
  let measuredWidth = $state(0);
  let measuredHeight = $state(0);
  // Lock page-specific variantWidth once first loaded so adaptive shifts never re-fetch an already-loaded page
  let lockedVariantWidth = $state<number>(untrack(() => Number(variantWidth || 0)));

  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const effectiveWidth = $derived(page.width || measuredWidth || 0);
  const effectiveHeight = $derived(page.height || measuredHeight || 0);
  const activeVariantWidth = $derived(
    forceOriginal || retry > 0 ? 0 : loaded ? lockedVariantWidth : Number(variantWidth || 0)
  );
  const rawUrl = $derived(resolveReaderMediaUrl(mediaBaseUrl, page.media_id, 0));
  const imageSrc = $derived(
    activeVariantWidth > 0 && !ignoreBlob && !page.blobUrl
      ? resolveReaderMediaUrl(mediaBaseUrl, page.media_id, activeVariantWidth)
      : !ignoreBlob && page.blobUrl ? page.blobUrl : `${mediaBaseUrl}/media/${page.media_id}`
  );
  const inRenderWindow = $derived(
    activeWindow !== undefined ? Boolean(eager || activeWindow) : Boolean(eager || near)
  );
  const canRenderImg = $derived(
    inRenderWindow && !broken && (!deferDirectSrc || Boolean(!ignoreBlob && page.blobUrl) || ignoreBlob)
  );

  onMount(() => {
    const pObs = getSharedPreloadObserver();
    const vObs = getSharedVisibleObserver();

    if (pObs && root) {
      // Keep observing so far-offscreen (>2400px & outside activeWindow) pages unmount cleanly
      preloadCallbacks.set(root, (entry) => {
        near = entry.isIntersecting;
      });
      pObs.observe(root);
    } else {
      near = true;
    }

    if (vObs && root) {
      visibleCallbacks.set(root, (entry) => {
        visibleNow = entry.isIntersecting;
        onSeen(page.position, visibleNow);
      });
      vObs.observe(root);
    }
  });

  onDestroy(() => {
    if (retryTimer) clearTimeout(retryTimer);
    if (root) {
      preloadCallbacks.delete(root);
      visibleCallbacks.delete(root);
      for (const obs of sharedPreloadObservers.values()) {
        obs.unobserve(root);
      }
      sharedVisibleObserver?.unobserve(root);
    }
  });

  function setupPageImg(node: HTMLImageElement, _currentRetry?: number) {
    loaded = false;
    const handleLoad = () => {
      if (!loaded) {
        lockedVariantWidth = forceOriginal || retry > 0 ? 0 : Number(variantWidth || 0);
      }
      loaded = true;
      broken = false;
      if (node.naturalWidth > 0 && node.naturalHeight > 0) {
        if (!page.width) measuredWidth = node.naturalWidth;
        if (!page.height) measuredHeight = node.naturalHeight;
      }
      let timing: { transferSize: number; durationMs: number; loadedSrc: string } | undefined;
      try {
        const srcUrl = node.currentSrc || node.src || '';
        const perfEntry = performance.getEntriesByName(srcUrl).at(-1) as PerformanceResourceTiming | undefined;
        if (perfEntry && perfEntry.duration > 0) {
          const transfer = Number(perfEntry.transferSize || perfEntry.encodedBodySize || 0);
          timing = { transferSize: transfer, durationMs: perfEntry.duration, loadedSrc: srcUrl };
        }
      } catch {
        /* ignore performance timing error */
      }
      onImgLoad?.(page.media_id, page.position, node, timing);
      onSeen(page.position, visibleNow);
    };
    const handleError = () => {
      if (retry < 2) {
        if (retryTimer) clearTimeout(retryTimer);
        retryTimer = setTimeout(() => {
          retry++;
        }, 400 * (retry + 1));
      } else {
        loaded = false;
        broken = true;
        purgeMediaFromClientCache(page.media_id);
        onImgError?.(page.media_id, page.position);
        onSeen(page.position, false);
      }
    };

    node.addEventListener('load', handleLoad);
    node.addEventListener('error', handleError);
    if (node.complete && node.naturalWidth > 0) {
      handleLoad();
    } else {
      onImgStart?.(page.media_id, page.position);
    }

      const canonical = !ignoreBlob && page.blobUrl ? page.blobUrl : rawUrl;
      return {
        update(newRetry: number) {
          if (!loaded && !broken && newRetry > 0) {
            node.src = '';
            node.src = canonical;
          }
        },
        destroy() {
          loaded = false;
          node.removeEventListener('load', handleLoad);
          node.removeEventListener('error', handleError);
        }
      };
    }
</script>

<div
  bind:this={root}
  id="pagina-{page.position}"
  class="reader-page"
  class:in-render-window={inRenderWindow}
  ondblclick={() => {
    if (allowHdUpgrade && activeVariantWidth > 0 && !forceOriginal && !broken) {
      loaded = false;
      forceOriginal = true;
    }
  }}
  style="aspect-ratio:{effectiveWidth && effectiveHeight ? `${effectiveWidth}/${effectiveHeight}` : '2/3'};{effectiveWidth && effectiveHeight ? '' : ' min-height: 350px;'}"
>
  {#if canRenderImg}<img
      use:setupPageImg={retry}
      src={imageSrc}
      alt="Página {page.position}"
      width={effectiveWidth || 800}
      height={effectiveHeight || 1200}
      decoding="async"
      fetchpriority={isFirstPriority ? 'high' : 'auto'}
    />
    {#if allowHdUpgrade && activeVariantWidth > 0 && loaded && !forceOriginal && !broken}
      <button
        type="button"
        class="page-hd-pill"
        title="Carregar esta página em resolução original"
        aria-label="Carregar página {page.position} em HD"
        onclick={(e) => {
          e.stopPropagation();
          loaded = false;
          forceOriginal = true;
        }}
      >
        HD
      </button>
    {/if}{/if}
  {#if broken}<div class="page-retry">
      <p>Não foi possível carregar a página {page.position}.</p>
      <button
        class="button secondary"
        onclick={(e) => {
          e.stopPropagation();
          ignoreBlob = true;
          loaded = false;
          retry++;
          broken = false;
        }}>Tentar novamente</button
      >
    </div>{:else if !canRenderImg}<span class="page-placeholder">{page.position}</span>{/if}
</div>

<style>
  .reader-page {
    width: 100%;
    position: relative;
    background: #121217;
    contain: layout style paint;
  }
  :global(.webtoon-stack) .reader-page:not(.in-render-window) {
    content-visibility: auto;
    contain-intrinsic-size: auto 1200px;
  }
  .reader-page img {
    width: 100%;
    height: auto;
    display: block;
  }
  .page-hd-pill {
    position: absolute;
    right: 8px;
    bottom: 8px;
    padding: 2px 7px;
    border-radius: 6px;
    border: 1px solid rgba(255, 255, 255, 0.22);
    background: rgba(8, 10, 16, 0.72);
    color: #e2e8f0;
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.04em;
    cursor: pointer;
    opacity: 0.55;
    transition: opacity 0.15s ease;
    z-index: 2;
  }
  .page-hd-pill:hover,
  .page-hd-pill:focus-visible {
    opacity: 1;
  }
  .page-placeholder {
    position: absolute;
    top: 40px;
    left: 50%;
    transform: translateX(-50%);
    color: #68616f;
    font-size: 12px;
  }
  .page-retry {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-direction: column;
    padding: 20px;
    text-align: center;
    font-size: 13px;
  }
</style>
