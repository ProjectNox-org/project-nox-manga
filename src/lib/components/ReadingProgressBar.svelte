<script lang="ts">
  import { onDestroy } from 'svelte';
  import type {
    PagedDirection,
    ProgressDisplay,
    ProgressPosition,
    ReadingMode
  } from '$lib/reader-settings';

  let {
    mode = 'webtoon',
    pagedDirection = 'ltr',
    currentPage = 1,
    totalPages = 1,
    position = 'off',
    display = 'percent',
    uiVisible = true,
    onPageJump = (_page: number, _opts?: { fromSeek?: boolean }) => {}
  }: {
    mode?: ReadingMode;
    pagedDirection?: PagedDirection;
    currentPage?: number;
    totalPages?: number;
    position?: ProgressPosition;
    display?: ProgressDisplay;
    uiVisible?: boolean;
    onPageJump?: (page: number, opts?: { fromSeek?: boolean }) => void;
  } = $props();

  let scrollPercent = $state(100);
  let dragPage = $state<number | null>(null);
  let isDragging = $state(false);
  let isHovered = $state(false);
  let isPastPages = $state(false);
  let rafId: number | null = null;
  let railElement: HTMLElement | undefined = $state();

  let cachedStackTop = 56;
  let cachedStackHeight = 0;
  let cachedDocMaxScroll = 1;
  let cachedViewportHeight = 0;
  let stackEl: HTMLElement | null = null;

  const isVertical = $derived(position === 'left' || position === 'right');
  const isRtlHorizontal = $derived(
    mode === 'paginated' && pagedDirection === 'rtl' && (position === 'top' || position === 'bottom')
  );
  const fillRatio = $derived(Math.max(0, Math.min(1, scrollPercent / 100)));
  const shownPage = $derived(
    isDragging && dragPage !== null ? dragPage : Math.max(1, Math.min(Math.max(1, totalPages), currentPage))
  );

  function computePagePercent(page: number, total: number): number {
    const safeTotal = Math.max(1, Math.trunc(total) || 1);
    if (safeTotal === 1) return 100;
    const clampedPage = Math.max(1, Math.min(safeTotal, Math.trunc(page) || 1));
    return Math.max(1, Math.min(100, Math.round((clampedPage / safeTotal) * 100)));
  }

  function measureGeometry() {
    if (typeof window === 'undefined') return;
    cachedViewportHeight = window.innerHeight || 0;
    stackEl = document.querySelector('.webtoon-stack') as HTMLElement | null;
    if (stackEl) {
      const rect = stackEl.getBoundingClientRect();
      cachedStackTop = rect.top + (window.scrollY || document.documentElement.scrollTop || 0);
      cachedStackHeight = stackEl.offsetHeight;
    } else {
      cachedStackTop = 0;
      cachedStackHeight = 0;
      const doc = document.documentElement;
      const body = document.body;
      const scrollHeight = Math.max(doc.scrollHeight, body?.scrollHeight || 0);
      cachedDocMaxScroll = Math.max(1, scrollHeight - cachedViewportHeight);
    }
  }

  function getCachedScrollBounds() {
    if (typeof window === 'undefined') {
      return { stackTop: 56, maxScroll: 1, stackHeight: 0, viewportHeight: 0 };
    }
    if (stackEl) {
      return {
        stackTop: cachedStackTop,
        maxScroll: Math.max(1, cachedStackHeight - cachedViewportHeight),
        stackHeight: cachedStackHeight,
        viewportHeight: cachedViewportHeight
      };
    }
    return {
      stackTop: 0,
      maxScroll: Math.max(1, cachedDocMaxScroll),
      stackHeight: 0,
      viewportHeight: cachedViewportHeight
    };
  }

  function calculateProgress() {
    if (typeof window === 'undefined' || position === 'off' || isDragging) return;
    const safeTotal = Math.max(1, totalPages);
    if (safeTotal === 1) {
      scrollPercent = 100;
      return;
    }
    if (mode === 'paginated') {
      scrollPercent = computePagePercent(currentPage, safeTotal);
      return;
    }

    const { stackTop, maxScroll, stackHeight, viewportHeight } = getCachedScrollBounds();
    if (stackHeight > 0 && stackHeight <= viewportHeight) {
      scrollPercent = computePagePercent(currentPage, safeTotal);
      return;
    }

    const currentScroll = (window.scrollY || document.documentElement.scrollTop || 0) - stackTop;
    if (maxScroll > 1 && currentScroll >= maxScroll - 2) {
      scrollPercent = 100;
    } else {
      scrollPercent = computePagePercent(currentPage, safeTotal);
    }

    // Geometric hysteresis for isPastPages: prevents indicator flicker on short chapters or resize jumps.
    if (stackEl && cachedViewportHeight > 0) {
      const scrollY = window.scrollY || document.documentElement.scrollTop || 0;
      const stackBottom = cachedStackTop + cachedStackHeight - scrollY;
      if (scrollY <= 40) {
        isPastPages = false;
      } else if (!isPastPages && stackBottom <= cachedViewportHeight * 0.42 && currentPage >= safeTotal) {
        isPastPages = true;
      } else if (isPastPages && stackBottom >= cachedViewportHeight * 0.58) {
        isPastPages = false;
      }
    } else {
      isPastPages = false;
    }
  }

  function handleScroll() {
    if (rafId || position === 'off' || isDragging) return;
    rafId = requestAnimationFrame(() => {
      calculateProgress();
      rafId = null;
    });
  }

  function jumpToPageRatio(ratio: number) {
    const clampedRatio = Math.max(0, Math.min(1, ratio));
    const safeTotal = Math.max(1, totalPages);
    const targetPage =
      safeTotal === 1
        ? 1
        : Math.max(1, Math.min(safeTotal, Math.round(clampedRatio * (safeTotal - 1)) + 1));
    scrollPercent = computePagePercent(targetPage, safeTotal);
    dragPage = targetPage;

    if (mode === 'webtoon') {
      const { stackTop, maxScroll, stackHeight, viewportHeight } = getCachedScrollBounds();
      if (stackHeight === 0 || stackHeight > viewportHeight) {
        const targetScroll = Math.max(0, Math.round(stackTop + clampedRatio * maxScroll));
        window.scrollTo(0, targetScroll);
      }
    }

    onPageJump(targetPage, { fromSeek: true });
  }

  function seekToEvent(e: PointerEvent, rail: HTMLElement) {
    const rect = rail.getBoundingClientRect();
    let ratio: number;
    if (position === 'left' || position === 'right') {
      ratio = (e.clientY - rect.top) / Math.max(1, rect.height);
    } else {
      ratio = (e.clientX - rect.left) / Math.max(1, rect.width);
      if (isRtlHorizontal) {
        ratio = 1 - ratio;
      }
    }
    jumpToPageRatio(ratio);
  }

  function handlePointerDown(e: PointerEvent) {
    e.stopPropagation();
    if (position === 'off' || e.button !== 0) return;
    const rail = e.currentTarget as HTMLElement;
    try {
      rail.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic events without active pointerId
    }
    isDragging = true;
    seekToEvent(e, rail);
  }

  function handlePointerMove(e: PointerEvent) {
    if (!isDragging) return;
    e.preventDefault();
    e.stopPropagation();
    const rail = e.currentTarget as HTMLElement;
    seekToEvent(e, rail);
  }

  function handlePointerUp(e: PointerEvent) {
    e.stopPropagation();
    if (!isDragging) return;
    isDragging = false;
    dragPage = null;
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {
      // ignore if capture already released
    }
  }

  function handlePointerCancel(e: PointerEvent) {
    e.stopPropagation();
    if (!isDragging) return;
    isDragging = false;
    dragPage = null;
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {
      // ignore if capture already released
    }
  }

  function handleRailKeydown(e: KeyboardEvent) {
    if (position === 'off') return;
    const safeTotal = Math.max(1, totalPages);
    let nextPage: number | null = null;

    if (e.key === 'Home') {
      nextPage = 1;
    } else if (e.key === 'End') {
      nextPage = safeTotal;
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      const delta = e.key === 'ArrowRight' && isRtlHorizontal ? -1 : 1;
      nextPage = Math.max(1, Math.min(safeTotal, currentPage + delta));
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      const delta = e.key === 'ArrowLeft' && isRtlHorizontal ? 1 : -1;
      nextPage = Math.max(1, Math.min(safeTotal, currentPage + delta));
    }

    if (nextPage === null) return;
    e.preventDefault();
    e.stopPropagation();
    scrollPercent = computePagePercent(nextPage, safeTotal);
    if (mode === 'webtoon') {
      const el = document.getElementById(`pagina-${nextPage}`);
      if (el) {
        const y = el.getBoundingClientRect().top + window.scrollY - 64;
        window.scrollTo(0, Math.max(0, y));
      } else {
        const ratio = safeTotal > 1 ? (nextPage - 1) / (safeTotal - 1) : 0;
        const { stackTop, maxScroll, stackHeight, viewportHeight } = getCachedScrollBounds();
        if (stackHeight === 0 || stackHeight > viewportHeight) {
          window.scrollTo(0, Math.max(0, Math.round(stackTop + ratio * maxScroll)));
        }
      }
    }
    onPageJump(nextPage, { fromSeek: true });
  }

  // Reactively reattach/detach scroll, resize & observers whenever position or mode changes
  $effect(() => {
    const activePos = position;
    const activeMode = mode;
    if (typeof window === 'undefined' || activePos === 'off') {
      isPastPages = false;
      return;
    }

    measureGeometry();
    calculateProgress();

    let resizeObs: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObs = new ResizeObserver(() => {
        measureGeometry();
        calculateProgress();
      });
      if (stackEl) {
        resizeObs.observe(stackEl);
      } else {
        resizeObs.observe(document.documentElement);
      }
    }

    const handleResize = () => {
      measureGeometry();
      handleScroll();
    };

    window.addEventListener('scroll', handleScroll, { passive: true });
    window.addEventListener('resize', handleResize, { passive: true });

    return () => {
      window.removeEventListener('scroll', handleScroll);
      window.removeEventListener('resize', handleResize);
      resizeObs?.disconnect();
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      void activeMode;
    };
  });

  // Keep percentage synced when currentPage or totalPages changes without forcing reflow
  $effect(() => {
    if (position === 'off' || isDragging) return;
    calculateProgress();
  });

  onDestroy(() => {
    if (rafId !== null) cancelAnimationFrame(rafId);
  });
</script>

{#if position !== 'off'}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <aside
    class="nox-progress-system pos-{position}"
    class:is-active-dragging={isDragging}
    class:is-hovered={isHovered}
    class:is-past-pages={isPastPages}
    class:is-rtl={isRtlHorizontal}
    class:header-visible={uiVisible}
    role="region"
    aria-label="Progresso de leitura e navegação"
    onclick={(e) => e.stopPropagation()}
    onmouseenter={() => (isHovered = true)}
    onmouseleave={() => (isHovered = false)}
  >
    <div
      bind:this={railElement}
      class="nox-progress-rail"
      role="slider"
      tabindex="0"
      aria-valuenow={scrollPercent}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuetext="Página {shownPage} de {totalPages} ({scrollPercent}%)"
      aria-label="Navegar pelo capítulo"
      onclick={(e) => e.stopPropagation()}
      onpointerdown={handlePointerDown}
      onpointermove={handlePointerMove}
      onpointerup={handlePointerUp}
      onpointercancel={handlePointerCancel}
      onkeydown={handleRailKeydown}
    >
      <div class="rail-bed"></div>

      <div
        class="rail-fill"
        style={isVertical
          ? `transform: translateX(-50%) scaleY(${fillRatio});`
          : `transform: translateY(-50%) scaleX(${fillRatio});`}
      ></div>

      <span
        class="rail-bead"
        class:bead-active={isDragging || isHovered}
        style={isVertical
          ? `top: ${scrollPercent}%;`
          : isRtlHorizontal
            ? `right: ${scrollPercent}%;`
            : `left: ${scrollPercent}%;`}
      ></span>
    </div>

    {#if display !== 'none'}
      <div
        class="nox-progress-pill"
        aria-live={isDragging ? 'polite' : 'off'}
      >
        {#if display === 'percent'}
          <span class="pill-value">{scrollPercent}%</span>
        {:else if display === 'pages'}
          <span class="pill-value">{shownPage} / {totalPages}</span>
        {:else}
          <span class="pill-value">{shownPage}/{totalPages} · {scrollPercent}%</span>
        {/if}
      </div>
    {/if}
  </aside>
{/if}

<style>
  .nox-progress-system {
    position: fixed;
    z-index: 60;
    pointer-events: auto;
    user-select: none;
    -webkit-user-select: none;
    touch-action: none;
    transition: opacity 0.2s ease, transform 0.2s ease, top 0.24s ease;
  }

  .nox-progress-system.is-past-pages {
    opacity: 0 !important;
    pointer-events: none !important;
  }

  .nox-progress-system.pos-bottom.is-past-pages {
    transform: translateX(-50%) translateY(20px) !important;
  }

  .nox-progress-system.pos-top.is-past-pages {
    transform: translateX(-50%) translateY(-20px) !important;
  }

  .nox-progress-system.pos-left.is-past-pages {
    transform: translateY(-50%) translateX(-20px) !important;
  }

  .nox-progress-system.pos-right.is-past-pages {
    transform: translateY(-50%) translateX(20px) !important;
  }

  /* --------------------------------------------------------------------------
     HORIZONTAL POSITIONS: TOP & BOTTOM (Komikku-inspired minimal rail)
     -------------------------------------------------------------------------- */
  .nox-progress-system.pos-bottom,
  .nox-progress-system.pos-top {
    left: 50%;
    transform: translateX(-50%);
    width: min(calc(100vw - 36px), 760px);
    height: 22px;
    display: flex;
    flex-direction: column;
    justify-content: center;
    align-items: center;
  }

  .nox-progress-system.pos-bottom {
    bottom: calc(env(safe-area-inset-bottom, 0px) + 10px);
  }

  .nox-progress-system.pos-top {
    top: calc(env(safe-area-inset-top, 0px) + 10px);
  }

  .nox-progress-system.pos-top.header-visible {
    top: calc(env(safe-area-inset-top, 0px) + 66px);
  }

  .nox-progress-system.pos-bottom .nox-progress-rail,
  .nox-progress-system.pos-top .nox-progress-rail {
    position: relative;
    width: 100%;
    height: 22px;
    display: flex;
    align-items: center;
    cursor: pointer;
    touch-action: none;
    outline: none;
  }

  .nox-progress-system.pos-bottom .rail-bed,
  .nox-progress-system.pos-top .rail-bed {
    position: absolute;
    left: 0;
    right: 0;
    height: 3px;
    background: rgba(255, 255, 255, 0.16);
    border-radius: 9999px;
    transition: height 0.15s ease, background-color 0.15s ease;
  }

  .nox-progress-system.pos-bottom:hover .rail-bed,
  .nox-progress-system.pos-bottom.is-active-dragging .rail-bed,
  .nox-progress-system.pos-top:hover .rail-bed,
  .nox-progress-system.pos-top.is-active-dragging .rail-bed {
    height: 4px;
    background: rgba(255, 255, 255, 0.24);
  }

  .nox-progress-system.pos-bottom .rail-fill,
  .nox-progress-system.pos-top .rail-fill {
    position: absolute;
    top: 50%;
    left: 0;
    width: 100%;
    height: 3px;
    transform-origin: left center;
    background: #a855f7;
    border-radius: 9999px;
    pointer-events: none;
    will-change: transform;
    transition: height 0.15s ease;
  }

  .nox-progress-system.pos-bottom.is-rtl .rail-fill,
  .nox-progress-system.pos-top.is-rtl .rail-fill {
    transform-origin: right center;
  }

  .nox-progress-system.pos-bottom:hover .rail-fill,
  .nox-progress-system.pos-bottom.is-active-dragging .rail-fill,
  .nox-progress-system.pos-top:hover .rail-fill,
  .nox-progress-system.pos-top.is-active-dragging .rail-fill {
    height: 4px;
  }

  .nox-progress-system.pos-bottom .rail-bead,
  .nox-progress-system.pos-top .rail-bead {
    position: absolute;
    top: 50%;
    width: 8px;
    height: 8px;
    margin-left: -4px;
    transform: translateY(-50%);
    border-radius: 50%;
    background: #ffffff;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.55);
    pointer-events: none;
    opacity: 0.85;
    transition: transform 0.15s ease, opacity 0.15s ease;
  }

  .nox-progress-system.pos-bottom.is-rtl .rail-bead,
  .nox-progress-system.pos-top.is-rtl .rail-bead {
    margin-left: 0;
    margin-right: -4px;
  }

  .nox-progress-system.pos-bottom .rail-bead.bead-active,
  .nox-progress-system.pos-top .rail-bead.bead-active {
    opacity: 1;
    transform: translateY(-50%) scale(1.3);
  }

  .nox-progress-system.pos-bottom .nox-progress-pill {
    position: absolute;
    bottom: 24px;
    left: 50%;
    transform: translateX(-50%);
  }

  .nox-progress-system.pos-top .nox-progress-pill {
    position: absolute;
    top: 24px;
    left: 50%;
    transform: translateX(-50%);
  }

  /* --------------------------------------------------------------------------
     VERTICAL POSITIONS: LEFT & RIGHT
     -------------------------------------------------------------------------- */
  .nox-progress-system.pos-left,
  .nox-progress-system.pos-right {
    top: 50%;
    transform: translateY(-50%);
    width: 24px;
    height: min(50vh, 300px);
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .nox-progress-system.pos-left {
    left: calc(env(safe-area-inset-left, 0px) + 6px);
  }

  .nox-progress-system.pos-right {
    right: calc(env(safe-area-inset-right, 0px) + 6px);
  }

  .nox-progress-system.pos-left .nox-progress-rail,
  .nox-progress-system.pos-right .nox-progress-rail {
    position: relative;
    width: 24px;
    height: 100%;
    display: flex;
    justify-content: center;
    cursor: pointer;
    touch-action: none;
    outline: none;
  }

  .nox-progress-system.pos-left .rail-bed,
  .nox-progress-system.pos-right .rail-bed {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 3px;
    background: rgba(255, 255, 255, 0.16);
    border-radius: 9999px;
    transition: width 0.15s ease, background-color 0.15s ease;
  }

  .nox-progress-system.pos-left:hover .rail-bed,
  .nox-progress-system.pos-left.is-active-dragging .rail-bed,
  .nox-progress-system.pos-right:hover .rail-bed,
  .nox-progress-system.pos-right.is-active-dragging .rail-bed {
    width: 4px;
    background: rgba(255, 255, 255, 0.24);
  }

  .nox-progress-system.pos-left .rail-fill,
  .nox-progress-system.pos-right .rail-fill {
    position: absolute;
    top: 0;
    left: 50%;
    height: 100%;
    width: 3px;
    transform-origin: center top;
    background: #a855f7;
    border-radius: 9999px;
    pointer-events: none;
    will-change: transform;
    transition: width 0.15s ease;
  }

  .nox-progress-system.pos-left:hover .rail-fill,
  .nox-progress-system.pos-left.is-active-dragging .rail-fill,
  .nox-progress-system.pos-right:hover .rail-fill,
  .nox-progress-system.pos-right.is-active-dragging .rail-fill {
    width: 4px;
  }

  .nox-progress-system.pos-left .rail-bead,
  .nox-progress-system.pos-right .rail-bead {
    position: absolute;
    left: 50%;
    width: 8px;
    height: 8px;
    margin-top: -4px;
    transform: translateX(-50%);
    border-radius: 50%;
    background: #ffffff;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.55);
    pointer-events: none;
    opacity: 0.85;
    transition: transform 0.15s ease, opacity 0.15s ease;
  }

  .nox-progress-system.pos-left .rail-bead.bead-active,
  .nox-progress-system.pos-right .rail-bead.bead-active {
    opacity: 1;
    transform: translateX(-50%) scale(1.3);
  }

  .nox-progress-system.pos-left .nox-progress-pill {
    position: absolute;
    left: 28px;
    top: 50%;
    transform: translateY(-50%);
  }

  .nox-progress-system.pos-right .nox-progress-pill {
    position: absolute;
    right: 28px;
    top: 50%;
    transform: translateY(-50%);
  }

  .nox-progress-rail:focus-visible .rail-bed {
    outline: 2px solid #c084fc;
    outline-offset: 2px;
  }

  /* --------------------------------------------------------------------------
     PERSISTENT DISCREET PILL (NO GLOW, NO BACKDROP-FILTER, NO FLICKER)
     -------------------------------------------------------------------------- */
  .nox-progress-pill {
    display: inline-flex;
    align-items: center;
    padding: 3px 9px;
    background: rgba(12, 13, 20, 0.94);
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 9999px;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.45);
    opacity: 1;
    pointer-events: none;
    transition: opacity 0.18s ease;
    white-space: nowrap;
  }

  .pill-value {
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.02em;
    color: #f1f5f9;
    font-variant-numeric: tabular-nums;
  }

  @media (max-width: 640px) {
    .nox-progress-system.pos-bottom,
    .nox-progress-system.pos-top {
      width: min(calc(100vw - 28px), 500px);
    }

    .nox-progress-system.pos-bottom {
      bottom: calc(env(safe-area-inset-bottom, 0px) + 8px);
    }

    .nox-progress-system.pos-top.header-visible {
      top: calc(env(safe-area-inset-top, 0px) + 54px);
    }

    .nox-progress-system.pos-left {
      left: calc(env(safe-area-inset-left, 0px) + 3px);
      width: 26px;
    }

    .nox-progress-system.pos-right {
      right: calc(env(safe-area-inset-right, 0px) + 3px);
      width: 26px;
    }
  }
</style>
