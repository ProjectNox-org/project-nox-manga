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
  import { onMount, onDestroy } from 'svelte';
  import { purgeMediaFromClientCache } from '$lib/client/sw-purge';

  let {
    page,
    onSeen,
    eager = false,
    activeWindow = undefined,
    deferDirectSrc = false,
    mediaBaseUrl = '',
    ultraLowNetWidth = 0,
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
    ultraLowNetWidth?: number;
    isFirstPriority?: boolean;
    onImgStart?: (mediaId: string, position: number) => void;
    onImgLoad?: (mediaId: string, position: number, img: HTMLImageElement) => void;
    onImgError?: (mediaId: string, position: number) => void;
  } = $props();

  let root: HTMLDivElement;
  let loaded = false;
  let visibleNow = false;
  let near = $state(false);
  let broken = $state(false);
  let ignoreBlob = $state(false);
  let retry = $state(0);
  let measuredWidth = $state(0);
  let measuredHeight = $state(0);

  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const effectiveWidth = $derived(page.width || measuredWidth || 0);
  const effectiveHeight = $derived(page.height || measuredHeight || 0);
  const rawUrl = $derived(`${mediaBaseUrl}/media/${page.media_id}`);
  const imageSrc = $derived(
    !ignoreBlob && page.blobUrl
      ? page.blobUrl
      : ultraLowNetWidth > 0 && retry === 0
        ? `${rawUrl}?v=4&w=${ultraLowNetWidth}`
        : rawUrl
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
      loaded = true;
      broken = false;
      if (node.naturalWidth > 0 && node.naturalHeight > 0) {
        if (!page.width) measuredWidth = node.naturalWidth;
        if (!page.height) measuredHeight = node.naturalHeight;
      }
      onImgLoad?.(page.media_id, page.position, node);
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

    return {
      update(newRetry: number) {
        if (!loaded && !broken && newRetry > 0) {
          const canonical = !ignoreBlob && page.blobUrl ? page.blobUrl : `${mediaBaseUrl}/media/${page.media_id}`;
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
    />{/if}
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
