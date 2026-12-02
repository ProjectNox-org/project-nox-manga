<script lang="ts">
  import { Sparkles, Crown, Flame } from '@lucide/svelte';
  import type { LevelProgress } from '$lib/levels';

  let {
    progress,
    spendableXp = 0,
    isSelf = false
  }: {
    progress: LevelProgress;
    spendableXp?: number;
    isSelf?: boolean;
  } = $props();

  const RADIUS = 28;
  const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

  let pct = $derived(Math.max(0, Math.min(100, Number(progress?.progressPercent ?? 0))));
  let dashOffset = $derived(CIRCUMFERENCE * (1 - pct / 100));
  let levelSpan = $derived(Math.max(1, (progress?.levelMaxXp ?? 0) - (progress?.levelMinXp ?? 0)));
  let showShopBalance = $derived(isSelf && Math.floor(spendableXp) !== Math.floor(progress?.currentXp ?? 0));

  let tierClass = $derived.by(() => {
    const lvl = progress?.currentLevel ?? 1;
    if (lvl >= 80) return 'tier-mythic';
    if (lvl >= 50) return 'tier-legendary';
    if (lvl >= 25) return 'tier-epic';
    if (lvl >= 10) return 'tier-rare';
    return 'tier-starter';
  });
</script>

<section class="astral-level-card {tierClass}" data-testid="profile-level-card" aria-label="Progressão de Nível e XP">
  <div class="level-orb-col">
    <div class="orb-ring-box">
      <svg class="orb-svg" viewBox="0 0 68 68" aria-hidden="true">
        <defs>
          <linearGradient id="noxOrbGrad" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stop-color="#c084fc" />
            <stop offset="55%" stop-color="#a855f7" />
            <stop offset="100%" stop-color="#dfc28d" />
          </linearGradient>
        </defs>
        <circle class="orb-track" cx="34" cy="34" r={RADIUS} />
        <circle
          class="orb-progress"
          cx="34"
          cy="34"
          r={RADIUS}
          stroke="url(#noxOrbGrad)"
          stroke-dasharray={CIRCUMFERENCE}
          stroke-dashoffset={dashOffset}
        />
      </svg>
      <div class="orb-center">
        <span class="orb-nv-label">NV</span>
        <strong class="orb-level-num">{progress.currentLevel}</strong>
      </div>
    </div>
  </div>

  <div class="level-details-col">
    <div class="level-top-row">
      <div class="level-identity">
        <span class="level-milestone-pill" title="Marco de progressão de nível">
          <Crown size={12} />
          <span class="milestone-kicker">Marco</span>
          <span class="milestone-sep" aria-hidden="true">·</span>
          <span>{progress.currentAchievementTitle?.name || 'Primeiro Desperto'}</span>
        </span>
        <span class="season-xp-chip">
          <Sparkles size={12} />
          <span>{progress.currentXp.toLocaleString('pt-BR')} XP</span>
        </span>
      </div>

      <div class="level-pct-badge" aria-label="Progresso percentual no nível atual">
        {progress.isMaxLevel ? 'MAX' : `${pct.toFixed(0)}%`}
      </div>
    </div>

    <div class="cosmic-track-wrap" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
      <div class="cosmic-track-bg">
        <div class="cosmic-track-fill" style="width: {pct}%">
          <span class="cosmic-spark-head" aria-hidden="true"></span>
        </div>
        <div class="cosmic-segments-overlay" aria-hidden="true">
          {#each [1, 2, 3, 4] as tick (tick)}
            <span class="segment-tick" style="left: {tick * 20}%"></span>
          {/each}
        </div>
      </div>
    </div>

    <div class="level-bottom-row">
      <div class="level-bracket-info">
        {#if progress.isMaxLevel}
          <span class="max-mastery-tag">
            <Flame size={13} />
            <span>Maestria Máxima Atingida</span>
          </span>
        {:else}
          <span>
            <strong>{progress.xpInLevel.toLocaleString('pt-BR')}</strong> / {levelSpan.toLocaleString('pt-BR')} XP neste nível
          </span>
        {/if}

        {#if showShopBalance}
          <span class="shop-balance-note" title="Saldo disponível para gastar na Loja Cósmica">
            · Saldo Loja: {Math.max(0, Math.floor(spendableXp)).toLocaleString('pt-BR')} XP
          </span>
        {/if}
      </div>

      {#if !progress.isMaxLevel}
        <div class="level-next-info">
          Faltam <strong>{progress.xpNeededForNext.toLocaleString('pt-BR')} XP</strong> → Nv. {progress.nextLevel}
        </div>
      {/if}
    </div>
  </div>
</section>

<style>
  .astral-level-card {
    position: relative;
    display: flex;
    align-items: center;
    gap: 1.15rem;
    padding: 0.95rem 1.2rem;
    margin-bottom: 1.45rem;
    border-radius: 18px;
    background:
      radial-gradient(circle at 12% 20%, rgba(168, 85, 247, 0.14), transparent 55%),
      radial-gradient(circle at 92% 85%, rgba(223, 194, 141, 0.1), transparent 52%),
      rgba(13, 16, 30, 0.78);
    border: 1px solid rgba(167, 139, 250, 0.24);
    box-shadow: 0 12px 30px rgba(0, 0, 0, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.06);
  }

  .astral-level-card.tier-legendary,
  .astral-level-card.tier-mythic {
    border-color: rgba(223, 194, 141, 0.4);
  }

  .level-orb-col {
    flex-shrink: 0;
  }

  .orb-ring-box {
    position: relative;
    width: 68px;
    height: 68px;
    display: grid;
    place-items: center;
  }

  .orb-svg {
    width: 100%;
    height: 100%;
    transform: rotate(-90deg);
  }

  .orb-track {
    fill: rgba(7, 9, 18, 0.7);
    stroke: rgba(255, 255, 255, 0.08);
    stroke-width: 5.5;
  }

  .orb-progress {
    fill: none;
    stroke-width: 5.5;
    stroke-linecap: round;
    transition: stroke-dashoffset 0.55s cubic-bezier(0.22, 1, 0.36, 1);
  }

  .orb-center {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    line-height: 1;
  }

  .orb-nv-label {
    font-size: 0.56rem;
    font-weight: 800;
    letter-spacing: 0.1em;
    color: #c4b5fd;
    margin-bottom: 1px;
  }

  .orb-level-num {
    font-size: 1.25rem;
    font-weight: 900;
    color: #fff;
    letter-spacing: -0.02em;
  }

  .level-details-col {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
  }

  .level-top-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
  }

  .level-identity {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.45rem 0.6rem;
    min-width: 0;
  }

  .level-milestone-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    padding: 0.18rem 0.58rem;
    border-radius: 999px;
    background: rgba(139, 92, 246, 0.14);
    border: 1px solid rgba(167, 139, 250, 0.3);
    color: #e2e8f0;
    font-size: 0.74rem;
    font-weight: 650;
    max-width: 100%;
    overflow-wrap: break-word;
  }

  .milestone-kicker {
    font-size: 0.62rem;
    font-weight: 800;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: #c4b5fd;
    white-space: nowrap;
    flex-shrink: 0;
  }

  .milestone-sep {
    color: rgba(196, 181, 253, 0.65);
    flex-shrink: 0;
  }

  .season-xp-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.28rem;
    font-size: 0.84rem;
    font-weight: 800;
    color: #f3d9a4;
  }

  .level-pct-badge {
    flex-shrink: 0;
    padding: 0.18rem 0.52rem;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.07);
    border: 1px solid rgba(255, 255, 255, 0.1);
    color: #e2e8f0;
    font-size: 0.74rem;
    font-weight: 800;
    font-variant-numeric: tabular-nums;
  }

  .cosmic-track-wrap {
    width: 100%;
  }

  .cosmic-track-bg {
    position: relative;
    height: 11px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.06);
    overflow: hidden;
  }

  .cosmic-track-fill {
    position: relative;
    height: 100%;
    border-radius: 999px;
    background: linear-gradient(90deg, #7c3aed 0%, #c084fc 58%, #dfc28d 100%);
    transition: width 0.55s cubic-bezier(0.22, 1, 0.36, 1);
  }

  .cosmic-spark-head {
    position: absolute;
    right: 0;
    top: 50%;
    transform: translateY(-50%);
    width: 8px;
    height: 14px;
    border-radius: 999px;
    background: #fef3c7;
    box-shadow: 0 0 10px rgba(254, 243, 199, 0.9);
  }

  .cosmic-segments-overlay {
    position: absolute;
    inset: 0;
    pointer-events: none;
  }

  .segment-tick {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 1px;
    background: rgba(7, 9, 18, 0.45);
  }

  .level-bottom-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 0.35rem 0.75rem;
    font-size: 0.77rem;
    color: #94a3b8;
  }

  .level-bracket-info strong,
  .level-next-info strong {
    color: #e2e8f0;
    font-weight: 700;
  }

  .shop-balance-note {
    display: block;
    margin-top: 0.15rem;
    font-size: 0.71rem;
    color: #94a3b8;
    opacity: 0.9;
  }

  .max-mastery-tag {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    color: #dfc28d;
    font-weight: 800;
  }

  @media (max-width: 640px) {
    .astral-level-card {
      gap: 0.8rem;
      padding: 0.78rem 0.9rem;
      margin-bottom: 0.95rem;
      border-radius: 14px;
    }

    .orb-ring-box {
      width: 54px;
      height: 54px;
    }

    .orb-level-num {
      font-size: 1.08rem;
    }

    .level-top-row {
      align-items: flex-start;
      gap: 0.5rem;
    }

    .level-identity {
      gap: 0.32rem 0.5rem;
    }

    .level-milestone-pill {
      font-size: 0.7rem;
      padding: 0.16rem 0.5rem;
    }

    .season-xp-chip {
      font-size: 0.79rem;
    }

    .level-pct-badge {
      font-size: 0.76rem;
      padding: 0.2rem 0.52rem;
      color: #f8fafc;
    }

    .level-bottom-row {
      gap: 0.28rem 0.65rem;
      font-size: 0.73rem;
      line-height: 1.35;
    }
  }

  @media (max-width: 360px) {
    .astral-level-card {
      gap: 0.7rem;
      padding: 0.75rem 0.8rem;
    }

    .orb-ring-box {
      width: 50px;
      height: 50px;
    }

    .orb-level-num {
      font-size: 0.98rem;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .orb-progress,
    .cosmic-track-fill {
      transition: none;
    }
  }
</style>
