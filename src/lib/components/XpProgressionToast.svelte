<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { X } from '@lucide/svelte';
  import { rewardToastQueue, type ActiveXpToast } from '$lib/reward-toast-queue';

  let toast = $state<ActiveXpToast | null>(null);
  let swipeX = $state(0);
  let swipeY = $state(0);
  let isDragging = $state(false);
  let startX = 0;
  let startY = 0;
  let activePointerId: number | null = null;

  function resetSwipe() {
    swipeX = 0;
    swipeY = 0;
    isDragging = false;
    activePointerId = null;
  }

  function dismissToast() {
    resetSwipe();
    rewardToastQueue.dismissCurrent('purple');
  }

  function handlePointerDown(e: PointerEvent) {
    if ((e.target as HTMLElement | null)?.closest('button')) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    activePointerId = e.pointerId;
    startX = e.clientX;
    startY = e.clientY;
    swipeX = 0;
    swipeY = 0;
    isDragging = true;
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  }

  function isBottomAnchoredMobile(): boolean {
    return typeof window !== 'undefined' && window.innerWidth <= 1024;
  }

  function handlePointerMove(e: PointerEvent) {
    if (!isDragging || e.pointerId !== activePointerId) return;
    swipeX = e.clientX - startX;
    const rawDy = e.clientY - startY;
    swipeY = isBottomAnchoredMobile() ? Math.max(0, rawDy) : Math.min(0, rawDy);
  }

  function handlePointerEnd(e: PointerEvent) {
    if (!isDragging || e.pointerId !== activePointerId) return;
    const dx = swipeX;
    const dy = swipeY;
    isDragging = false;
    activePointerId = null;
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId);
    } catch {
      // Ignore if pointer capture already released
    }
    const swipedOutVertically = isBottomAnchoredMobile() ? dy >= 32 : dy <= -32;
    if (e.type === 'pointerup' && (swipedOutVertically || Math.abs(dx) >= 48)) {
      dismissToast();
    } else {
      swipeX = 0;
      swipeY = 0;
    }
  }

  export function triggerXpReward(amount: number, title: string) {
    rewardToastQueue.enqueueXp(amount, title);
  }

  function handleCustomEvent(e: Event) {
    const custom = e as CustomEvent<{ amount?: number; title?: string; label?: string; message?: string; kind?: string }>;
    if (!custom.detail) return;
    const amount = Number(custom.detail.amount) || 0;
    const title = custom.detail.title || custom.detail.label || custom.detail.message || 'Capítulo concluído';
    if (amount > 0) {
      triggerXpReward(amount, title);
    }
  }

  if (typeof window !== 'undefined') {
    (window as any).__noxTriggerXpReward = triggerXpReward;
  }

  let unsub: (() => void) | null = null;

  onMount(() => {
    unsub = rewardToastQueue.subscribe((snap) => {
      const next = snap.phase === 'xp_purple' ? snap.activeXp : null;
      if (next?.id !== toast?.id) {
        resetSwipe();
      }
      toast = next;
    });

    if (typeof window !== 'undefined') {
      window.addEventListener('nox-xp-awarded', handleCustomEvent);
      window.addEventListener('nox:xp_award', handleCustomEvent);
      (window as any).__noxTriggerXpReward = triggerXpReward;
    }
  });

  onDestroy(() => {
    unsub?.();
    if (typeof window !== 'undefined') {
      window.removeEventListener('nox-xp-awarded', handleCustomEvent);
      window.removeEventListener('nox:xp_award', handleCustomEvent);
      if ((window as any).__noxTriggerXpReward === triggerXpReward) {
        delete (window as any).__noxTriggerXpReward;
      }
    }
  });
</script>

{#if toast}
  {#key toast.id}
    <div
      class="xp-toast-container xp-progression-toast"
      aria-live="polite"
      aria-atomic="true"
      data-testid="xp-progression-toast"
    >
      <div
        class="xp-toast-swipe-wrap"
        class:dragging={isDragging}
        style={swipeX || swipeY
          ? `transform: translate3d(${swipeX}px, ${swipeY}px, 0); opacity: ${Math.max(0.2, 1 - Math.max(Math.abs(swipeX) / 140, Math.abs(swipeY) / 72))};`
          : undefined}
      >
        <div
          class="xp-toast-card"
          role="status"
          onpointerdown={handlePointerDown}
          onpointermove={handlePointerMove}
          onpointerup={handlePointerEnd}
          onpointercancel={handlePointerEnd}
        >
          <div class="xp-glow-backdrop" aria-hidden="true"></div>
          <div class="xp-toast-content">
            <div class="xp-badge-wrap">
              <span class="xp-sparkle" aria-hidden="true">✦</span>
              <span class="xp-amount">+{toast.amount} XP</span>
            </div>
            <div class="xp-divider" aria-hidden="true"></div>
            <span class="xp-toast-desc">{toast.title}</span>
          </div>
          <button
            type="button"
            class="xp-toast-close"
            onclick={dismissToast}
            aria-label="Fechar notificação de XP"
          >
            <X size={13} />
          </button>
        </div>
      </div>
    </div>
  {/key}
{/if}

<style>
  .xp-toast-container {
    position: fixed;
    top: calc(86px + env(safe-area-inset-top));
    right: 20px;
    left: auto;
    bottom: auto;
    z-index: var(--z-toast, 900);
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    pointer-events: none;
    user-select: none;
    max-width: min(400px, calc(100vw - 32px));
  }

  .xp-toast-swipe-wrap {
    max-width: 100%;
    transition: transform 0.18s ease, opacity 0.18s ease;
  }

  .xp-toast-swipe-wrap.dragging {
    transition: none;
  }

  .xp-toast-card {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    pointer-events: auto;
    touch-action: none;
    background: linear-gradient(135deg, #1b0e38 0%, #371369 100%);
    border: 1px solid rgba(168, 85, 247, 0.85);
    border-radius: 9999px;
    padding: 9px 11px 9px 11px;
    box-shadow:
      0 14px 34px rgba(0, 0, 0, 0.78),
      0 0 26px rgba(139, 92, 246, 0.42),
      inset 0 1px 0 rgba(216, 180, 254, 0.28);
    backdrop-filter: blur(14px);
    -webkit-backdrop-filter: blur(14px);
    animation: xpNaturalFloatFade 3.8s cubic-bezier(0.22, 1, 0.36, 1) forwards;
    max-width: 100%;
  }

  .xp-toast-close {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    padding: 0;
    border: 1px solid rgba(216, 180, 254, 0.26);
    border-radius: 9999px;
    background: rgba(255, 255, 255, 0.08);
    color: #e9d5ff;
    cursor: pointer;
    flex-shrink: 0;
    transition: background 0.15s ease, color 0.15s ease;
  }

  .xp-toast-close:hover,
  .xp-toast-close:focus-visible {
    background: rgba(216, 180, 254, 0.24);
    color: #ffffff;
    outline: none;
  }

  .xp-glow-backdrop {
    position: absolute;
    inset: -2px;
    border-radius: 9999px;
    background: radial-gradient(circle at center, rgba(168, 85, 247, 0.32) 0%, transparent 75%);
    z-index: -1;
    pointer-events: none;
  }

  .xp-toast-content {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
  }

  .xp-badge-wrap {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 10px;
    border-radius: 9999px;
    background: rgba(168, 85, 247, 0.24);
    border: 1px solid rgba(192, 132, 252, 0.48);
    flex-shrink: 0;
  }

  .xp-sparkle {
    color: #d8b4fe;
    font-size: 12px;
    line-height: 1;
  }

  .xp-amount {
    font-size: 13.5px;
    font-weight: 850;
    letter-spacing: 0.3px;
    color: #f3e8ff;
    white-space: nowrap;
  }

  .xp-divider {
    width: 1px;
    height: 14px;
    background: rgba(216, 180, 254, 0.28);
    flex-shrink: 0;
  }

  .xp-toast-desc {
    font-size: 13px;
    font-weight: 700;
    color: #f8fafc;
    letter-spacing: 0.15px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  @keyframes xpNaturalFloatFade {
    0% {
      opacity: 0;
      transform: translate3d(0, -10px, 0) scale(0.95);
    }
    6% {
      opacity: 1;
      transform: translate3d(0, 0, 0) scale(1);
    }
    86% {
      opacity: 1;
      transform: translate3d(0, 0, 0) scale(1);
    }
    100% {
      opacity: 0;
      transform: translate3d(0, -8px, 0) scale(0.97);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .xp-toast-card {
      animation: xpFadeOnly 2.2s ease forwards;
    }
    @keyframes xpFadeOnly {
      0% { opacity: 0; }
      15% { opacity: 1; }
      80% { opacity: 1; }
      100% { opacity: 0; }
    }
  }

  @media (max-width: 1024px) {
    .xp-toast-container {
      top: auto;
      bottom: calc(82px + env(safe-area-inset-bottom));
      right: 12px;
      left: 12px;
      align-items: center;
      max-width: none;
    }

    .xp-toast-card {
      max-width: min(420px, 100%);
      padding: 8px 14px 8px 10px;
    }

    .xp-amount {
      font-size: 13px;
    }

    .xp-toast-desc {
      font-size: 12.5px;
    }
  }
</style>
