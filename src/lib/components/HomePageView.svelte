<script lang="ts">
  import { ArrowRight, BookOpen, ChevronLeft, ChevronRight, ShieldAlert } from '@lucide/svelte';
  import { isAdultWork, type HomeMode } from '$lib/adult-classification';
  import HeroCarousel from '$lib/components/HeroCarousel.svelte';
  import WorkShelf from '$lib/components/WorkShelf.svelte';
  import RecentReleases from '$lib/components/RecentReleases.svelte';
  import { resolveCoverUrl, resolveOriginalCoverUrl } from '$lib/covers';
  import { decodeHtmlEntities } from '$lib/html-entities';
  import { onMount, tick } from 'svelte';
  import { scheduleScrollRestore, type HomeSnapshot } from '$lib/home-snapshot';

  type Props = {
    mode?: HomeMode;
    data: any;
  };

  let { mode = 'NORMAL', data }: Props = $props();

  let isAdultMode = $derived(mode === 'ADULT');
  let isGateBlocked = $derived(isAdultMode && Boolean(data?.accessDenied));

  // Selecao do carrossel: o servidor manda; a troca de slot so entra quando o
  // visitante esta parado e visivel (sem recarregar a home).
  let heroOverride = $state<any[] | null>(null);
  let heroWorks = $derived(heroOverride ?? data?.featuredList ?? []);
  let heroTimer: ReturnType<typeof setTimeout> | null = null;
  let heroLastInteraction = 0;

  let lastHeroScope = '';
  $effect(() => {
    // invalidateAll (contadores) ou troca de modo atualiza data.featuredList; o override expira.
    const nextScope = `${mode}:${data?.featuredList?.length ?? 0}:${(data?.featuredList || []).map((w: any) => w.id).join(',')}`;
    if (nextScope !== lastHeroScope) {
      lastHeroScope = nextScope;
      heroOverride = null;
    }
  });

  function markHeroInteraction() {
    heroLastInteraction = Date.now();
  }

  async function refreshHero() {
    if (isGateBlocked) return;
    const requestedMode = mode;
    try {
      const endpoint = requestedMode === 'ADULT' ? '/api/hero?mode=adult' : '/api/hero';
      const res = await fetch(endpoint, { headers: { accept: 'application/json' }, credentials: 'same-origin' });
      if (!res.ok || requestedMode !== mode) return;
      const payload = await res.json();
      if (requestedMode !== mode) return;
      const nextIds = (payload.works || []).map((w: any) => w.id).join(',');
      const currentIds = (heroWorks || []).map((w: any) => w.id).join(',');
      const quiet = Date.now() - heroLastInteraction > 15000;
      if (nextIds && nextIds !== currentIds && document.visibilityState === 'visible' && quiet) {
        heroOverride = payload.works;
      }
    } catch {
      // degradacao silenciosa: mantem a selecao atual
    }
  }

  function scheduleHeroRefresh() {
    if (heroTimer) {
      clearTimeout(heroTimer);
      heroTimer = null;
    }
    if (isGateBlocked) return;
    const slotMs = 15 * 60 * 1000;
    const delay = Math.max(2000, Math.ceil(Date.now() / slotMs) * slotMs - Date.now() + 2000);
    heroTimer = setTimeout(async () => {
      await refreshHero();
      scheduleHeroRefresh();
    }, delay);
  }

  onMount(() => {
    scheduleHeroRefresh();
    return () => {
      if (heroTimer) clearTimeout(heroTimer);
    };
  });

  $effect(() => {
    if (typeof window === 'undefined') return;
    if (isGateBlocked) {
      if (heroTimer) {
        clearTimeout(heroTimer);
        heroTimer = null;
      }
      return;
    }
    if (mode) {
      scheduleHeroRefresh();
    }
  });

  let heroCarouselRef: HeroCarousel | null = $state(null);
  let novasShelf: WorkShelf | null = $state(null);
  let emAltaShelf: WorkShelf | null = $state(null);

  let continueContainer: HTMLDivElement | null = $state(null);
  let canScrollContinueLeft = $state(false);
  let canScrollContinueRight = $state(true);

  export function captureSnapshot(): HomeSnapshot {
    return {
      mode,
      scrollY: typeof window !== 'undefined' ? window.scrollY : 0,
      heroIndex: heroCarouselRef?.getCurrentIndex?.() ?? 0,
      continueScrollLeft: continueContainer?.scrollLeft ?? 0,
      shelves: {
        novas: novasShelf?.captureSnapshot?.() ?? null,
        emAlta: emAltaShelf?.captureSnapshot?.() ?? null
      }
    };
  }

  export async function restoreSnapshot(snap: HomeSnapshot | null | undefined): Promise<void> {
    if (!snap || snap.mode !== mode) return;
    if (typeof snap.heroIndex === 'number') {
      heroCarouselRef?.setCurrentIndex?.(snap.heroIndex);
    }
    novasShelf?.restoreSnapshotState?.(snap.shelves?.novas);
    emAltaShelf?.restoreSnapshotState?.(snap.shelves?.emAlta);

    await tick();

    if (continueContainer && snap.continueScrollLeft > 0) {
      continueContainer.scrollLeft = snap.continueScrollLeft;
      updateContinueScroll();
    }
    novasShelf?.restoreHorizontalScroll?.(snap.shelves?.novas);
    emAltaShelf?.restoreHorizontalScroll?.(snap.shelves?.emAlta);

    if (snap.scrollY > 0) {
      scheduleScrollRestore(snap.scrollY);
    }
  }

  function fallbackCover(node: HTMLImageElement) {
    const onError = () => {
      node.removeAttribute('srcset');
      node.removeAttribute('sizes');
      if (node.src.includes('size=thumb') || node.src.includes('size=hero') || /[?&]w=\d+/.test(node.src)) {
        node.src = resolveOriginalCoverUrl(node.src);
      } else if (!node.src.includes('/brand/nox-symbol.webp')) {
        node.src = '/brand/nox-symbol.webp?v=3';
      }
    };
    node.addEventListener('error', onError);
    return { destroy: () => node.removeEventListener('error', onError) };
  }

  function updateContinueScroll() {
    if (!continueContainer) return;
    canScrollContinueLeft = continueContainer.scrollLeft > 10;
    canScrollContinueRight =
      continueContainer.scrollLeft <
      continueContainer.scrollWidth - continueContainer.clientWidth - 10;
  }

  function bindContinueScroll(node: HTMLElement) {
    node.addEventListener('scroll', updateContinueScroll, { passive: true });
    queueMicrotask(updateContinueScroll);
    return {
      destroy() {
        node.removeEventListener('scroll', updateContinueScroll);
      }
    };
  }

  function scrollContinue(direction: 'left' | 'right') {
    if (!continueContainer) return;
    const amount = continueContainer.clientWidth * 0.75;
    continueContainer.scrollBy({
      left: direction === 'left' ? -amount : amount,
      behavior: 'smooth'
    });
  }

  function openAgeGate() {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('nox:open-age-gate'));
    }
  }
</script>

<svelte:head>
  {#if isAdultMode}
    <title>Adulto | Project Nox</title>
    <meta
      name="description"
      content="Seção exclusiva para leitores adultos no Project Nox."
    />
    <meta name="robots" content="noindex, nofollow" />
  {:else}
    <title>Início | Project Nox</title>
    <meta
      name="description"
      content="Leia seus mangás e manhwas favoritos no Project Nox com a melhor experiência de leitura, alta densidade e qualidade visual."
    />
  {/if}
</svelte:head>

{#if isGateBlocked}
  <div class="home-wrapper">
    <div class="home-content gate-wrapper">
      <section class="adult-gate-panel" aria-labelledby="adult-access-title">
        <div class="gate-icon-wrap">
          <ShieldAlert size={36} />
        </div>
        <span class="gate-badge">CLASSIFICAÇÃO +18</span>
        {#if data?.accessReason === 'MINOR'}
          <h1 id="adult-access-title" class="gate-title">Área restrita a maiores de 18 anos</h1>
          <p class="gate-desc">
            Seu acesso atual está configurado como menor de 18 anos. Obras e prévias adultas permanecem bloqueadas nesta sessão.
          </p>
          <div class="gate-actions">
            <a href="/" class="gate-btn-primary">Voltar para o Início</a>
          </div>
        {:else}
          <h1 id="adult-access-title" class="gate-title">Confirme sua idade para acessar a área +18</h1>
          <p class="gate-desc">
            Nenhuma prévia, capa ou título adulto é exibido antes da confirmação de maioridade. Confirme que você tem 18 anos ou mais para continuar.
          </p>
          <div class="gate-actions">
            <button type="button" class="gate-btn-primary" onclick={openAgeGate}>
              Confirmar idade (+18)
            </button>
            <a href="/" class="gate-btn-secondary">Voltar para o Início</a>
          </div>
        {/if}
      </section>
    </div>
  </div>
{:else}
  <div class="home-wrapper">
    <!-- 1. Editorial Hero Carousel (Large Cover on Left + Full-Bleed Atmospheric Backdrop) -->
    {#if heroWorks && heroWorks.length > 0}
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        class="hero-interaction-shell"
        onpointerdown={markHeroInteraction}
        onwheel={markHeroInteraction}
        onkeydown={markHeroInteraction}
        ontouchstart={markHeroInteraction}
      >
        <HeroCarousel bind:this={heroCarouselRef} works={heroWorks} continueReading={data.recent} {mode} />
      </div>
    {:else if isAdultMode}
      <div class="home-content empty-hero-container">
        <div class="empty-hero-banner">
          <BookOpen size={28} />
          <div>
            <h2>Nenhum destaque +18 disponível neste momento</h2>
            <p>Novas obras adultas elegíveis entrarão automaticamente na rotação do carrossel.</p>
          </div>
        </div>
      </div>
    {/if}

    <div class="home-content">
      <!-- 2. Continue Reading (Strictly for authenticated readers with active reading progress) -->
      {#if data.recent && data.recent.length > 0}
        <section class="section-block continue-section">
          <div class="section-header">
            <div class="title-cluster">
              <h2 class="section-title">
                <span class="title-accent-bar"></span>
                <span>Continuar Lendo</span>
              </h2>
              <span class="section-subtitle">
                {isAdultMode ? 'Suas leituras +18 em andamento' : 'De onde você parou'}
              </span>
            </div>

            <div class="header-right-tools">
              <div class="continue-nav-arrows">
                <button
                  class="arrow-btn"
                  onclick={() => scrollContinue('left')}
                  disabled={!canScrollContinueLeft}
                  aria-label="Rolar para a esquerda"
                >
                  <ChevronLeft size={18} />
                </button>
                <button
                  class="arrow-btn"
                  onclick={() => scrollContinue('right')}
                  disabled={!canScrollContinueRight}
                  aria-label="Rolar para a direita"
                >
                  <ChevronRight size={18} />
                </button>
              </div>

              <a href="/historico" class="view-all-link">
                <span>Histórico</span>
                <ArrowRight size={14} />
              </a>
            </div>
          </div>

          <div
            class="continue-track"
            bind:this={continueContainer}
            use:bindContinueScroll
          >
            {#each data.recent as item, idx (item.workId)}
              {@const isAdult = isAdultMode || isAdultWork(item)}
              {@const effectiveBlur = isAdult && (data.blurNsfw ?? true)}
              <a href={item.destinationUrl} class="continue-card">
                <div class="continue-thumb">
                  {#if item.coverId}
                    <img
                      use:fallbackCover
                      src={resolveCoverUrl(item.coverId, item.workSlug, item.workId, 'micro')}
                      alt={item.workTitle}
                      width="64"
                      height="90"
                      class="thumb-img"
                      class:blurred-cover={effectiveBlur}
                      loading={idx < 6 ? 'eager' : 'lazy'}
                      decoding="async"
                    />
                  {:else}
                    <div class="thumb-placeholder">NOX</div>
                  {/if}
                  {#if isAdult}
                    <span class="adult-badge-mini">+18</span>
                  {/if}
                </div>
                <div class="continue-meta">
                  <strong class="continue-work-title" title={decodeHtmlEntities(item.workTitle)}>
                    {decodeHtmlEntities(item.workTitle)}
                  </strong>
                  <span class="continue-ch-info">{item.progressText}</span>
                  <span class="continue-cta">{item.actionLabel}</span>
                </div>
              </a>
            {/each}
          </div>
        </section>
      {/if}

      <!-- 3. Novas Obras (Horizontal Shelf of Proportional Covers) -->
      {#if data.works && data.works.length > 0}
        <WorkShelf
          bind:this={novasShelf}
          title="Novas Obras"
          subtitle={isAdultMode
            ? 'Obras +18 adicionadas recentemente ao catálogo'
            : 'Adicionadas recentemente ao catálogo'}
          works={data.works}
          loadMoreSort="latest"
          shelfIndex={0}
          {mode}
        />
      {:else if isAdultMode}
        <section class="section-block">
          <div class="section-header">
            <div class="title-cluster">
              <h2 class="section-title">
                <span class="title-accent-bar"></span>
                <span>Novas Obras</span>
              </h2>
              <span class="section-subtitle">Obras +18 adicionadas recentemente ao catálogo</span>
            </div>
          </div>
          <div class="empty-section-card">
            <p>Nenhuma obra +18 encontrada no catálogo no momento.</p>
          </div>
        </section>
      {/if}

      <!-- 4. Em alta (leitores unicos reais: semana, ascensao, mes) -->
      {#if data.mostReadWorks && data.mostReadWorks.length >= 2}
        <WorkShelf
          bind:this={emAltaShelf}
          title="Em alta"
          subtitle={isAdultMode
            ? 'Obras +18 em destaque pelos leitores'
            : 'Obras em destaque pelos leitores'}
          works={data.mostReadWorks}
          shelfIndex={1}
          endpoint="/api/trending"
          periods={[
            { key: 'week', label: 'Semanal' },
            { key: 'month', label: 'Mensal' },
            { key: 'total', label: 'Total' }
          ]}
          {mode}
        />
      {/if}

      <!-- 5. Lançamentos (Single Wide Column High-Density Feed) -->
      <RecentReleases
        releases={data.recentReleases}
        loadError={data.loadError}
        isStale={data.isStale}
        {mode}
      />
    </div>
  </div>
{/if}

<style>
  .home-wrapper {
    display: flex;
    flex-direction: column;
    width: 100%;
    min-height: auto;
    overflow-x: hidden;
  }

  .home-content {
    max-width: 1440px;
    margin: 0 auto;
    padding: 1.5rem 2rem 2rem;
    width: 100%;
  }

  .gate-wrapper {
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 68vh;
  }

  .adult-gate-panel {
    max-width: 520px;
    width: 100%;
    padding: 2.5rem 2rem;
    border-radius: 20px;
    background: rgba(15, 18, 29, 0.92);
    border: 1px solid rgba(181, 154, 245, 0.22);
    box-shadow: 0 24px 60px rgba(0, 0, 0, 0.7);
    text-align: center;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.9rem;
  }

  .gate-icon-wrap {
    width: 68px;
    height: 68px;
    border-radius: 18px;
    display: flex;
    align-items: center;
    justify-content: center;
    background: rgba(220, 38, 38, 0.14);
    border: 1px solid rgba(248, 113, 113, 0.35);
    color: #fca5a5;
  }

  .gate-badge {
    font-size: 0.72rem;
    font-weight: 800;
    letter-spacing: 0.14em;
    color: #fca5a5;
  }

  .gate-title {
    margin: 0;
    font-family: 'Manrope', -apple-system, BlinkMacSystemFont, sans-serif;
    font-size: clamp(1.35rem, 2.5vw, 1.75rem);
    font-weight: 800;
    color: #ffffff;
    letter-spacing: -0.02em;
  }

  .gate-desc {
    margin: 0;
    font-size: 0.95rem;
    line-height: 1.6;
    color: #a3a9bc;
  }

  .gate-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 0.75rem;
    margin-top: 0.5rem;
    width: 100%;
  }

  .gate-btn-primary,
  .gate-btn-secondary {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: 44px;
    padding: 0.75rem 1.35rem;
    border-radius: 12px;
    font-size: 0.92rem;
    font-weight: 700;
    text-decoration: none;
    cursor: pointer;
    transition: background-color 0.2s ease, color 0.2s ease, filter 0.2s ease, transform 0.2s ease;
  }

  .gate-btn-primary {
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: linear-gradient(135deg, #8b5cf6, #6d28d9);
    color: #ffffff;
  }

  .gate-btn-primary:hover {
    filter: brightness(1.08);
    transform: translateY(-1px);
  }

  .gate-btn-secondary {
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(255, 255, 255, 0.04);
    color: #d6d9e4;
  }

  .gate-btn-secondary:hover {
    background: rgba(255, 255, 255, 0.09);
    color: #ffffff;
  }

  .empty-hero-container {
    padding-bottom: 0;
  }

  .empty-hero-banner,
  .empty-section-card {
    display: flex;
    align-items: center;
    gap: 1rem;
    padding: 1.35rem 1.5rem;
    border-radius: 16px;
    background: rgba(14, 17, 29, 0.85);
    border: 1px solid rgba(255, 255, 255, 0.08);
    color: #b7bdd0;
  }

  .empty-hero-banner h2 {
    margin: 0 0 0.25rem;
    font-size: 1.05rem;
    color: #ffffff;
  }

  .empty-hero-banner p,
  .empty-section-card p {
    margin: 0;
    font-size: 0.9rem;
    color: #8f97aa;
  }

  .section-block {
    margin-bottom: 3rem;
  }

  .section-header {
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    gap: 1rem;
    margin-bottom: 1.25rem;
    padding-bottom: 0.75rem;
    border-bottom: 1px solid rgba(255, 255, 255, 0.07);
  }

  .title-cluster {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }

  .section-title {
    margin: 0;
    display: flex;
    align-items: center;
    gap: 0.65rem;
    font-family: 'Manrope', -apple-system, BlinkMacSystemFont, sans-serif;
    font-size: 1.65rem;
    font-weight: 850;
    color: #ffffff;
    letter-spacing: -0.025em;
  }

  .title-accent-bar {
    width: 4px;
    height: 1.35rem;
    border-radius: 2px;
    background: linear-gradient(180deg, #dfc28d 0%, #b89552 100%);
    box-shadow: 0 0 10px rgba(223, 194, 141, 0.4);
  }

  .section-subtitle {
    font-size: 0.85rem;
    font-weight: 500;
    color: #8c93a8;
  }

  .view-all-link {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    font-size: 0.88rem;
    font-weight: 600;
    color: #8e95a5;
    text-decoration: none;
    transition: color 0.2s ease;
  }

  .view-all-link:hover {
    color: #dfc28d;
  }

  .header-right-tools {
    display: flex;
    align-items: center;
    gap: 1.25rem;
  }

  .continue-nav-arrows {
    display: flex;
    align-items: center;
    gap: 0.4rem;
  }

  .arrow-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    border-radius: 8px;
    background: #111420;
    border: 1px solid rgba(255, 255, 255, 0.08);
    color: #cbd5e1;
    cursor: pointer;
    transition: background-color 0.2s ease, border-color 0.2s ease, color 0.2s ease, opacity 0.2s ease;
  }

  .arrow-btn:hover:not(:disabled) {
    background: #181c2c;
    border-color: rgba(181, 154, 245, 0.3);
    color: #ffffff;
  }

  .arrow-btn:disabled {
    opacity: 0.3;
    cursor: default;
  }

  /* Continue Reading Horizontal Track */
  .continue-track {
    display: flex;
    gap: 1rem;
    overflow-x: auto;
    scroll-snap-type: x mandatory;
    scrollbar-width: none;
    -ms-overflow-style: none;
    padding: 4px 2px 14px;
  }

  .continue-track::-webkit-scrollbar {
    display: none;
  }

  .continue-card {
    flex: 0 0 320px;
    height: 116px;
    box-sizing: border-box;
    scroll-snap-align: start;
    display: flex;
    align-items: center;
    gap: 1rem;
    padding: 0.85rem;
    background: #0e111d;
    border: 1px solid rgba(255, 255, 255, 0.06);
    border-radius: 12px;
    text-decoration: none;
    transition: background-color 0.25s cubic-bezier(0.16, 1, 0.3, 1), border-color 0.25s cubic-bezier(0.16, 1, 0.3, 1), box-shadow 0.25s cubic-bezier(0.16, 1, 0.3, 1), transform 0.25s cubic-bezier(0.16, 1, 0.3, 1);
  }

  .continue-card:hover {
    background: rgba(20, 24, 38, 0.95);
    border-color: rgba(223, 194, 141, 0.35);
    box-shadow: 0 8px 24px -4px rgba(0, 0, 0, 0.7), 0 0 16px -2px rgba(223, 194, 141, 0.15);
    transform: translateY(-2px);
  }

  .continue-thumb {
    position: relative;
    flex-shrink: 0;
    width: 62px;
    height: 88px;
    border-radius: 8px;
    overflow: hidden;
    background: #11131c;
    border: 1px solid rgba(255, 255, 255, 0.08);
  }

  .blurred-cover {
    filter: blur(14px) brightness(0.65);
    transform: scale(1.15);
  }

  .adult-badge-mini {
    position: absolute;
    top: 4px;
    left: 4px;
    background: #dc2626;
    color: #ffffff;
    font-size: 9px;
    font-weight: 800;
    padding: 1px 4px;
    border-radius: 3px;
    letter-spacing: 0.04em;
    z-index: 2;
  }

  .thumb-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }

  .thumb-placeholder {
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    font-family: 'Manrope', sans-serif;
    font-size: 0.8rem;
    font-weight: 800;
    color: #dfc28d;
    background: #161826;
  }

  .continue-meta {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    min-width: 0;
    flex: 1;
  }

  .continue-work-title {
    color: #ffffff;
    font-size: 0.96rem;
    font-weight: 700;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: normal;
    line-height: 1.3;
    min-height: 2.6em;
  }

  .continue-ch-info {
    color: #8f97aa;
    font-size: 0.82rem;
    font-weight: 500;
  }

  .continue-cta {
    color: #dfc28d;
    font-size: 0.8rem;
    font-weight: 650;
    letter-spacing: 0.02em;
    margin-top: 0.1rem;
    display: inline-flex;
    align-items: center;
  }

  .continue-card:hover .continue-cta {
    color: #f1dfba;
  }

  @media (max-width: 640px) {
    .home-content {
      padding: 1.8rem 1rem 3.5rem;
    }

    .continue-nav-arrows {
      display: none;
    }

    .continue-track {
      margin: 0 -1rem;
      padding: 0.25rem 1rem 0.85rem;
      gap: 0.85rem;
    }

    .continue-card {
      flex: 0 0 82%;
      min-width: 270px;
      max-width: 85vw;
    }

    .section-title {
      font-size: 1.35rem;
    }
  }
</style>
