<script lang="ts">
  import { onMount, onDestroy, untrack } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import { getAdaptiveBudget, subscribePerfTier, type AdaptiveBudget } from '$lib/perf-tier';
  import {
    BookOpen,
    ChevronLeft,
    ChevronRight,
    Info,
    Sparkles,
    AlertTriangle,
    Eye
  } from '@lucide/svelte';
  import type { Work } from '$lib/types';
  import { kindLabels } from '$lib/types';
  import { isAdultWork, type HomeMode } from '$lib/adult-classification';
  import { page } from '$app/state';
  import { resolveCoverUrl, resolveOriginalCoverUrl, coverVariantUrl } from '$lib/covers';
  import { decodeHtmlEntities } from '$lib/html-entities';

  type HeroWork = Work & {
    chapter_count?: number | null;
    tags?: Array<string | { slug?: string; name?: string }>;
  };

  type Props = {
    works: HeroWork[];
    continueReading?: Array<{
      workId: string;
      chapterId: string;
      destinationUrl: string;
    }>;
    mode?: HomeMode;
  };

  let { works = [], continueReading = [], mode = 'NORMAL' }: Props = $props();

  let currentIndex = $state(0);
  let lastScopeKey = untrack(() => `${mode}:${works[0]?.id ?? ''}:${works.length}`);
  $effect(() => {
    const scopeKey = `${mode}:${works[0]?.id ?? ''}:${works.length}`;
    if (scopeKey !== lastScopeKey) {
      lastScopeKey = scopeKey;
      currentIndex = 0;
      remainingMs = SLIDE_DURATION_MS;
    }
    syncAutoplayTimer();
  });

  export function getCurrentIndex(): number {
    return currentIndex;
  }

  export function setCurrentIndex(idx: number): void {
    if (!works.length) {
      currentIndex = 0;
      return;
    }
    const normalized = ((Math.trunc(idx) % works.length) + works.length) % works.length;
    lastScopeKey = `${mode}:${works[0]?.id ?? ''}:${works.length}`;
    currentIndex = normalized;
    remainingMs = SLIDE_DURATION_MS;
    resetAutoplayTimer();
  }

  let isPaused = $state(false);
  let touchStartX = $state(0);
  let touchStartY = $state(0);
  let touchEndX = $state(0);
  let prefersReducedMotion = $state(false);
  let isDocHidden = $state(typeof document !== 'undefined' ? document.hidden : false);
  let isMobileViewport = $state(false);
  let perfBudget = $state<AdaptiveBudget>(getAdaptiveBudget());
  let slideDirection = $state<1 | -1>(1);
  let tiltRafId: number | null = null;
  let activeCardEl: HTMLElement | null = null;

  // Smooth continuous progress & auto-advance (3.8s per slide via pure CSS keyframe + single setTimeout)
  const SLIDE_DURATION_MS = 3800;
  let remainingMs = SLIDE_DURATION_MS;
  let slideStartedAt = 0;
  let slideTimer: ReturnType<typeof setTimeout> | null = null;
  let carouselSection: HTMLElement | null = $state(null);
  let isIntersecting = $state(true);
  let animationActive = $derived(
    !isPaused && isIntersecting && !prefersReducedMotion && !isDocHidden && works.length > 1
  );
  const isLowTier = $derived(perfBudget.tier <= 1 || prefersReducedMotion || isMobileViewport);

  // Active work & adjacent works for multi-depth 3D stage
  let currentWork = $derived(works.length > 0 ? works[currentIndex % works.length] : null);
  let prevWork = $derived(
    works.length > 1 ? works[(currentIndex - 1 + works.length) % works.length] : null
  );
  let nextWork = $derived(
    works.length > 1 ? works[(currentIndex + 1) % works.length] : null
  );

  function heroVariant(width: number): string | null {
    const work: any = currentWork;
    return coverVariantUrl(work?.cover_id || work?.coverId, width, 4);
  }

  function resolveHeroCoverVariant(work: Work | null | undefined, width: 325 | 650 = 650): string {
    if (!work) return '';
    const rawCoverId = work.cover_id || (work as any).coverId;
    return (
      coverVariantUrl(rawCoverId, width, 4) ??
      resolveCoverUrl(rawCoverId, work.slug, work.id, { size: 'hero' })
    );
  }

  let heroCover = $derived(
    currentWork
      ? resolveCoverUrl(currentWork.cover_id || (currentWork as any).coverId, currentWork.slug, currentWork.id, {
          size: 'hero'
        })
      : ''
  );

  let prevCover = $derived(resolveHeroCoverVariant(prevWork, 325));

  let nextCover = $derived(resolveHeroCoverVariant(nextWork, 325));

  let isAdult = $derived(Boolean(currentWork && (mode === 'ADULT' || isAdultWork(currentWork))));
  let effectiveBlur = $derived(isAdult && (page.data?.blurNsfw ?? true));
  let prevEffectiveBlur = $derived(
    Boolean(prevWork && (mode === 'ADULT' || isAdultWork(prevWork)) && (page.data?.blurNsfw ?? true))
  );
  let nextEffectiveBlur = $derived(
    Boolean(nextWork && (mode === 'ADULT' || isAdultWork(nextWork)) && (page.data?.blurNsfw ?? true))
  );

  // Check if current featured work has reading progress
  let progressItem = $derived(
    currentWork
      ? continueReading.find(
          (c: { workId: string; destinationUrl: string }) => c.workId === currentWork.id
        )
      : null
  );

  function formatViews(n?: number): string {
    if (!n) return '0';
    if (n >= 1_000_000) return (n / 1_000_000).toFixed(1).replace('.0', '') + 'M';
    if (n >= 1_000) return (n / 1_000).toFixed(1).replace('.0', '') + 'k';
    return String(n);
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
    return {
      destroy() {
        node.removeEventListener('error', onError);
      }
    };
  }

  const preloadedCovers = new SvelteSet<string>();
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- bounded internal Image decode cache
  const decodedHeroCache = new Map<string, HTMLImageElement>();
  const MAX_DECODED_HERO_CACHE = 8;

  function preloadCoverUrl(url: string) {
    if (!url || typeof window === 'undefined' || typeof Image === 'undefined') return;
    if (decodedHeroCache.has(url)) {
      const hit = decodedHeroCache.get(url)!;
      decodedHeroCache.delete(url);
      decodedHeroCache.set(url, hit);
      return;
    }
    preloadedCovers.add(url);
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    if (typeof img.decode === 'function') {
      img.decode().catch(() => {});
    }
    if (decodedHeroCache.size >= MAX_DECODED_HERO_CACHE) {
      const oldest = decodedHeroCache.keys().next().value;
      if (oldest) decodedHeroCache.delete(oldest);
    }
    decodedHeroCache.set(url, img);
  }

  function preloadCover(work: Work | null | undefined, widthOverride?: 325 | 650) {
    if (!work || typeof window === 'undefined') return;
    const width: 325 | 650 = widthOverride ?? (window.innerWidth <= 640 ? 325 : 650);
    preloadCoverUrl(resolveHeroCoverVariant(work, width));
  }

  function preloadWindow(index: number) {
    if (!works || works.length === 0) return;
    const len = works.length;
    const lowNetOrTier0 = perfBudget.tier === 0 || perfBudget.saveData || perfBudget.isUltraSlowNetwork;
    // Active slide at adaptive width
    preloadCover(works[index % len], lowNetOrTier0 || isMobileViewport ? 325 : 650);
    if (len <= 1) return;

    const nextIdx = (index + 1) % len;
    if (lowNetOrTier0 || isMobileViewport) {
      preloadCover(works[nextIdx], 325);
      return;
    }
    // Desktop non-SaveData: warm next slide at both 325w (deck) & 650w (hero)
    preloadCover(works[nextIdx], 325);
    preloadCover(works[nextIdx], 650);
    if (perfBudget.tier >= 2 && len > 2) {
      preloadCover(works[(index - 1 + len) % len], 325);
      if (len > 3) preloadCover(works[(index + 2) % len], 325);
    }
  }

  function nextSlide(userTriggered = true) {
    if (works.length <= 1) return;
    slideDirection = 1;
    currentIndex = (currentIndex + 1) % works.length;
    resetCardTilt();
    remainingMs = SLIDE_DURATION_MS;
    preloadWindow(currentIndex);
    if (userTriggered) {
      resetAutoplayTimer();
    } else {
      syncAutoplayTimer();
    }
  }

  function prevSlide(userTriggered = true) {
    if (works.length <= 1) return;
    slideDirection = -1;
    currentIndex = (currentIndex - 1 + works.length) % works.length;
    resetCardTilt();
    remainingMs = SLIDE_DURATION_MS;
    preloadWindow(currentIndex);
    if (userTriggered) {
      resetAutoplayTimer();
    } else {
      syncAutoplayTimer();
    }
  }

  function handleKeyDown(e: KeyboardEvent) {
    if (e.key === 'ArrowLeft') {
      prevSlide(true);
    } else if (e.key === 'ArrowRight') {
      nextSlide(true);
    }
  }

  function resetCardTilt(card?: HTMLElement | null) {
    if (tiltRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(tiltRafId);
      tiltRafId = null;
    }
    const target = card || activeCardEl;
    if (!target) return;
    target.style.setProperty('--tilt-x', isLowTier ? '0deg' : '3deg');
    target.style.setProperty('--tilt-y', isLowTier ? '0deg' : '1deg');
    target.style.setProperty('--glare-opacity', '0');
  }

  function handleCardMouseMove(e: MouseEvent) {
    if (isLowTier) return;
    const card = e.currentTarget as HTMLElement;
    activeCardEl = card;
    const rect = card.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    if (tiltRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(tiltRafId);
    }
    tiltRafId = requestAnimationFrame(() => {
      tiltRafId = null;
      const centerX = rect.width / 2;
      const centerY = rect.height / 2;
      const tiltX = -((y - centerY) / centerY) * 7;
      const tiltY = ((x - centerX) / centerX) * 8;
      card.style.setProperty('--tilt-x', `${tiltX.toFixed(2)}deg`);
      card.style.setProperty('--tilt-y', `${tiltY.toFixed(2)}deg`);
      card.style.setProperty('--glare-x', `${((x / rect.width) * 100).toFixed(1)}%`);
      card.style.setProperty('--glare-y', `${((y / rect.height) * 100).toFixed(1)}%`);
      card.style.setProperty('--glare-opacity', '0.28');
    });
  }

  function handleCardMouseLeave(e: MouseEvent) {
    resetCardTilt(e.currentTarget as HTMLElement);
  }

  function shouldAnimate(): boolean {
    return (
      !isPaused &&
      isIntersecting &&
      !prefersReducedMotion &&
      works.length > 1 &&
      !isDocHidden
    );
  }

  function stopAutoplayTimer(preserveRemaining = true) {
    if (slideTimer !== null) {
      clearTimeout(slideTimer);
      slideTimer = null;
      if (preserveRemaining && typeof performance !== 'undefined' && slideStartedAt > 0) {
        remainingMs = Math.max(0, remainingMs - (performance.now() - slideStartedAt));
      }
    }
  }

  function syncAutoplayTimer() {
    if (!shouldAnimate()) {
      stopAutoplayTimer(true);
      return;
    }
    if (slideTimer === null && typeof setTimeout !== 'undefined') {
      slideStartedAt = typeof performance !== 'undefined' ? performance.now() : 0;
      const delay = Math.max(50, remainingMs);
      slideTimer = setTimeout(() => {
        slideTimer = null;
        remainingMs = SLIDE_DURATION_MS;
        nextSlide(false);
      }, delay);
    }
  }

  function resetAutoplayTimer() {
    stopAutoplayTimer(false);
    remainingMs = SLIDE_DURATION_MS;
    syncAutoplayTimer();
  }

  function pauseAutoplay() {
    isPaused = true;
    stopAutoplayTimer(true);
  }

  function resumeAutoplay() {
    isPaused = false;
    syncAutoplayTimer();
  }

  function handleTouchStart(e: TouchEvent) {
    const touch = e.changedTouches[0];
    if (!touch) return;
    touchStartX = touch.screenX;
    touchStartY = touch.screenY;
    pauseAutoplay();
  }

  function handleTouchEnd(e: TouchEvent) {
    const touch = e.changedTouches[0];
    if (!touch) {
      resumeAutoplay();
      return;
    }
    touchEndX = touch.screenX;
    const diffX = touchStartX - touchEndX;
    const diffY = touchStartY - touch.screenY;
    if (Math.abs(diffX) > 44 && Math.abs(diffX) > Math.abs(diffY) * 1.25) {
      if (diffX > 0) {
        nextSlide(true);
      } else {
        prevSlide(true);
      }
    }
    resumeAutoplay();
  }

  function handleVisibilityChange() {
    isDocHidden = document.hidden;
    if (isDocHidden) {
      stopAutoplayTimer(true);
    } else {
      syncAutoplayTimer();
    }
  }

  let carouselObserver: IntersectionObserver | null = null;
  let motionMediaQuery: MediaQueryList | null = null;
  let mobileMediaQuery: MediaQueryList | null = null;
  let handleMotionChange: ((ev: MediaQueryListEvent) => void) | null = null;
  let handleMobileChange: ((ev: MediaQueryListEvent) => void) | null = null;
  let unsubPerfTier: (() => void) | null = null;

  onMount(() => {
    perfBudget = getAdaptiveBudget();
    unsubPerfTier = subscribePerfTier((_, b) => {
      perfBudget = b;
    });
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      mobileMediaQuery = window.matchMedia('(max-width: 768px)');
      isMobileViewport = mobileMediaQuery.matches;
      handleMobileChange = (ev: MediaQueryListEvent) => {
        isMobileViewport = ev.matches;
      };
      mobileMediaQuery.addEventListener('change', handleMobileChange);

      motionMediaQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
      prefersReducedMotion = motionMediaQuery.matches;
      handleMotionChange = (ev: MediaQueryListEvent) => {
        prefersReducedMotion = ev.matches;
        if (ev.matches) {
          resetCardTilt();
          stopAutoplayTimer(true);
        } else {
          syncAutoplayTimer();
        }
      };
      motionMediaQuery.addEventListener('change', handleMotionChange);
    }
    preloadWindow(currentIndex);
    isDocHidden = document.hidden;
    document.addEventListener('visibilitychange', handleVisibilityChange);

    if (typeof IntersectionObserver !== 'undefined' && carouselSection) {
      carouselObserver = new IntersectionObserver(
        (entries) => {
          isIntersecting = entries[0].isIntersecting;
          syncAutoplayTimer();
        },
        { threshold: 0.05 }
      );
      carouselObserver.observe(carouselSection);
    }

    syncAutoplayTimer();
  });

  onDestroy(() => {
    if (tiltRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(tiltRafId);
      tiltRafId = null;
    }
    if (unsubPerfTier) {
      unsubPerfTier();
      unsubPerfTier = null;
    }
    decodedHeroCache.clear();
    if (carouselObserver) {
      carouselObserver.disconnect();
      carouselObserver = null;
    }
    stopAutoplayTimer(false);
    if (mobileMediaQuery && handleMobileChange) {
      mobileMediaQuery.removeEventListener('change', handleMobileChange);
      mobileMediaQuery = null;
      handleMobileChange = null;
    }
    if (motionMediaQuery && handleMotionChange) {
      motionMediaQuery.removeEventListener('change', handleMotionChange);
      motionMediaQuery = null;
      handleMotionChange = null;
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    }
  });
</script>

<svelte:head>
  {#if heroCover}
    <link rel="preload" as="image" href={heroVariant(650) ?? heroCover} imagesrcset={`${heroVariant(325) ?? heroCover} 325w, ${heroVariant(650) ?? heroCover} 650w`} imagesizes="(max-width: 640px) 260px, 325px" fetchpriority="high" />
  {/if}
</svelte:head>

{#if currentWork}
  <section
    class="hero-carousel"
    class:low-tier={perfBudget.tier <= 1 || prefersReducedMotion}
    bind:this={carouselSection}
    aria-label="Destaques da Plataforma"
    tabindex="0"
    role="region"
    aria-roledescription="carousel"
    style="--slide-dir: {slideDirection};"
    onkeydown={handleKeyDown}
    onmouseenter={pauseAutoplay}
    onmouseleave={resumeAutoplay}
    ontouchstart={handleTouchStart}
    ontouchend={handleTouchEnd}
    ontouchcancel={resumeAutoplay}
  >
    <!-- Subtle Atmospheric Backdrop without Blocking Canvas Particles -->
    <div class="backdrop-wrapper" aria-hidden="true">
      <div class="backdrop-radial-glow"></div>
    </div>

    <div class="hero-container">
      <div class="hero-stage">
        <!-- LEFT: 3D Spatial Deck (Previous, Active, Next in 3D Depth) -->
        <div class="hero-cover-stage" aria-label="Apresentação em profundidade 3D">
          {#if !isMobileViewport && prevWork && works.length > 2}
            {#key prevWork.id}
              <!-- PREVIOUS COVER (Background Left) -->
              <button
                type="button"
                class="deck-card deck-prev"
                onclick={() => prevSlide(true)}
                aria-label={`Ver obra anterior: ${decodeHtmlEntities(prevWork.title)}`}
              >
                <img
                  src={prevCover}
                  alt={decodeHtmlEntities(prevWork.title)}
                  width="260"
                  height="372"
                  class="deck-img"
                  class:blurred-cover={prevEffectiveBlur}
                  loading="eager"
                  decoding="async"
                  use:fallbackCover
                />
                <div class="deck-shadow-veil"></div>
              </button>
            {/key}
          {/if}

          <!-- ACTIVE FEATURED COVER (Foreground Center) -->
          <div class="hero-active-slot">
            {#key currentWork.id}
              <div
                class="deck-card deck-active hero-active-card"
                onmousemove={handleCardMouseMove}
                onmouseleave={handleCardMouseLeave}
              >
                <a
                  href="/obra/{currentWork.slug}"
                  class="active-card-inner"
                  data-sveltekit-preload-data="tap"
                  tabindex="-1"
                  aria-label={`Ler obra em destaque: ${decodeHtmlEntities(currentWork.title)}`}
                >
                  <img
                    src={heroVariant(650) ?? heroCover}
                    srcset={`${heroVariant(325) ?? heroCover} 325w, ${heroVariant(650) ?? heroCover} 650w`}
                    sizes="(max-width: 640px) 260px, 325px"
                    alt={decodeHtmlEntities(currentWork.title)}
                    class="cover-img"
                    class:blurred-cover={effectiveBlur}
                    width="325"
                    height="465"
                    loading="eager"
                    fetchpriority="high"
                    decoding="async"
                    use:fallbackCover
                  />

                  <!-- Glare Overlay -->
                  {#if !isLowTier}
                    <div class="cover-glare"></div>
                  {/if}

                  <!-- Badges on Cover -->
                  {#if isAdult}
                    <span class="adult-badge-hero">+18</span>
                  {/if}

                  {#if effectiveBlur}
                    <div class="nsfw-overlay-hero">
                      <div class="nsfw-tag-hero">
                        <AlertTriangle size={15} />
                        <span>CONTEÚDO +18</span>
                      </div>
                    </div>
                  {/if}

                  {#if currentWork.views_total}
                    <div class="cover-views-badge" title="{currentWork.views_total} visualizações">
                      <Eye size={12} />
                      <span>{formatViews(currentWork.views_total)}</span>
                    </div>
                  {/if}

                  <div class="cover-edge-accent"></div>
                  <div class="cover-gloss"></div>
                </a>
              </div>
            {/key}
          </div>

          {#if !isMobileViewport && nextWork && works.length > 1}
            {#key nextWork.id}
              <!-- NEXT COVER (Background Right) -->
              <button
                type="button"
                class="deck-card deck-next"
                onclick={() => nextSlide(true)}
                aria-label={`Ver próxima obra: ${decodeHtmlEntities(nextWork.title)}`}
              >
                <img
                  src={nextCover}
                  alt={decodeHtmlEntities(nextWork.title)}
                  width="260"
                  height="372"
                  class="deck-img"
                  class:blurred-cover={nextEffectiveBlur}
                  loading="eager"
                  decoding="async"
                  use:fallbackCover
                />
                <div class="deck-shadow-veil"></div>
              </button>
            {/key}
          {/if}
        </div>

        <!-- RIGHT: Editorial Info, Badges, Title, Synopsis, and CTAs (Synchronized Single-Node Enter) -->
        <div class="hero-info-slot">
          {#key currentWork.id}
            <div class="hero-info-col">
              <!-- Badges Cluster -->
              <div class="badges-row">
                <span class="badge-destaque">
                  <Sparkles size={13} class="sparkle-anim" />
                  <span>EM DESTAQUE</span>
                </span>

                <span class="badge-kind">
                  {kindLabels[currentWork.kind] || currentWork.kind || 'Mangá'}
                </span>

                <span class="badge-status">
                  <span class="status-dot"></span>
                  {currentWork.status === 'ONGOING' ? 'Em andamento' : 'Completo'}{#if currentWork.chapter_count} · {currentWork.chapter_count === 1 ? '1 capítulo' : `${currentWork.chapter_count} capítulos`}{/if}
                </span>

                {#if currentWork.year}
                  <span class="badge-year">{currentWork.year}</span>
                {/if}

                {#if isAdult}
                  <span class="badge-age" aria-label="Classificação 18 anos" title="Conteúdo adulto (+18)">+18</span>
                {/if}
              </div>

              <!-- Hero Title -->
              <h1 class="hero-title">
                <a href="/obra/{currentWork.slug}" title={decodeHtmlEntities(currentWork.title)}>
                  {decodeHtmlEntities(currentWork.title)}
                </a>
              </h1>

              <!-- Synopsis (Directly below title, authors removed) -->
              {#if currentWork.synopsis}
                <p class="hero-synopsis">
                  {decodeHtmlEntities(currentWork.synopsis)}
                </p>
              {/if}

              {#if currentWork.tags && currentWork.tags.length > 0}
                <ul class="hero-tags" aria-label="Gêneros">
                  {#each currentWork.tags.slice(0, 3) as tag, idx (typeof tag === 'string' ? `${idx}:${tag}` : (tag.slug || tag.name || idx))}
                    <li title={typeof tag === 'string' ? tag : tag.name}>
                      {typeof tag === 'string' ? tag : tag.name}
                    </li>
                  {/each}
                </ul>
              {/if}

              <!-- Action CTAs -->
              <div class="hero-actions">
                {#if progressItem}
                  <a href={progressItem.destinationUrl} class="btn-primary-hero">
                    <BookOpen size={18} />
                    <span>Continuar Leitura</span>
                  </a>
                {:else}
                  <a href="/obra/{currentWork.slug}" class="btn-primary-hero">
                    <BookOpen size={18} />
                    <span>Começar a Ler</span>
                  </a>
                {/if}

                <a href="/obra/{currentWork.slug}" class="btn-secondary-hero">
                  <Info size={17} />
                  <span>Ver Detalhes</span>
                </a>
              </div>
            </div>
          {/key}
        </div>
      </div>

      <!-- Cinematic Minimalist Progress & Navigation Controls -->
      {#if works.length > 1}
        <div class="carousel-cinematic-bar">
          <!-- Sleek Single Ambient Progress Track (Zero Number Clutter) -->
          <div
            class="progress-track-wrapper"
            role="progressbar"
            aria-label="Tempo restante da obra atual"
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div class="progress-track">
              {#key currentWork.id}
                <div
                  class="progress-fill"
                  class:running={!prefersReducedMotion && works.length > 1}
                  class:paused={!animationActive}
                ></div>
              {/key}
            </div>
          </div>

          <!-- Glass Chevron Navigation -->
          <div class="slider-nav-arrows">
            <button
              type="button"
              class="nav-arrow-btn"
              onclick={() => prevSlide(true)}
              aria-label="Obra anterior em destaque"
            >
              <ChevronLeft size={18} />
            </button>
            <button
              type="button"
              class="nav-arrow-btn"
              onclick={() => nextSlide(true)}
              aria-label="Próxima obra em destaque"
            >
              <ChevronRight size={18} />
            </button>
          </div>
        </div>
      {/if}
    </div>
  </section>
{/if}

<style>
  .hero-carousel {
    position: relative;
    width: 100%;
    min-height: 520px;
    padding: 2.2rem 0 2rem;
    overflow: hidden;
    background: transparent;
    display: flex;
    align-items: center;
    contain: layout style;
    touch-action: pan-y;
  }

  .hero-carousel:focus:not(:focus-visible) {
    outline: none;
  }

  .hero-carousel:focus-visible {
    outline: 2px solid rgba(181, 154, 245, 0.75);
    outline-offset: 4px;
    border-radius: 16px;
  }

  /* Full-Bleed Atmospheric Backdrop */
  .backdrop-wrapper {
    position: absolute;
    inset: 0;
    pointer-events: none;
    z-index: 1;
    overflow: hidden;
  }

  .backdrop-radial-glow {
    position: absolute;
    top: 15%;
    left: 20%;
    width: 650px;
    height: 650px;
    background: radial-gradient(
      circle,
      rgba(139, 92, 246, 0.08) 0%,
      rgba(99, 102, 241, 0.04) 45%,
      transparent 70%
    );
    pointer-events: none;
  }

  /* Container */
  .hero-container {
    position: relative;
    z-index: 2;
    width: 100%;
    max-width: 1440px;
    margin: 0 auto;
    padding: 0 2rem;
    display: flex;
    flex-direction: column;
    gap: 2rem;
  }

  /* Desktop Stage Layout: 3D Spatial Deck on LEFT, Editorial Info on RIGHT */
  .hero-stage {
    display: grid;
    grid-template-columns: 460px 1fr;
    gap: 3.5rem;
    align-items: center;
    min-height: 485px;
  }

  /* 3D Multi-Depth Cover Stage */
  .hero-cover-stage {
    position: relative;
    width: 460px;
    height: 485px;
    display: flex;
    align-items: center;
    justify-content: center;
    perspective: 1200px;
    perspective-origin: 50% 50%;
  }

  .deck-card {
    position: absolute;
    border-radius: 18px;
    overflow: hidden;
    transition: transform 0.45s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.45s ease, box-shadow 0.3s ease;
    transform-style: preserve-3d;
    backface-visibility: hidden;
  }

  /* PREVIOUS CARD (Tilted Left in 3D Depth) */
  .deck-prev {
    left: 10px;
    width: 250px;
    height: 365px;
    transform: translateX(-40px) translateZ(-160px) rotateY(30deg);
    opacity: 0.42;
    z-index: 1;
    cursor: pointer;
    border: 1px solid rgba(139, 92, 246, 0.25);
    box-shadow: -12px 18px 40px rgba(0, 0, 0, 0.85);
    background: #090a14;
    padding: 0;
  }

  .deck-prev:hover {
    opacity: 0.78;
    transform: translateX(-30px) translateZ(-110px) rotateY(22deg) scale(1.04);
    border-color: rgba(168, 85, 247, 0.5);
    box-shadow: -15px 22px 45px rgba(124, 58, 237, 0.35);
  }

  /* NEXT CARD (Tilted Right in 3D Depth) */
  .deck-next {
    right: 10px;
    width: 250px;
    height: 365px;
    transform: translateX(40px) translateZ(-160px) rotateY(-30deg);
    opacity: 0.42;
    z-index: 1;
    cursor: pointer;
    border: 1px solid rgba(139, 92, 246, 0.25);
    box-shadow: 12px 18px 40px rgba(0, 0, 0, 0.85);
    background: #090a14;
    padding: 0;
  }

  .deck-next:hover {
    opacity: 0.78;
    transform: translateX(30px) translateZ(-110px) rotateY(-22deg) scale(1.04);
    border-color: rgba(168, 85, 247, 0.5);
    box-shadow: 15px 22px 45px rgba(124, 58, 237, 0.35);
  }

  .deck-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }

  .deck-shadow-veil {
    position: absolute;
    inset: 0;
    background: linear-gradient(180deg, rgba(6, 7, 12, 0.15) 0%, rgba(6, 7, 12, 0.75) 100%);
    pointer-events: none;
    transition: opacity 0.3s ease;
  }

  .deck-card:hover .deck-shadow-veil {
    opacity: 0.3;
  }

  /* ACTIVE CARD (Center Foreground) */
  .hero-active-slot {
    position: relative;
    width: 325px;
    height: 465px;
    z-index: 10;
    display: grid;
    transform-style: preserve-3d;
  }

  .deck-active {
    --tilt-x: 3deg;
    --tilt-y: 1deg;
    --glare-x: 50%;
    --glare-y: 50%;
    --glare-opacity: 0;
    grid-area: 1 / 1;
    position: relative;
    width: 100%;
    height: 100%;
    z-index: 10;
    transform: translateZ(40px) rotateX(var(--tilt-x)) rotateY(var(--tilt-y));
    transition: transform 0.15s ease-out, box-shadow 0.3s ease;
    box-shadow:
      -10px 24px 55px -6px rgba(0, 0, 0, 0.95),
      0 0 45px -4px rgba(139, 92, 246, 0.28),
      0 0 25px -2px rgba(99, 102, 241, 0.2),
      0 0 0 1px rgba(255, 255, 255, 0.12);
    animation: heroCardEnter 190ms cubic-bezier(0.22, 1, 0.36, 1) both;
  }

  .hero-info-col {
    grid-area: 1 / 1;
    display: flex;
    flex-direction: column;
    gap: 1.35rem;
    max-width: 880px;
    min-width: 0;
    animation: heroInfoEnter 190ms cubic-bezier(0.22, 1, 0.36, 1) both;
  }

  @keyframes heroCardEnter {
    from {
      opacity: 0;
      transform: translate3d(calc(var(--slide-dir, 1) * 18px), 0, 40px) scale(0.985);
    }
    to {
      opacity: 1;
      transform: translateZ(40px) rotateX(var(--tilt-x, 3deg)) rotateY(var(--tilt-y, 1deg));
    }
  }

  @keyframes heroInfoEnter {
    from {
      opacity: 0;
      transform: translate3d(calc(var(--slide-dir, 1) * 14px), 0, 0);
    }
    to {
      opacity: 1;
      transform: translate3d(0, 0, 0);
    }
  }

  @keyframes heroFadeEnter {
    from { opacity: 0; }
    to { opacity: 1; }
  }

  .deck-active:hover {
    box-shadow:
      -14px 28px 65px -6px rgba(0, 0, 0, 0.98),
      0 0 55px 0px rgba(168, 85, 247, 0.38),
      0 0 35px 2px rgba(99, 102, 241, 0.28),
      0 0 0 1px rgba(181, 154, 245, 0.45);
  }

  .active-card-inner {
    position: relative;
    width: 100%;
    height: 100%;
    display: block;
    text-decoration: none;
    border-radius: 18px;
    overflow: hidden;
  }

  .cover-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }

  /* Specular Glare Effect */
  .cover-glare {
    position: absolute;
    inset: 0;
    pointer-events: none;
    background: radial-gradient(
      circle at var(--glare-x) var(--glare-y),
      rgba(255, 255, 255, 0.5) 0%,
      rgba(255, 255, 255, 0.15) 35%,
      transparent 70%
    );
    opacity: var(--glare-opacity);
    mix-blend-mode: overlay;
    transition: opacity 0.25s ease;
  }

  .cover-views-badge {
    position: absolute;
    top: 14px;
    right: 14px;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 0.28rem 0.65rem;
    border-radius: 8px;
    background: rgba(10, 12, 22, 0.92);
    border: 1px solid rgba(255, 255, 255, 0.15);
    color: #e2e8f0;
    font-size: 0.72rem;
    font-weight: 700;
    z-index: 5;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.5);
  }

  .adult-badge-hero {
    position: absolute;
    top: 14px;
    left: 14px;
    background: #dc2626;
    color: #ffffff;
    font-size: 0.75rem;
    font-weight: 850;
    padding: 0.25rem 0.65rem;
    border-radius: 6px;
    letter-spacing: 0.04em;
    box-shadow: 0 4px 12px rgba(220, 38, 38, 0.6);
    z-index: 5;
  }

  .nsfw-overlay-hero {
    position: absolute;
    inset: 0;
    background: rgba(6, 7, 12, 0.75);
    backdrop-filter: blur(8px);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 4;
  }

  .nsfw-tag-hero {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.5rem 1rem;
    border-radius: 9999px;
    background: rgba(220, 38, 38, 0.25);
    border: 1px solid #dc2626;
    color: #fca5a5;
    font-size: 0.8rem;
    font-weight: 700;
  }

  .cover-edge-accent {
    position: absolute;
    inset: 0;
    border-radius: 18px;
    border: 1px solid rgba(168, 85, 247, 0.35);
    pointer-events: none;
  }

  .cover-gloss {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    height: 45%;
    background: linear-gradient(180deg, rgba(255, 255, 255, 0.09) 0%, transparent 100%);
    pointer-events: none;
  }

  /* Right Editorial Column */
  .hero-info-slot {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    width: 100%;
    min-width: 0;
    align-items: center;
  }

  .badges-row {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    flex-wrap: wrap;
  }

  .badge-destaque {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    padding: 0.35rem 0.85rem;
    border-radius: 9999px;
    background: rgba(139, 92, 246, 0.18);
    border: 1px solid rgba(168, 85, 247, 0.45);
    color: #c084fc;
    font-size: 0.74rem;
    font-weight: 800;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    box-shadow: 0 2px 14px rgba(139, 92, 246, 0.25);
  }

  .sparkle-anim {
    color: #c084fc;
  }

  .badge-kind {
    display: inline-flex;
    align-items: center;
    padding: 0.35rem 0.8rem;
    border-radius: 9999px;
    background: rgba(181, 154, 245, 0.15);
    border: 1px solid rgba(181, 154, 245, 0.35);
    color: #d8b4fe;
    font-size: 0.74rem;
    font-weight: 800;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }

  .badge-status {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    padding: 0.35rem 0.8rem;
    border-radius: 9999px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.12);
    color: #cbd5e1;
    font-size: 0.74rem;
    font-weight: 600;
  }

  .status-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: #10b981;
    box-shadow: 0 0 8px #10b981;
  }

  .badge-year {
    font-size: 0.74rem;
    font-weight: 600;
    color: #71717a;
  }

  /* Title */
  .hero-title {
    margin: 0;
    font-family: 'Manrope', -apple-system, BlinkMacSystemFont, sans-serif;
    font-size: clamp(2.2rem, 3.4vw, 3.2rem);
    font-weight: 850;
    line-height: 1.15;
    letter-spacing: -0.03em;
  }

  .hero-title a {
    color: #ffffff;
    text-decoration: none;
    transition: color 0.25s ease;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }

  .hero-title a:hover {
    color: #c084fc;
    text-shadow: 0 0 24px rgba(168, 85, 247, 0.4);
  }

  .hero-active-card {
    contain: layout style;
  }

  /* Synopsis */
  .hero-synopsis {
    margin: 0;
    font-size: 0.98rem;
    line-height: 1.68;
    color: #a1a1aa;
    display: -webkit-box;
    -webkit-line-clamp: 3;
    line-clamp: 3;
    -webkit-box-orient: vertical;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 820px;
  }

  /* Action CTAs */
  .hero-actions {
    display: flex;
    align-items: center;
    gap: 1.1rem;
    margin-top: 0.5rem;
    flex-wrap: wrap;
  }

  .btn-primary-hero {
    display: inline-flex;
    align-items: center;
    gap: 0.65rem;
    padding: 0.85rem 1.85rem;
    border-radius: 12px;
    background: linear-gradient(135deg, #7c3aed 0%, #6366f1 100%);
    color: #ffffff;
    font-size: 0.96rem;
    font-weight: 800;
    letter-spacing: 0.02em;
    text-decoration: none;
    box-shadow:
      0 6px 20px -2px rgba(124, 58, 237, 0.45),
      0 0 0 1px rgba(255, 255, 255, 0.2) inset;
    transition: transform 0.25s cubic-bezier(0.16, 1, 0.3, 1), box-shadow 0.25s cubic-bezier(0.16, 1, 0.3, 1), filter 0.25s cubic-bezier(0.16, 1, 0.3, 1);
  }

  .btn-primary-hero:hover {
    transform: translateY(-2px);
    box-shadow:
      0 10px 28px -2px rgba(124, 58, 237, 0.65),
      0 0 24px rgba(168, 85, 247, 0.5);
    filter: brightness(1.12);
  }

  .btn-secondary-hero {
    display: inline-flex;
    align-items: center;
    gap: 0.6rem;
    padding: 0.85rem 1.6rem;
    border-radius: 12px;
    background: rgba(10, 12, 22, 0.92);
    border: 1px solid rgba(255, 255, 255, 0.14);
    color: #f1f5f9;
    font-size: 0.95rem;
    font-weight: 700;
    text-decoration: none;
    transition: background-color 0.2s ease, border-color 0.2s ease, color 0.2s ease, transform 0.2s ease;
  }

  .btn-secondary-hero:hover {
    background: rgba(255, 255, 255, 0.12);
    border-color: rgba(168, 85, 247, 0.5);
    color: #c084fc;
    transform: translateY(-2px);
  }

  /* Cinematic Minimalist Progress & Navigation Controls */
  .carousel-cinematic-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 2rem;
    padding-top: 1.25rem;
    margin-top: 0.25rem;
  }

  .progress-track-wrapper {
    flex: 1;
    max-width: 440px;
    height: 24px;
    display: flex;
    align-items: center;
  }

  .progress-track {
    position: relative;
    width: 100%;
    height: 3px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.08);
    overflow: hidden;
    box-shadow: 0 0 10px rgba(0, 0, 0, 0.5) inset;
  }

  .progress-fill {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    transform: scaleX(0);
    transform-origin: 0% 50%;
    background: linear-gradient(90deg, #6366f1, #a855f7, #c084fc);
    box-shadow: 0 0 10px rgba(168, 85, 247, 0.6);
    border-radius: 999px;
    transition: opacity 0.2s ease;
  }

  .progress-fill.running {
    animation: heroProgressFill 3800ms linear forwards;
  }

  .progress-fill.paused {
    animation-play-state: paused;
    opacity: 0.85;
    box-shadow: 0 0 14px rgba(168, 85, 247, 0.85);
  }

  @keyframes heroProgressFill {
    from {
      transform: scaleX(0);
    }
    to {
      transform: scaleX(1);
    }
  }

  .slider-nav-arrows {
    display: flex;
    align-items: center;
    gap: 0.6rem;
  }

  .nav-arrow-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 40px;
    height: 40px;
    border-radius: 12px;
    background: rgba(10, 12, 22, 0.92);
    border: 1px solid rgba(255, 255, 255, 0.1);
    color: #cbd5e1;
    cursor: pointer;
    transition: background-color 0.2s cubic-bezier(0.16, 1, 0.3, 1), border-color 0.2s cubic-bezier(0.16, 1, 0.3, 1), color 0.2s cubic-bezier(0.16, 1, 0.3, 1), transform 0.2s cubic-bezier(0.16, 1, 0.3, 1), box-shadow 0.2s cubic-bezier(0.16, 1, 0.3, 1);
  }

  .nav-arrow-btn:hover {
    background: rgba(139, 92, 246, 0.2);
    border-color: rgba(168, 85, 247, 0.5);
    color: #c084fc;
    transform: translateY(-1px);
    box-shadow: 0 4px 14px rgba(139, 92, 246, 0.3);
  }

  .nav-arrow-btn:focus-visible,
  .btn-primary-hero:focus-visible,
  .btn-secondary-hero:focus-visible,
  .deck-prev:focus-visible,
  .deck-next:focus-visible,
  .active-card-inner:focus-visible {
    outline: 2px solid #c084fc;
    outline-offset: 3px;
  }

  /* Responsive Breakpoints */
  @media (max-width: 1024px) {
    .hero-stage {
      grid-template-columns: 360px 1fr;
      gap: 2.5rem;
    }

    .hero-cover-stage {
      width: 360px;
      height: 420px;
      perspective: 1000px;
    }

    .hero-active-slot {
      width: 260px;
      height: 380px;
    }

    .deck-active {
      width: 100%;
      height: 100%;
    }

    .deck-prev {
      left: 0;
      width: 200px;
      height: 295px;
      transform: translateX(-25px) translateZ(-120px) rotateY(26deg);
    }

    .deck-next {
      right: 0;
      width: 200px;
      height: 295px;
      transform: translateX(25px) translateZ(-120px) rotateY(-26deg);
    }

    .hero-title {
      font-size: 2.2rem;
    }
  }

  @media (max-width: 768px) {
    .hero-carousel {
      min-height: auto;
      padding: 0.75rem 0 0.75rem;
      overflow: hidden;
    }

    .hero-container {
      padding: 0 1rem;
      gap: 0.75rem;
    }

    .hero-stage {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 0.75rem;
      min-height: auto;
      text-align: center;
      width: 100%;
    }

    .hero-cover-stage {
      width: 100%;
      max-width: 220px;
      height: 224px;
      perspective: none;
      margin: 0 auto;
      position: relative;
    }

    .deck-card {
      transform-style: flat;
      will-change: auto;
    }

    .deck-prev,
    .deck-next {
      display: none; /* Removes compressed side peeks on narrow mobile screens */
    }

    .hero-active-slot {
      width: 156px;
      height: 220px;
      margin: 0 auto;
    }

    .deck-active {
      position: relative;
      width: 100%;
      height: 100%;
      transform: none !important;
      animation: heroFadeEnter 130ms ease-out both;
      margin: 0;
      border-radius: 14px;
      box-shadow:
        0 14px 34px -4px rgba(0, 0, 0, 0.85),
        0 0 24px rgba(139, 92, 246, 0.28),
        0 0 0 1px rgba(255, 255, 255, 0.12);
    }

    .hero-info-col {
      animation: heroFadeEnter 130ms ease-out both;
    }

    .hero-info-slot {
      align-items: start;
    }

    .hero-info-col {
      align-items: center;
      gap: 0.45rem;
      max-width: 100%;
      width: 100%;
    }

    .hero-tags {
      justify-content: center;
      max-width: 100%;
    }

    .badges-row {
      justify-content: center;
      gap: 0.35rem;
      flex-wrap: wrap;
    }

    .hero-title {
      font-size: 1.32rem;
      line-height: 1.22;
      font-weight: 850;
      margin: 0.05rem 0;
      max-width: 95%;
    }

    .hero-synopsis {
      font-size: 0.82rem;
      line-height: 1.45;
      -webkit-line-clamp: 2;
      line-clamp: 2;
      color: #94a3b8;
      max-width: 94%;
      margin: 0;
    }

    .hero-actions {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 0.5rem;
      width: 100%;
      max-width: 356px;
      margin-top: 0.2rem;
    }

    .btn-primary-hero,
    .btn-secondary-hero {
      width: 100%;
      justify-content: center;
      padding: 0.65rem 0.75rem;
      min-height: 42px;
      font-size: 0.84rem;
      font-weight: 750;
      box-sizing: border-box;
      white-space: nowrap;
    }

    @media (max-width: 345px) {
      .hero-actions {
        grid-template-columns: 1fr;
      }
    }

    .carousel-cinematic-bar {
      flex-direction: row;
      justify-content: space-between;
      align-items: center;
      gap: 0.85rem;
      padding-top: 0.25rem;
      width: 100%;
      max-width: 356px;
      margin: 0 auto;
    }

    .progress-track-wrapper {
      flex: 1;
      max-width: 200px;
    }

    .nav-arrow-btn {
      width: 38px;
      height: 38px;
      border-radius: 10px;
    }
  }

  .blurred-cover {
    filter: blur(18px) brightness(0.65);
    transform: scale(1.12);
  }

  .badge-age {
    display: inline-flex;
    align-items: center;
    padding: 0.16rem 0.42rem;
    border-radius: 8px;
    border: 1px solid rgba(248, 113, 113, 0.55);
    background: rgba(248, 113, 113, 0.14);
    color: #fca5a5;
    font-size: 0.66rem;
    font-weight: 800;
    letter-spacing: 0.04em;
    line-height: 1.1;
  }

  .hero-tags {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
    margin: 0.15rem 0 0;
    padding: 0;
    list-style: none;
    max-width: 680px;
  }

  .hero-tags li {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    padding: 0.14rem 0.5rem;
    border-radius: 999px;
    background: rgba(148, 163, 184, 0.12);
    border: 1px solid rgba(148, 163, 184, 0.22);
    color: #cbd5e1;
    font-size: 0.7rem;
    font-weight: 600;
    line-height: 1.25;
  }

  .hero-carousel.low-tier .hero-cover-stage {
    perspective: none;
  }

  .hero-carousel.low-tier .deck-card {
    transform-style: flat;
  }

  .hero-carousel.low-tier .deck-active {
    transform: none;
    box-shadow: 0 10px 24px rgba(0, 0, 0, 0.65), 0 0 0 1px rgba(255, 255, 255, 0.12);
    animation: heroFadeEnter 130ms ease-out both;
  }

  .hero-carousel.low-tier .hero-info-col {
    animation: heroFadeEnter 130ms ease-out both;
  }

  .hero-carousel.low-tier .nsfw-overlay-hero {
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
    background: rgba(6, 7, 12, 0.88);
  }

  @media (prefers-reduced-motion: reduce) {
    .deck-card,
    .deck-active,
    .hero-info-col,
    .btn-primary-hero,
    .btn-secondary-hero,
    .nav-arrow-btn,
    .progress-fill {
      transition: none;
      animation: none;
    }

    .deck-active {
      transform: translateZ(40px);
    }

    .deck-prev:hover {
      transform: translateX(-40px) translateZ(-160px) rotateY(30deg);
    }

    .deck-next:hover {
      transform: translateX(40px) translateZ(-160px) rotateY(-30deg);
    }
  }
</style>
