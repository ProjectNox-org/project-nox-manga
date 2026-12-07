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

  let scrollPercent = $state(0);
  let dragPage = $state<number | null>(null);
  let isDragging = $state(false);
  let isHovered = $state(false);
  let isPastPages = $state(false);
  let showTemporaryPill = $state(false);
  let hidePillTimeout: ReturnType<typeof setTimeout> | null = null;
  let rafId: number | null = null;
  let railElement: HTMLElement | undefined = $state();

  const isVertical = $derived(position === 'left' || position === 'right');
  const isRtlHorizontal = $derived(
    mode === 'paginated' && pagedDirection === 'rtl' && (position === 'top' || position === 'bottom')
  );
  const fillRatio = $derived(Math.max(0, Math.min(1, scrollPercent / 100)));
  const shownPage = $derived(
    isDragging && dragPage !== null ? dragPage : Math.max(1, Math.min(Math.max(1, totalPages), currentPage))
  );

  function triggerTemporaryPill() {
    showTemporaryPill = true;
    if (hidePillTimeout) clearTimeout(hidePillTimeout);
    hidePillTimeout = setTimeout(() => {
      showTemporaryPill = false;
    }, 1200);
  }

  function getChapterScrollBounds() {
    if (typeof window === 'undefined') return { stackTop: 56, maxScroll: 1 };
    const stack = document.querySelector('.webtoon-stack') as HTMLElement | null;
    if (stack) {
      const rect = stack.getBoundingClientRect();
      const stackTop = rect.top + window.scrollY;
      const stackHeight = stack.offsetHeight;
      const maxScroll = Math.max(1, stackHeight - window.innerHeight);
      return { stackTop, maxScroll };
    }
    const doc = document.documentElement;
    const body = document.body;
    const scrollHeight = Math.max(doc.scrollHeight, body.scrollHeight);
    const maxScroll = Math.max(1, scrollHeight - window.innerHeight);
    return { stackTop: 0, maxScroll };
  }

  function calculateProgress() {
    if (typeof window === 'undefined' || position === 'off' || isDragging) return;

    const endSection = document.getElementById('chapter-end');
    if (endSection) {
      const endRect = endSection.getBoundingClientRect();
      isPastPages = endRect.top < window.innerHeight;
    } else {
      const stack = document.querySelector('.webtoon-stack') as HTMLElement | null;
      if (stack) {
        const stackRect = stack.getBoundingClientRect();
        isPastPages = stackRect.bottom < window.innerHeight;
      } else {
        isPastPages = false;
      }
    }

    if (mode === 'paginated') {
      const safeTotal = Math.max(1, totalPages);
      scrollPercent = Math.min(100, Math.max(0, Math.round((currentPage / safeTotal) * 100)));
      return;
    }

    const { stackTop, maxScroll } = getChapterScrollBounds();
    const currentScroll = (window.scrollY || document.documentElement.scrollTop || 0) - stackTop;
    scrollPercent = Math.min(100, Math.max(0, Math.round((currentScroll / maxScroll) * 100)));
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
    const targetPage = Math.max(1, Math.min(safeTotal, Math.round(clampedRatio * (safeTotal - 1)) + 1));
    scrollPercent = Math.round(clampedRatio * 100);
    dragPage = targetPage;

    if (mode === 'webtoon') {
      const { stackTop, maxScroll } = getChapterScrollBounds();
      const targetScroll = Math.max(0, Math.round(stackTop + clampedRatio * maxScroll));
      window.scrollTo(0, targetScroll);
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
    triggerTemporaryPill();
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
    triggerTemporaryPill();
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
    triggerTemporaryPill();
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
    const ratio = safeTotal > 1 ? (nextPage - 1) / (safeTotal - 1) : 0;
    scrollPercent = Math.round(ratio * 100);
    if (mode === 'webtoon') {
      const el = document.getElementById(`pagina-${nextPage}`);
      if (el) {
        const y = el.getBoundingClientRect().top + window.scrollY - 64;
        window.scrollTo(0, Math.max(0, y));
      } else {
        const { stackTop, maxScroll } = getChapterScrollBounds();
        window.scrollTo(0, Math.max(0, Math.round(stackTop + ratio * maxScroll)));
      }
    }
    triggerTemporaryPill();
    onPageJump(nextPage, { fromSeek: true });
  }

  // Reactively reattach/detach scroll & resize listeners whenever position or mode changes
  $effect(() => {
    const activePos = position;
    const activeMode = mode;
    if (typeof window === 'undefined' || activePos === 'off') return;

    calculateProgress();
    window.addEventListener('scroll', handleScroll, { passive: true });
    window.addEventListener('resize', handleScroll, { passive: true });

    return () => {
      window.removeEventListener('scroll', handleScroll);
      window.removeEventListener('resize', handleScroll);
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      void activeMode;
    };
  });

  // Keep paginated percentage synced when currentPage or totalPages changes
  $effect(() => {
    if (position === 'off' || isDragging) return;
    if (mode === 'paginated') {
      const safeTotal = Math.max(1, totalPages);
      scrollPercent = Math.min(100, Math.max(0, Math.round((currentPage / safeTotal) * 100)));
    } else {
      calculateProgress();
    }
  });

  onDestroy(() => {
    if (rafId !== null) cancelAnimationFrame(rafId);
    if (hidePillTimeout) clearTimeout(hidePillTimeout);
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
        class:pill-visible={isDragging || isHovered || showTemporaryPill}
        aria-live="polite"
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
     DISCREET TRANSIENT PILL (NO GLOW, NO BACKDROP-FILTER)
     -------------------------------------------------------------------------- */
  .nox-progress-pill {
    display: inline-flex;
    align-items: center;
    padding: 3px 9px;
    background: rgba(12, 13, 20, 0.94);
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 9999px;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.45);
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.18s ease;
    white-space: nowrap;
  }

  .nox-progress-pill.pill-visible {
    opacity: 1;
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
