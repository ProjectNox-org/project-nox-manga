<script lang="ts">
  import { onMount } from 'svelte';
  import { afterNavigate } from '$app/navigation';
  import { Trophy } from '@lucide/svelte';
  import { rewardToastQueue, type ActiveAchievementToast } from '$lib/reward-toast-queue';

  let { authenticated = false }: { authenticated?: boolean } = $props();

  let current = $state<ActiveAchievementToast | null>(null);
  let busy = false;
  let needsRecheck = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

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

  afterNavigate(() => {
    scheduleCheck(150);
  });

  onMount(() => {
    const unsub = rewardToastQueue.subscribe((snap) => {
      current = snap.phase === 'achievement_gold' ? snap.activeAchievement : null;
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
      scheduleCheck(100);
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
  <div
    class="ach-toast"
    role="status"
    aria-live="polite"
    aria-atomic="true"
    data-testid="achievement-unlock-toast"
    data-achievement-id={current.achievementId}
  >
    <span class="ach-icon" aria-hidden="true"><Trophy size={20} /></span>
    <div class="ach-copy">
      <strong class="ach-heading">CONQUISTA DESBLOQUEADA!</strong>
      <span class="ach-name">{current.title}</span>
      <span class="ach-xp">+{current.xp} XP</span>
    </div>
  </div>
{/if}

<style>
  .ach-toast {
    position: fixed;
    top: clamp(160px, 38vh, 46vh);
    right: 28px;
    bottom: auto;
    z-index: 99999999;
    display: flex;
    gap: 0.7rem;
    align-items: flex-start;
    width: min(340px, calc(100vw - 32px));
    padding: 0.85rem 1rem;
    border-radius: 14px;
    border: 1px solid rgba(251, 191, 36, 0.75);
    background: linear-gradient(135deg, rgba(52, 36, 10, 0.97), rgba(28, 19, 6, 0.98));
    color: #fde68a;
    box-shadow:
      0 14px 38px rgba(0, 0, 0, 0.65),
      0 0 22px rgba(245, 158, 11, 0.35),
      inset 0 0 14px rgba(251, 191, 36, 0.14);
    backdrop-filter: blur(14px);
    -webkit-backdrop-filter: blur(14px);
    pointer-events: none;
    user-select: none;
    animation: ach-in 0.3s cubic-bezier(0.22, 1, 0.36, 1);
  }
  .ach-icon {
    color: #fbbf24;
    display: flex;
    padding-top: 2px;
    flex-shrink: 0;
    filter: drop-shadow(0 0 8px rgba(245, 158, 11, 0.6));
  }
  .ach-copy {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .ach-heading {
    font-size: 0.78rem;
    font-weight: 800;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    color: #fbbf24;
  }
  .ach-name {
    font-size: 0.95rem;
    font-weight: 700;
    color: #fffbeb;
    overflow-wrap: anywhere;
  }
  .ach-xp {
    font-size: 0.82rem;
    font-weight: 800;
    color: #fde68a;
  }
  @keyframes ach-in {
    from {
      transform: translate3d(24px, 10px, 0) scale(0.94);
      opacity: 0;
    }
    to {
      transform: translate3d(0, 0, 0) scale(1);
      opacity: 1;
    }
  }
  @media (max-width: 1023px) {
    .ach-toast {
      top: auto;
      right: 12px;
      bottom: calc(84px + env(safe-area-inset-bottom));
      left: 12px;
      z-index: 9;
      width: auto;
      max-width: none;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .ach-toast {
      animation: none;
    }
  }
</style>
