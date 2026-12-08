<script lang="ts">
  import { onMount } from 'svelte';
  import { afterNavigate } from '$app/navigation';
  import { Sparkles, Trophy, X } from '@lucide/svelte';
  import { rewardToastQueue, type ActiveAchievementToast } from '$lib/reward-toast-queue';

  let { authenticated = false }: { authenticated?: boolean } = $props();

  let current = $state<ActiveAchievementToast | null>(null);
  let swipeX = $state(0);
  let swipeY = $state(0);
  let isDragging = $state(false);
  let startX = 0;
  let startY = 0;
  let activePointerId: number | null = null;
  let busy = false;
  let needsRecheck = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  function resetSwipe() {
    swipeX = 0;
    swipeY = 0;
    isDragging = false;
    activePointerId = null;
  }

  function dismissToast() {
    resetSwipe();
    rewardToastQueue.dismissCurrent('gold');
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

  function handlePointerMove(e: PointerEvent) {
    if (!isDragging || e.pointerId !== activePointerId) return;
    swipeX = e.clientX - startX;
    swipeY = Math.min(0, e.clientY - startY);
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
    if (e.type === 'pointerup' && (dy <= -32 || Math.abs(dx) >= 48)) {
      dismissToast();
    } else {
      swipeX = 0;
      swipeY = 0;
    }
  }

  async function ackEvent(eventId: number): Promise<boolean> {
    const attempt = async () => {
      const res = await fetch('/api/achievements/pending', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ids: [eventId] })
      });
      return res.ok;
    };
    try {
      if (await attempt()) return true;
    } catch {
      // Retry once after transient network error
    }
    await new Promise((r) => setTimeout(r, 1200));
    try {
      return await attempt();
    } catch {
      return false;
    }
  }

  async function loadPending() {
    if (!authenticated) return;
    if (busy) {
      needsRecheck = true;
      return;
    }
    busy = true;
    try {
      const res = await fetch('/api/achievements/pending', {
        credentials: 'same-origin',
        cache: 'no-store'
      });
      if (!res.ok) return;
      const payload = await res.json();
      if (typeof payload.current_xp === 'number' && typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('nox:xp-sync', { detail: { total_xp: payload.current_xp } })
        );
      }
      const events = Array.isArray(payload.events) ? payload.events : [];
      for (const ev of events) {
        rewardToastQueue.enqueueAchievement({
          eventId: Number(ev.id),
          achievementId: String(ev.achievement_id),
          title: String(ev.title || 'Conquista desbloqueada'),
          xp: Number(ev.xp || 0),
          description: ev.description ? String(ev.description) : null,
          rarity: ev.rarity ? String(ev.rarity) : null,
          icon: ev.icon ? String(ev.icon) : null,
          createdAt: ev.created_at,
          onAck: ackEvent
        });
      }
    } catch {
      // Non-blocking: pending events stay un-acked in DB for next check
    } finally {
      busy = false;
      if (needsRecheck) {
        needsRecheck = false;
        void loadPending();
      }
    }
  }

  function scheduleCheck(delayMs = 80) {
    if (!authenticated) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void loadPending();
    }, delayMs);
  }

  afterNavigate(({ from, to }) => {
    // same-page goto (auto-refresh, query change) is not a new visit: no recheck
    if (from && to && from.url.pathname === to.url.pathname) return;
    scheduleCheck(150);
  });

  onMount(() => {
    const unsub = rewardToastQueue.subscribe((snap) => {
      const next = snap.phase === 'achievement_gold' ? snap.activeAchievement : null;
      if (next?.eventId !== current?.eventId) {
        resetSwipe();
      }
      current = next;
    });

    const onFocus = () => scheduleCheck(120);
    const onVisible = () => {
      if (document.visibilityState === 'visible') scheduleCheck(120);
    };
    const onImmediateCheck = () => scheduleCheck(50);

    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('nox:profile-updated', onImmediateCheck);
    window.addEventListener('nox:achievement-check', onImmediateCheck);
    window.addEventListener('nox-xp-awarded', onImmediateCheck);
    window.addEventListener('nox:xp_award', onImmediateCheck);

    if (authenticated) {
      const isReaderRoute = typeof window !== 'undefined' && window.location.pathname.startsWith('/ler/');
      scheduleCheck(isReaderRoute ? 3000 : 100);
    }

    return () => {
      unsub();
      if (debounceTimer) clearTimeout(debounceTimer);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('nox:profile-updated', onImmediateCheck);
      window.removeEventListener('nox:achievement-check', onImmediateCheck);
      window.removeEventListener('nox-xp-awarded', onImmediateCheck);
      window.removeEventListener('nox:xp_award', onImmediateCheck);
    };
  });
</script>

{#if current}
  <div class="ach-toast-layer" aria-live="polite" aria-atomic="true">
    <div
      class="ach-toast-swipe-wrap"
      class:dragging={isDragging}
      style={swipeX || swipeY
        ? `transform: translate3d(${swipeX}px, ${swipeY}px, 0); opacity: ${Math.max(0.2, 1 - Math.max(Math.abs(swipeX) / 150, Math.abs(swipeY) / 72))};`
        : undefined}
    >
      <div
        class="ach-toast"
        role="status"
        data-testid="achievement-unlock-toast"
        data-achievement-id={current.achievementId}
        onpointerdown={handlePointerDown}
        onpointermove={handlePointerMove}
        onpointerup={handlePointerEnd}
        onpointercancel={handlePointerEnd}
      >
        <div class="ach-emblem" aria-hidden="true">
          <Trophy size={20} />
        </div>

        <div class="ach-copy">
          <div class="ach-top-row">
            <strong class="ach-heading">CONQUISTA DESBLOQUEADA!</strong>
            <div class="ach-meta-actions">
              {#if current.xp > 0}
                <span class="ach-xp-pill">
                  <Sparkles size={11} />
                  <span>+{current.xp} XP</span>
                </span>
              {/if}
              <button
                type="button"
                class="ach-toast-close"
                onclick={dismissToast}
                aria-label="Fechar notificação de conquista"
              >
                <X size={13} />
              </button>
            </div>
          </div>
          <span class="ach-name">{current.title}</span>
          {#if current.description}
            <span class="ach-desc">{current.description}</span>
          {/if}
        </div>
      </div>
    </div>
  </div>
{/if}

<style>
  .ach-toast-layer {
    position: fixed;
    top: auto;
    right: auto;
    left: 20px;
    bottom: calc(20px + env(safe-area-inset-bottom));
    transform: none;
    z-index: var(--z-toast, 900);
    display: flex;
    justify-content: flex-start;
    pointer-events: none;
    user-select: none;
  }

  .ach-toast-swipe-wrap {
    max-width: 100%;
    transition: transform 0.18s ease, opacity 0.18s ease;
  }

  .ach-toast-swipe-wrap.dragging {
    transition: none;
  }

  .ach-toast {
    display: flex;
    gap: 0.78rem;
    align-items: center;
    pointer-events: auto;
    touch-action: none;
    width: min(368px, calc(100vw - 32px));
    padding: 0.85rem 0.9rem 0.85rem 1rem;
    border-radius: 16px;
    border: 1px solid rgba(251, 191, 36, 0.85);
    background: linear-gradient(135deg, #2d1e07 0%, #171005 100%);
    color: #fef3c7;
    box-shadow:
      0 18px 42px rgba(0, 0, 0, 0.78),
      0 0 28px rgba(245, 158, 11, 0.34),
      inset 0 1px 0 rgba(254, 240, 138, 0.28);
    backdrop-filter: blur(16px);
    -webkit-backdrop-filter: blur(16px);
    animation: ach-in 0.22s cubic-bezier(0.22, 1, 0.36, 1) forwards;
  }

  .ach-meta-actions {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    flex-shrink: 0;
  }

  .ach-toast-close {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    padding: 0;
    border: 1px solid rgba(251, 191, 36, 0.35);
    border-radius: 9999px;
    background: rgba(251, 191, 36, 0.12);
    color: #fde68a;
    cursor: pointer;
    flex-shrink: 0;
    transition: background 0.15s ease, color 0.15s ease;
  }

  .ach-toast-close:hover,
  .ach-toast-close:focus-visible {
    background: rgba(251, 191, 36, 0.28);
    color: #fffbeb;
    outline: none;
  }

  .ach-emblem {
    width: 40px;
    height: 40px;
    border-radius: 12px;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    color: #fbbf24;
    background: radial-gradient(circle at 30% 30%, rgba(251, 191, 36, 0.26), rgba(245, 158, 11, 0.08));
    border: 1px solid rgba(251, 191, 36, 0.45);
    box-shadow: 0 0 14px rgba(245, 158, 11, 0.25);
  }

  .ach-copy {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
    flex: 1 1 auto;
  }

  .ach-top-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    flex-wrap: wrap;
  }

  .ach-heading {
    font-size: 0.7rem;
    font-weight: 850;
    letter-spacing: 0.07em;
    text-transform: uppercase;
    color: #fcd34d;
  }

  .ach-xp-pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 8px;
    border-radius: 9999px;
    background: rgba(251, 191, 36, 0.18);
    border: 1px solid rgba(251, 191, 36, 0.45);
    color: #fef08a;
    font-size: 0.74rem;
    font-weight: 850;
    line-height: 1.2;
    white-space: nowrap;
  }

  .ach-name {
    font-size: 0.96rem;
    font-weight: 800;
    color: #fffbeb;
    line-height: 1.25;
    overflow-wrap: anywhere;
  }

  .ach-desc {
    font-size: 0.78rem;
    color: #fde68a;
    opacity: 0.88;
    line-height: 1.3;
    display: -webkit-box;
    line-clamp: 2;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }

  @keyframes ach-in {
    from {
      transform: translate3d(0, 14px, 0) scale(0.96);
      opacity: 0;
    }
    to {
      transform: translate3d(0, 0, 0) scale(1);
      opacity: 1;
    }
  }

  @media (max-width: 1024px) {
    .ach-toast-layer {
      top: auto;
      bottom: calc(74px + env(safe-area-inset-bottom));
      right: 12px;
      left: 12px;
      transform: none;
      justify-content: center;
    }

    .ach-toast {
      width: min(420px, 100%);
      padding: 0.78rem 0.92rem;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .ach-toast {
      animation: none;
    }
  }
</style>
