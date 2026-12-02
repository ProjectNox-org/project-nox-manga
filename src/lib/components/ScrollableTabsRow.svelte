<script lang="ts">
  import { onMount, tick } from 'svelte';
  import type { Snippet } from 'svelte';
  import { ChevronLeft, ChevronRight } from '@lucide/svelte';

  let {
    activeKey = '',
    variant = 'underline',
    class: className = '',
    children
  }: {
    activeKey?: string;
    variant?: 'underline' | 'pills';
    class?: string;
    children: Snippet;
  } = $props();

  let viewportEl = $state<HTMLElement | null>(null);
  let canScrollLeft = $state(false);
  let canScrollRight = $state(false);
  let isRtl = $state(false);

  const EDGE_TOLERANCE = 3;

  function syncScrollState() {
    const el = viewportEl;
    if (!el) {
      canScrollLeft = false;
      canScrollRight = false;
      return;
    }

    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    if (maxScroll <= EDGE_TOLERANCE) {
      canScrollLeft = false;
      canScrollRight = false;
      return;
    }

    isRtl = typeof getComputedStyle !== 'undefined' && getComputedStyle(el).direction === 'rtl';
    // Modern browsers report negative or decreasing scrollLeft in RTL; normalize to 0..maxScroll from logical start.
    const rawLeft = el.scrollLeft;
    const distFromStart = isRtl ? Math.abs(rawLeft) : Math.max(0, rawLeft);
    const distFromEnd = Math.max(0, maxScroll - distFromStart);

    if (isRtl) {
      canScrollRight = distFromStart > EDGE_TOLERANCE;
      canScrollLeft = distFromEnd > EDGE_TOLERANCE;
    } else {
      canScrollLeft = distFromStart > EDGE_TOLERANCE;
      canScrollRight = distFromEnd > EDGE_TOLERANCE;
    }
  }

  function scrollByDirection(dir: -1 | 1) {
    const el = viewportEl;
    if (!el) return;
    const step = Math.max(140, Math.round(el.clientWidth * 0.65));
    el.scrollBy({
      left: dir * step,
      behavior: 'smooth'
    });
  }

  async function ensureActiveTabVisible() {
    await tick();
    const el = viewportEl;
    if (!el) return;
    const activeEl = el.querySelector<HTMLElement>(
      '.active, [aria-current="page"], [aria-selected="true"]'
    );
    if (!activeEl) {
      syncScrollState();
      return;
    }

    const elRect = el.getBoundingClientRect();
    const itemRect = activeEl.getBoundingClientRect();
    const edgePad = 34;

    if (itemRect.left < elRect.left + edgePad) {
      const delta = itemRect.left - (elRect.left + edgePad);
      el.scrollBy({ left: delta, behavior: 'smooth' });
    } else if (itemRect.right > elRect.right - edgePad) {
      const delta = itemRect.right - (elRect.right - edgePad);
      el.scrollBy({ left: delta, behavior: 'smooth' });
    }
    requestAnimationFrame(syncScrollState);
  }

  onMount(() => {
    syncScrollState();
    ensureActiveTabVisible();
    const rafId = requestAnimationFrame(syncScrollState);
    const settleTimer = window.setTimeout(syncScrollState, 180);

    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            syncScrollState();
          })
        : null;

    if (ro && viewportEl) {
      ro.observe(viewportEl);
      for (const child of Array.from(viewportEl.children)) {
        ro.observe(child);
      }
    }

    const onWinResize = () => syncScrollState();
    window.addEventListener('resize', onWinResize, { passive: true });
    window.addEventListener('orientationchange', onWinResize, { passive: true });
    if (typeof document !== 'undefined' && document.fonts?.ready) {
      document.fonts.ready.then(() => {
        syncScrollState();
        ensureActiveTabVisible();
      });
    }

    return () => {
      cancelAnimationFrame(rafId);
      window.clearTimeout(settleTimer);
      ro?.disconnect();
      window.removeEventListener('resize', onWinResize);
      window.removeEventListener('orientationchange', onWinResize);
    };
  });

  $effect(() => {
    void activeKey;
    ensureActiveTabVisible();
  });
</script>

<div
  class="hscroll-shell variant-{variant} {className}"
  class:has-left={canScrollLeft}
  class:has-right={canScrollRight}
  data-scroll-left={canScrollLeft ? 'true' : 'false'}
  data-scroll-right={canScrollRight ? 'true' : 'false'}
>
  <div
    bind:this={viewportEl}
    class="hscroll-viewport"
    onscroll={syncScrollState}
  >
    {@render children()}
  </div>

  {#if canScrollLeft}
    <button
      type="button"
      class="hscroll-arrow left"
      data-testid="hscroll-arrow-left"
      aria-label="Ver abas à esquerda"
      onclick={() => scrollByDirection(-1)}
    >
      <ChevronLeft size={14} strokeWidth={2.5} />
    </button>
  {/if}

  {#if canScrollRight}
    <button
      type="button"
      class="hscroll-arrow right"
      data-testid="hscroll-arrow-right"
      aria-label="Ver mais abas à direita"
      onclick={() => scrollByDirection(1)}
    >
      <ChevronRight size={14} strokeWidth={2.5} />
    </button>
  {/if}
</div>

<style>
  .hscroll-shell {
    position: relative;
    width: 100%;
    min-width: 0;
  }

  .hscroll-viewport {
    width: 100%;
    min-width: 0;
    overflow-x: auto;
    overflow-y: hidden;
    scrollbar-width: none;
    -webkit-overflow-scrolling: touch;
    scroll-behavior: smooth;
  }

  .hscroll-viewport::-webkit-scrollbar {
    display: none;
  }

  .hscroll-shell.has-right:not(.has-left) .hscroll-viewport {
    -webkit-mask-image: linear-gradient(to right, #000 calc(100% - 34px), transparent 100%);
    mask-image: linear-gradient(to right, #000 calc(100% - 34px), transparent 100%);
  }

  .hscroll-shell.has-left:not(.has-right) .hscroll-viewport {
    -webkit-mask-image: linear-gradient(to left, #000 calc(100% - 34px), transparent 100%);
    mask-image: linear-gradient(to left, #000 calc(100% - 34px), transparent 100%);
  }

  .hscroll-shell.has-left.has-right .hscroll-viewport {
    -webkit-mask-image: linear-gradient(
      to right,
      transparent 0,
      #000 32px,
      #000 calc(100% - 32px),
      transparent 100%
    );
    mask-image: linear-gradient(
      to right,
      transparent 0,
      #000 32px,
      #000 calc(100% - 32px),
      transparent 100%
    );
  }

  .hscroll-arrow {
    position: absolute;
    top: 50%;
    transform: translateY(-50%);
    z-index: 4;
    width: 26px;
    height: 26px;
    padding: 0;
    border-radius: 999px;
    border: 1px solid rgba(167, 139, 250, 0.36);
    background: rgba(13, 16, 30, 0.9);
    backdrop-filter: blur(8px);
    -webkit-backdrop-filter: blur(8px);
    color: #e9d5ff;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.55);
    transition: background-color 0.16s ease, border-color 0.16s ease, color 0.16s ease, transform 0.16s ease;
  }

  .hscroll-arrow.left {
    left: 2px;
  }

  .hscroll-arrow.right {
    right: 2px;
  }

  .hscroll-arrow:hover {
    background: rgba(139, 92, 246, 0.28);
    border-color: rgba(223, 194, 141, 0.65);
    color: #fde68a;
  }

  .hscroll-arrow:active {
    transform: translateY(-50%) scale(0.94);
  }

  .hscroll-arrow:focus-visible {
    outline: 2px solid #a78bfa;
    outline-offset: 2px;
  }

  .variant-underline {
    margin-top: 1.5rem;
    margin-bottom: 1.4rem;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  }

  .variant-underline .hscroll-arrow {
    top: calc(50% - 1px);
  }

  @media (max-width: 640px) {
    .variant-underline {
      margin-top: 0.72rem;
      margin-bottom: 0.85rem;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .hscroll-viewport {
      scroll-behavior: auto;
    }
  }
</style>
