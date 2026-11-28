<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { Trophy } from '@lucide/svelte';
  type Ev = { id: number; achievement_id: string; title: string; xp: number; created_at?: string };
  let current: Ev | null = $state(null);
  let summary: { count: number; xp: number } | null = $state(null);
  let queue: Ev[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let busy = false;

  async function ack(ids: number[]) {
    if (!ids.length) return;
    await fetch('/api/achievements/pending', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids }) }).catch(() => {});
  }

  async function load() {
    if (busy || current || summary) return;
    busy = true;
    try {
      const res = await fetch('/api/achievements/pending', { credentials: 'same-origin' });
      if (!res.ok) return;
      const payload = await res.json();
      const events: Ev[] = Array.isArray(payload.events) ? payload.events : [];
      if (!events.length) return;
      const oldest = Math.min(...events.map(e => new Date(e.created_at || 0).getTime()));
      const historicalBatch = events.length > 3 && Date.now() - oldest > 5 * 60 * 1000;
      if (historicalBatch) {
        summary = { count: events.length, xp: Number(payload.summary?.xp || 0) };
        await ack(events.map(e => e.id));
        setTimeout(() => { summary = null; }, 5200);
        return;
      }
      queue = events.slice();
      showNext();
    } finally {
      busy = false;
    }
  }

  function showNext() {
    if (current || !queue.length) return;
    const next = queue.shift()!;
    current = next;
    timer = setTimeout(async () => {
      try { (window as any).__noxTriggerXpReward?.(next.xp, `Conquista: ${next.title}`); } catch {}
      await ack([next.id]);
      current = null;
      setTimeout(showNext, 4700);
    }, 2800);
  }

  function onVisible() { if (document.visibilityState === 'visible') load(); }
  onMount(() => {
    load();
    const t = setTimeout(load, 4000);
    window.addEventListener('focus', load);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('nox-xp-awarded', load);
    return () => {
      clearTimeout(t);
      if (timer) clearTimeout(timer);
      window.removeEventListener('focus', load);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('nox-xp-awarded', load);
    };
  });
</script>

{#if current}
  <div class="ach-toast" role="status" aria-live="polite">
    <span class="ach-icon"><Trophy size={18} /></span>
    <div class="ach-copy">
      <strong>Conquista desbloqueada!</strong>
      <span class="ach-name">{current.title}</span>
      <span class="ach-xp">+{current.xp} XP</span>
    </div>
  </div>
{:else if summary}
  <div class="ach-toast" role="status" aria-live="polite">
    <span class="ach-icon"><Trophy size={18} /></span>
    <div class="ach-copy">
      <strong>Conquistas recuperadas</strong>
      <span class="ach-name">{summary.count} conquistas desbloqueadas</span>
      <span class="ach-xp">+{summary.xp} XP no total</span>
    </div>
  </div>
{/if}

<style>
  .ach-toast {
    position: fixed;
    top: clamp(160px, 38vh, 46vh);
    right: 28px;
    bottom: auto;
    z-index: 95;
    display: flex;
    gap: .65rem;
    align-items: flex-start;
    width: min(330px, calc(100vw - 32px));
    padding: .75rem .9rem;
    border-radius: 12px;
    border: 1px solid rgba(223, 194, 141, .55);
    background: linear-gradient(135deg, rgba(45, 33, 12, .97), rgba(28, 20, 8, .97));
    color: #fde68a;
    box-shadow: 0 14px 38px rgba(0, 0, 0, .5), 0 0 0 1px rgba(223, 194, 141, .12);
    animation: ach-in .32s ease-out;
  }
  .ach-icon { color: #f5c76a; display: flex; padding-top: 1px; }
  .ach-copy { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .ach-copy strong { font-size: .82rem; letter-spacing: .03em; text-transform: uppercase; color: #f5c76a; }
  .ach-name { font-size: .9rem; font-weight: 700; color: #fff7e6; overflow-wrap: anywhere; }
  .ach-xp { font-size: .78rem; font-weight: 700; color: #dfc28d; }
  @keyframes ach-in { from { transform: translateY(12px); opacity: 0; } to { transform: translateY(0); opacity: 1; } }
  @media (max-width: 640px) {
    .ach-toast { top: clamp(110px, 26vh, 32vh); right: max(16px, env(safe-area-inset-right, 16px)); }
  }
  @media (prefers-reduced-motion: reduce) { .ach-toast { animation: none; } }
</style>
