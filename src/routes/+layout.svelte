<script lang="ts">
  import '../app.css';
  import { onMount } from 'svelte';
  import {
    Search,
    UserRound,
    Bell,
    ArrowUpRight,
    BookOpen,
    Trophy,
    Download,
    LogOut,
    Shield,
    ShoppingBag,
    Users,
    Flame
  } from '@lucide/svelte';
  import { memberRank } from '$lib/types';
  import ParticleBackground from '$lib/components/ParticleBackground.svelte';
  import AgeGateModal from '$lib/components/AgeGateModal.svelte';
  import UserAvatar from '$lib/components/UserAvatar.svelte';
  import AchievementNotifier from '$lib/components/AchievementNotifier.svelte';
  import XpProgressionToast from '$lib/components/XpProgressionToast.svelte';
  import { getNameColorInfo, registerDynamicNameColor, clearDynamicNameColors } from '$lib/name-colors';
  import { registerDynamicFrame } from '$lib/frame-config';
  import { registerDynamicBanner, clearDynamicBanners, resolveBannerBackground } from '$lib/cosmetic-banners';
  import { page, updated } from '$app/state';
  import { afterNavigate, beforeNavigate, invalidateAll } from '$app/navigation';
  import { syncOfflineEvents } from '$lib/offline-storage';
  import { offlineReaderState } from '$lib/stores/offline-reader.svelte';
  import { startAdaptivePerfMonitor } from '$lib/perf-tier';

  let { data, children } = $props();

  // Register uploaded frames and DB cosmetic overrides before children render (SSR + hydration consistent).
  function registerCustomCosmetics(frames: any[] | undefined, cosmetics: any[] | undefined) {
    for (const f of frames || []) registerDynamicFrame(f.id, { asset_url: f.asset_url, style_data: f.style_data || {} });
    if (Array.isArray(cosmetics)) {
      clearDynamicNameColors();
      clearDynamicBanners();
      for (const c of cosmetics) {
        if (c.kind === 'NAME_COLOR') {
          registerDynamicNameColor(c.id, c.style_data, c.name);
        } else if (c.kind === 'COMMENT_BANNER' || c.kind === 'PROFILE_BANNER') {
          registerDynamicBanner(c.id, c.asset_url, c.style_data);
        }
      }
    }
  }
  const initialCustomFrames = data?.customFrames;
  const initialCustomCosmetics = (data as any)?.customCosmetics;
  registerCustomCosmetics(initialCustomFrames, initialCustomCosmetics);
  $effect.pre(() => {
    registerCustomCosmetics(data.customFrames, (data as any)?.customCosmetics);
  });
  let currentPath = $derived(page.url.pathname);
  let userMenuOpen = $state(false);
  let scrolled = $state(false);
  let mobileNavHidden = $state(false);
  let reader = $derived(currentPath.startsWith('/ler/') || offlineReaderState.active);
  let profileOverride = $state<Record<string, any> | null>(null);
  let profile = $derived(profileOverride || data.profile);
  let rank = $derived(profile ? memberRank(profile.xp) : null);
  let dropColorInfo = $derived(getNameColorInfo(profile?.name_color));
  let dropdownBannerBg = $derived(
    resolveBannerBackground(profile?.equipped_banner_id || profile?.equipped_comment_banner_id)
  );
  let dropdownCosmeticTitle = $derived(
    profile?.equipped_title_name || profile?.equipped_site_title_name || null
  );
  let dropdownTitleStyle = $derived.by(() => {
    if (!dropdownCosmeticTitle) return '';
    const color = typeof profile?.equipped_title_color === 'string' ? profile.equipped_title_color.trim() : '';
    if (color) {
      return `color: ${color}; border-color: ${color}55; background: ${color}1f;`;
    }
    const rarity = String(profile?.equipped_title_rarity || profile?.equipped_site_title_tier || '').toUpperCase();
    switch (rarity) {
      case 'MITICA':
        return 'color: #fda4af; border-color: rgba(244, 63, 94, 0.45); background: rgba(244, 63, 94, 0.16);';
      case 'LENDARIA':
        return 'color: #fcd34d; border-color: rgba(251, 191, 36, 0.45); background: rgba(251, 191, 36, 0.14);';
      case 'EPICA':
        return 'color: #d8b4fe; border-color: rgba(192, 132, 252, 0.45); background: rgba(192, 132, 252, 0.14);';
      case 'RARA':
        return 'color: #7dd3fc; border-color: rgba(56, 189, 248, 0.42); background: rgba(56, 189, 248, 0.14);';
      case 'INCOMUM':
        return 'color: #6ee7b7; border-color: rgba(16, 185, 129, 0.4); background: rgba(16, 185, 129, 0.14);';
      default:
        return '';
    }
  });
  const isStaffAdmin = $derived(
    data.role === 'ADMIN' || data.role === 'MODERATOR' || data.role === 'STAFF_SITE'
  );
  const hasScans = $derived(Boolean(data.userScans && data.userScans.length > 0));
  const hasScanPanelAccess = $derived(hasScans || data.role === 'ADMIN');
  const hasAnyPanels = $derived(isStaffAdmin || hasScanPanelAccess);
  let unreadDelta = $state(0);
  let observedServerUnread = $state<number | null>(null);
  let localUnread = $derived(Math.max(0, (data.unread || 0) + unreadDelta));

  $effect(() => {
    const nextUnread = data.unread || 0;
    if (observedServerUnread !== nextUnread) {
      observedServerUnread = nextUnread;
      unreadDelta = 0;
    }
  });

  $effect(() => {
    // Once the invalidated layout reaches the same canonical media & cosmetic state,
    // the short-lived client override is no longer needed.
    if (
      profileOverride &&
      data.profile?.id === profileOverride.id &&
      (data.profile?.avatar_id ?? null) === (profileOverride.avatar_id ?? null) &&
      (data.profile?.banner_id ?? null) === (profileOverride.banner_id ?? null) &&
      JSON.stringify(data.profile?.avatar_crop ?? null) === JSON.stringify(profileOverride.avatar_crop ?? null) &&
      JSON.stringify(data.profile?.banner_crop ?? null) === JSON.stringify(profileOverride.banner_crop ?? null) &&
      (data.profile?.avatar_frame_id ?? null) === (profileOverride.avatar_frame_id ?? null) &&
      (data.profile?.name_color ?? null) === (profileOverride.name_color ?? null) &&
      (data.profile?.equipped_title_id ?? null) === (profileOverride.equipped_title_id ?? null) &&
      (data.profile?.equipped_title_name ?? null) === (profileOverride.equipped_title_name ?? null) &&
      (data.profile?.equipped_site_title_id ?? null) === (profileOverride.equipped_site_title_id ?? null) &&
      (data.profile?.equipped_scan_title_id ?? null) === (profileOverride.equipped_scan_title_id ?? null) &&
      (data.profile?.equipped_badge_id ?? null) === (profileOverride.equipped_badge_id ?? null) &&
      (data.profile?.equipped_banner_id ?? null) === (profileOverride.equipped_banner_id ?? null) &&
      (data.profile?.equipped_comment_banner_id ?? null) === (profileOverride.equipped_comment_banner_id ?? null)
    ) {
      profileOverride = null;
    }
  });



  onMount(() => {
    let lastAnchorY = Math.max(0, window.scrollY || 0);
    let scrollRafId: number | null = null;

    function syncScrollState() {
      scrollRafId = null;
      const y = Math.max(0, window.scrollY || 0);
      scrolled = y > 24;

      if (userMenuOpen || y <= 48) {
        mobileNavHidden = false;
        lastAnchorY = y;
        return;
      }

      const delta = y - lastAnchorY;
      if (delta > 14) {
        mobileNavHidden = true;
        lastAnchorY = y;
      } else if (delta < -6) {
        mobileNavHidden = false;
        lastAnchorY = y;
      } else if (mobileNavHidden && delta > 0) {
        lastAnchorY = y;
      } else if (!mobileNavHidden && delta < 0) {
        lastAnchorY = y;
      }
    }

    function handleScroll() {
      if (scrollRafId !== null) return;
      scrollRafId = requestAnimationFrame(syncScrollState);
    }
    window.addEventListener('scroll', handleScroll, { passive: true });
    const handleProfileUpdate = (event: Event) => {
      const next = (event as CustomEvent<Record<string, any>>).detail;
      const base = profileOverride || data.profile;
      if (next?.id && next.id === base?.id) {
        profileOverride = { ...base, ...next };
      }
    };
    window.addEventListener('nox:profile-updated', handleProfileUpdate);

    const handleXpAwarded = (event: Event) => {
      const detail = (event as CustomEvent<{ amount?: number; total_xp?: number }>).detail;
      if (data.profile || profileOverride) {
        const total = Number(detail?.total_xp);
        const amount = Number(detail?.amount);
        const base = profileOverride || data.profile;
        const currentXp = base?.xp || 0;
        const newXp = total && total > 0 ? total : currentXp + (amount || 0);
        profileOverride = { ...base, xp: newXp };
      }
      // Dados de XP/ranking sao dinamicos: recarrega do servidor em vez de confiar no cache.
      if (currentPath === '/ranking' || currentPath === '/loja' || currentPath === '/me' || currentPath.startsWith('/u/')) {
        void invalidateAll();
      }
    };
    window.addEventListener('nox-xp-awarded', handleXpAwarded);

    const handleXpSync = (event: Event) => {
      const detail = (event as CustomEvent<{ total_xp?: number }>).detail;
      const total = Number(detail?.total_xp);
      const base = profileOverride || data.profile;
      if (base && Number.isFinite(total) && total >= 0 && total !== base.xp) {
        profileOverride = { ...base, xp: total };
        if (currentPath === '/ranking' || currentPath === '/loja' || currentPath === '/me' || currentPath.startsWith('/u/')) {
          void invalidateAll();
        }
      }
    };
    window.addEventListener('nox:xp-sync', handleXpSync);

    (window as any).__noxRevealAbyss = async (code: string) => {
      const res = await fetch('/api/achievements/event', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'EASTER_EGG', code })
      });
      const payload = await res.json().catch(() => ({}));
      if (res.ok) {
        window.dispatchEvent(new CustomEvent('nox:achievement-check'));
      }
      return payload;
    };

    // Contador de views e dinamico: leitor avisa a obra/home para revalidar do servidor.
    const isViewCounterRoute = () =>
      currentPath === '/' ||
      currentPath === '/adulto' ||
      currentPath.startsWith('/obra/') ||
      currentPath === '/catalogo' ||
      currentPath === '/lancamentos';
    const handleViewCounted = () => {
      if (isViewCounterRoute()) void invalidateAll();
    };
    window.addEventListener('nox:view-counted', handleViewCounted);

    const hasFreshViewMarker = () => {
      try {
        const raw = sessionStorage.getItem('nox:view-counted');
        if (!raw) return false;
        const parsed = JSON.parse(raw) as { ts?: number };
        return typeof parsed?.ts === 'number' && Date.now() - parsed.ts < 30 * 60 * 1000;
      } catch {
        return false;
      }
    };
    const revalidateViewsIfNeeded = () => {
      if (hasFreshViewMarker() && isViewCounterRoute()) {
        try {
          sessionStorage.removeItem('nox:view-counted');
        } catch {
          /* ignore */
        }
        void invalidateAll();
      }
    };
    const handlePageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      if (currentPath === '/' || currentPath === '/adulto' || currentPath === '/lancamentos') {
        try {
          sessionStorage.removeItem('nox:view-counted');
        } catch {
          /* ignore */
        }
        void invalidateAll();
        return;
      }
      revalidateViewsIfNeeded();
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') revalidateViewsIfNeeded();
    };
    window.addEventListener('pageshow', handlePageShow);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    const handleNotificationsUpdate = (event: Event) => {
      const detail = (event as CustomEvent<{ unread?: number; delta?: number }>).detail;
      if (typeof detail?.unread === 'number') {
        unreadDelta = detail.unread - (data.unread || 0);
      } else if (typeof detail?.delta === 'number') {
        unreadDelta += detail.delta;
      }
    };
    window.addEventListener('nox:notifications-updated', handleNotificationsUpdate);

    let notifsBc: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        notifsBc = new BroadcastChannel('nox_notifications');
        notifsBc.onmessage = (ev) => {
          if (ev.data?.type === 'ALL_READ') {
            unreadDelta = -(data.unread || 0);
          } else if (ev.data?.type === 'ONE_READ') {
            unreadDelta = Math.max(-(data.unread || 0), unreadDelta - 1);
          }
        };
      } catch {
        // BroadcastChannel unavailable
      }
    }

    const stopPerfMonitor = startAdaptivePerfMonitor();

    const runIdleStartupWork = () => {
      if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
        navigator.serviceWorker.register('/service-worker.js').catch(() => {});
      }
      void syncOfflineEvents().catch(() => {});
    };
    const scheduleIdleStartup = () => {
      const ric = (window as any).requestIdleCallback;
      if (typeof ric === 'function') {
        ric(runIdleStartupWork, { timeout: 2500 });
      } else {
        setTimeout(runIdleStartupWork, 1200);
      }
    };
    if (document.readyState === 'complete') {
      scheduleIdleStartup();
    } else {
      window.addEventListener('load', scheduleIdleStartup, { once: true });
    }

    const triggerDeployReloadOnce = (reasonUrl?: string) => {
      try {
        const now = Date.now();
        const key = 'nox_chunk_reload_at';
        const last = Number(sessionStorage.getItem(key) || '0');
        if (last && now - last < 15_000) return;
        sessionStorage.setItem(key, String(now));
        if (reasonUrl && reasonUrl !== window.location.href) {
          window.location.href = reasonUrl;
        } else {
          window.location.reload();
        }
      } catch {
        // Ignore storage errors in restricted browsing modes
      }
    };

    const handleVitePreloadError = (ev: Event) => {
      ev.preventDefault();
      triggerDeployReloadOnce();
    };
    const handleChunkRejection = (ev: PromiseRejectionEvent) => {
      const msg = String((ev.reason as Error)?.message || ev.reason || '');
      if (
        /_app\/immutable\//.test(msg) &&
        /(Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module)/i.test(msg)
      ) {
        triggerDeployReloadOnce();
      }
    };
    window.addEventListener('vite:preloadError', handleVitePreloadError);
    window.addEventListener('unhandledrejection', handleChunkRejection);

    const handleOnlineSync = () => {
      void syncOfflineEvents().catch(() => {});
    };
    window.addEventListener('online', handleOnlineSync);

    syncScrollState();
    return () => {
      stopPerfMonitor();
      window.removeEventListener('load', scheduleIdleStartup);
      if (scrollRafId !== null) cancelAnimationFrame(scrollRafId);
      window.removeEventListener('scroll', handleScroll);
      window.removeEventListener('nox:profile-updated', handleProfileUpdate);
      window.removeEventListener('nox-xp-awarded', handleXpAwarded);
      window.removeEventListener('nox:xp-sync', handleXpSync);
      delete (window as any).__noxRevealAbyss;
      window.removeEventListener('nox:view-counted', handleViewCounted);
      window.removeEventListener('pageshow', handlePageShow);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('nox:notifications-updated', handleNotificationsUpdate);
      window.removeEventListener('vite:preloadError', handleVitePreloadError);
      window.removeEventListener('unhandledrejection', handleChunkRejection);
      window.removeEventListener('online', handleOnlineSync);
      notifsBc?.close();
    };
  });

  beforeNavigate(({ willUnload, to }) => {
    if (updated.current && !willUnload && to?.url) {
      window.location.href = to.url.href;
    }
  });

  afterNavigate(() => {
    mobileNavHidden = false;
    userMenuOpen = false;
  });
</script>

<svelte:window
  onkeydown={(e) => {
    if (e.key === 'Escape') {
      userMenuOpen = false;
    }
  }}
  onclick={(e) => {
    const target = e.target as HTMLElement | null;
    if (userMenuOpen && target && !target.closest('.user-menu-container')) {
      userMenuOpen = false;
    }
  }}
/>

<svelte:head>
  <meta
    name="description"
    content={data.config.description ||
      'Mangás, manhwas e webtoons da Project Nox. Descubra sua próxima leitura, acompanhe capítulos e faça parte da comunidade.'}
  />
  <meta property="og:site_name" content="Project Nox" />
  <meta property="og:type" content="website" />
  {#if !currentPath?.startsWith('/obra/')}
    <meta
      property="og:image"
      content="{(data.siteUrl || 'https://projectnox.org')}/brand/nox-symbol-256.webp?v=3"
    />
    <meta property="og:image:type" content="image/webp" />
    <meta property="og:image:width" content="256" />
    <meta property="og:image:height" content="256" />
    <meta name="twitter:card" content="summary" />
    <meta
      name="twitter:image"
      content="{(data.siteUrl || 'https://projectnox.org')}/brand/nox-symbol-256.webp?v=3"
    />
    {#if currentPath !== '/adulto' && !currentPath.startsWith('/adulto/')}
      <link rel="canonical" href="{`https://projectnox.org${currentPath === '/' ? '' : currentPath}`}" />
      <meta property="og:url" content="{`https://projectnox.org${currentPath === '/' ? '' : currentPath}`}" />
    {/if}
  {/if}
</svelte:head>

<a class="skip" href="#conteudo">Pular para conteúdo</a>

<AgeGateModal status={data.ageStatus} isLoggedIn={!!profile} />

{#if !reader && !currentPath.startsWith('/admin')}
  <ParticleBackground />
{/if}

{#if !reader}
  <header class="site-header" class:scrolled class:nav-hidden={mobileNavHidden} class:admin-header={currentPath.startsWith('/admin')} class:scan-header={currentPath === '/scan' || currentPath.startsWith('/scan/')}>
    <div class="header-inner">
      <a href="/" class="brand" aria-label="Project Nox, início">
        <div class="brand-symbol-wrap">
          <img
            src="/brand/nox-symbol-128.webp?v=3"
            alt="Project Nox"
            width="46"
            height="46"
            class="header-symbol"
          />
          <span class="brand-symbol-glow"></span>
        </div>
        <span class="brand-text">
          <span class="brand-project">PROJECT</span>
          <span class="brand-nox">NOX</span>
        </span>
      </a>

      <nav class="desktop-nav" aria-label="Navegação principal" data-sveltekit-preload-data="hover">
        <a class:active={currentPath === '/'} href="/" data-sveltekit-preload-data="tap">
          <span>Início</span>
        </a>
        <a
          class:active={currentPath === '/adulto' || currentPath.startsWith('/adulto/')}
          href="/adulto"
          data-sveltekit-preload-data="off"
        >
          <span>Adulto</span>
        </a>
        <a class:active={currentPath.startsWith('/catalogo')} href="/catalogo">
          <span>Catálogo</span>
        </a>
        <a class:active={currentPath === '/ranking'} href="/ranking">
          <span>Ranking</span>
        </a>
        <a class:active={currentPath.startsWith('/scans')} href="/scans">
          <span>Scans</span>
        </a>
        <a class:active={currentPath.startsWith('/loja')} href="/loja">
          <span>Loja</span>
        </a>
      </nav>

      <div class="header-actions">
        <!-- Official Desktop Community Links (Tracker style) -->
        <div class="header-community-group">
          <a
            class="header-community-btn fluxer-btn"
            href="https://web.canary.fluxer.app/invite/q456UCVt"
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Fluxer Oficial"
            title="Fluxer Oficial"
          >
            <svg viewBox="0 0 512 512" fill="none" class="community-svg" aria-hidden="true">
              <path d="M187.53 266.057C171.987 266.057 157.206 269.562 143.187 276.571C129.321 283.581 118.044 294.781 109.359 310.171C103.743 320.3 100.041 332.574 98.2529 346.993C96.5986 360.334 107.829 371.2 121.271 371.2C135.049 371.2 145.336 359.626 148.673 346.259C150.564 338.68 153.612 332.67 157.815 328.229C165.891 319.695 176.101 315.429 188.444 315.429C196.673 315.429 204.216 317.486 211.073 321.6C217.93 325.562 226.844 332.343 237.815 341.943C254.577 356.724 269.359 367.467 282.159 374.171C294.959 380.724 309.13 384 324.673 384C340.216 384 354.997 380.495 369.016 373.486C383.035 366.476 394.387 355.276 403.073 339.886C408.811 329.718 412.521 317.389 414.202 302.899C415.745 289.597 404.498 278.857 391.106 278.857C377.243 278.858 366.904 290.561 363.218 303.927C361.421 310.442 358.706 315.952 355.073 320.457C347.454 329.905 337.016 334.629 323.759 334.629C315.53 334.629 308.063 332.647 301.359 328.686C294.806 324.571 285.816 317.714 274.387 308.114C257.473 293.943 242.615 283.429 229.815 276.571C217.168 269.562 203.073 266.057 187.53 266.057Z" fill="currentColor"/>
              <path d="M187.53 128C171.987 128 157.206 131.505 143.187 138.514C129.321 145.524 118.044 156.724 109.359 172.114C103.743 182.243 100.041 194.517 98.2529 208.935C96.5985 222.276 107.829 233.142 121.271 233.143C135.049 233.143 145.336 221.569 148.673 208.202C150.564 200.623 153.612 194.613 157.815 190.171C165.891 181.638 176.101 177.371 188.444 177.371C196.673 177.371 204.216 179.429 211.073 183.543C217.93 187.505 226.844 194.286 237.815 203.886C254.577 218.667 269.359 229.41 282.159 236.114C294.959 242.667 309.13 245.943 324.673 245.943C340.216 245.943 354.997 242.438 369.016 235.429C383.035 228.419 394.387 217.219 403.073 201.829C408.811 191.661 412.521 179.332 414.202 164.842C415.745 151.539 404.498 140.8 391.106 140.8C377.243 140.8 366.904 152.504 363.218 165.87C361.421 172.385 358.706 177.895 355.073 182.4C347.454 191.848 337.016 196.571 323.759 196.571C315.53 196.571 308.063 194.59 301.359 190.629C294.806 186.514 285.816 179.657 274.387 170.057C257.473 155.886 242.615 145.371 229.815 138.514C217.168 131.505 203.073 128 187.53 128Z" fill="currentColor"/>
            </svg>
            <span class="community-btn-text">Fluxer</span>
          </a>
          <a
            class="header-community-btn discord-btn"
            href="https://discord.com/invite/qNAMYUEmGj"
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Discord Oficial"
            title="Discord Oficial"
          >
            <svg viewBox="0 0 24 24" fill="currentColor" class="community-svg" aria-hidden="true">
              <path d="M19.54 4.46A16.5 16.5 0 0 0 15.4 3.2l-.5 1.02a15.3 15.3 0 0 0-5.8 0L8.6 3.2a16.5 16.5 0 0 0-4.14 1.26C1.84 8.4 1.13 12.24 1.48 16.03A16.65 16.65 0 0 0 6.56 18.6l1.23-1.68a10.33 10.33 0 0 1-1.94-.93l.47-.36a11.92 11.92 0 0 0 11.36 0l.47.36c-.62.37-1.27.69-1.94.93l1.23 1.68a16.62 16.62 0 0 0 5.08-2.57c.41-4.4-.7-8.2-2.98-11.57ZM8.68 13.7c-1.1 0-2-1.01-2-2.25s.88-2.25 2-2.25 2.02 1.01 2 2.25c0 1.24-.88 2.25-2 2.25Zm6.64 0c-1.1 0-2-1.01-2-2.25s.88-2.25 2-2.25 2.02 1.01 2 2.25c0 1.24-.88 2.25-2 2.25Z"/>
            </svg>
            <span class="community-btn-text">Discord</span>
          </a>
        </div>

        <a class="icon-button header-search-btn" href="/catalogo" aria-label="Pesquisar catálogo">
          <Search size={18} />
        </a>

        {#if profile}
          <a
            class="icon-button notification-link"
            href="/notificacoes"
            aria-label={localUnread > 0 ? `Notificações (${localUnread} não lidas)` : 'Notificações'}
            title="Central de Notificações"
          >
            <Bell size={18} />
            {#if localUnread > 0}
              <span class="notification-badge" aria-hidden="true">
                {localUnread > 99 ? '99+' : localUnread}
              </span>
            {/if}
          </a>

          <div class="user-menu-container">
            <button
              type="button"
              class="avatar-btn"
              aria-label="Menu do usuário"
              aria-expanded={userMenuOpen}
              onclick={(e) => {
                e.stopPropagation();
                userMenuOpen = !userMenuOpen;
                if (userMenuOpen) mobileNavHidden = false;
              }}
            >
              <UserAvatar
                avatarId={profile.avatar_id}
                displayName={profile.display_name}
                frameId={profile.avatar_frame_id}
                crop={profile.avatar_crop}
                size={34}
                loading="eager"
                preferPoster={true}
                contained={true}
              />
            </button>

            {#if userMenuOpen}
              <div class="user-dropdown" role="menu">
                <a href="/u/{profile.username}" class="dropdown-header-link" class:has-banner={Boolean(dropdownBannerBg)} onclick={() => (userMenuOpen = false)}>
                  {#if dropdownBannerBg}
                    <span class="dropdown-banner-layer" style="background: {dropdownBannerBg};" aria-hidden="true"></span>
                  {/if}
                  <UserAvatar
                    avatarId={profile.avatar_id}
                    displayName={profile.display_name}
                    frameId={profile.avatar_frame_id}
                    crop={profile.avatar_crop}
                    size={42}
                    contained={true}
                  />
                  <div class="dropdown-user-meta">
                    <span class="dropdown-user-name {dropColorInfo.className}" style={dropColorInfo.style}>{profile.display_name}</span>
                    <span class="dropdown-user-handle">@{profile.username || 'leitor'}</span>
                    {#if dropdownCosmeticTitle}
                      <span class="dropdown-rank-pill is-cosmetic" style={dropdownTitleStyle}>{dropdownCosmeticTitle}</span>
                    {:else if rank}
                      <span class="dropdown-rank-pill">{rank.title}</span>
                    {/if}
                  </div>
                </a>

                <div class="dropdown-divider"></div>
                <div class="dropdown-section-title">ÁREA PESSOAL</div>

                <div class="dropdown-links">
                  <a href="/u/{profile.username}" role="menuitem" onclick={() => (userMenuOpen = false)}>
                    <UserRound size={16} />
                    <span>Meu Perfil</span>
                  </a>
                  <a href="/me?tab=conquistas" role="menuitem" onclick={() => (userMenuOpen = false)}>
                    <Trophy size={16} />
                    <span>Conquistas</span>
                  </a>
                  <a href="/downloads" role="menuitem" onclick={() => (userMenuOpen = false)}>
                    <Download size={16} />
                    <span>Downloads</span>
                  </a>
                </div>

                {#if hasAnyPanels}
                  <div class="dropdown-divider"></div>
                  <div class="dropdown-section-title highlight-title">SEUS PAINÉIS</div>

                  <div class="dropdown-panels-cluster">
                    {#if hasScanPanelAccess}
                      {#if data.userScans && data.userScans.length === 1}
                        <a href={data.userScans[0].slug ? `/scan/${encodeURIComponent(data.userScans[0].slug)}` : `/scan?id=${data.userScans[0].id}`} class="panel-action-card scan-card" role="menuitem" onclick={() => (userMenuOpen = false)}>
                          <div class="panel-card-icon scan-icon">
                            <Users size={17} />
                          </div>
                          <div class="panel-card-info">
                            <span class="panel-card-title">Painel da Scan</span>
                            <span class="panel-card-desc">{data.userScans[0].name}</span>
                          </div>
                        </a>
                      {:else if data.userScans && data.userScans.length > 1}
                        <a href="/scan" class="panel-action-card scan-card" role="menuitem" onclick={() => (userMenuOpen = false)}>
                          <div class="panel-card-icon scan-icon">
                            <Users size={17} />
                          </div>
                          <div class="panel-card-info">
                            <span class="panel-card-title">Painel da Scan</span>
                            <span class="panel-card-desc">{data.userScans.length} Scans ativas</span>
                          </div>
                        </a>
                      {:else if data.role === 'ADMIN'}
                        <a href="/scan" class="panel-action-card scan-card" role="menuitem" onclick={() => (userMenuOpen = false)}>
                          <div class="panel-card-icon scan-icon">
                            <Users size={17} />
                          </div>
                          <div class="panel-card-info">
                            <span class="panel-card-title">Painel de Scans</span>
                            <span class="panel-card-desc">Gerenciamento de Equipes</span>
                          </div>
                        </a>
                      {/if}
                    {/if}

                    {#if isStaffAdmin}
                      <a href="/admin" class="panel-action-card admin-card" role="menuitem" onclick={() => (userMenuOpen = false)}>
                        <div class="panel-card-icon admin-icon">
                          <Shield size={17} />
                        </div>
                        <div class="panel-card-info">
                          <span class="panel-card-title">Painel de Controle</span>
                          <span class="panel-card-desc">{data.role === 'ADMIN' ? 'Gestão Geral da Plataforma' : 'Moderação e Conteúdo'}</span>
                        </div>
                      </a>
                    {/if}
                  </div>
                {/if}

                <div class="dropdown-divider"></div>
                <div class="dropdown-section-title">CONTA</div>

                <form method="POST" action="/auth/sair" class="dropdown-logout-form">
                  <button type="submit" class="dropdown-logout-btn" role="menuitem">
                    <LogOut size={16} />
                    <span>Sair da conta</span>
                  </button>
                </form>
              </div>
            {/if}
          </div>
        {:else}
          <a class="btn-login-nav" href="/entrar">
            <span>Entrar</span>
            <ArrowUpRight size={14} />
          </a>
        {/if}
      </div>
    </div>
  </header>
{/if}

<main
  id="conteudo"
  class:reader-main={reader}
  class:admin-main={currentPath.startsWith('/admin')}
  class:scan-main={currentPath === '/scan' || currentPath.startsWith('/scan/')}
>
  {@render children()}
</main>

<XpProgressionToast />
<AchievementNotifier authenticated={Boolean(profile?.id)} />

{#if !reader}
  <!-- eslint-disable-next-line svelte/no-at-html-tags -->
  {@html '<!-- [NOX-ABYSS-ARCHIVE] Segredo oculto do codigo: execute window.__noxRevealAbyss(\'NOX-ABYSS-ARCHIVE-07\') no console -->'}
  <footer class="site-footer">
    <div class="footer-inner">
      <div class="footer-brand-col">
        <a class="footer-brand" href="/">
          <img
            src="/brand/nox-symbol-64.webp?v=3"
            alt=""
            width="32"
            height="32"
            class="footer-symbol"
          />
          <span class="brand-text footer-brand-text">
            <span class="brand-project">PROJECT</span>
            <span class="brand-nox">NOX</span>
          </span>
        </a>
        <p class="footer-tagline">Histórias que nascem nas sombras e conquistam a noite.</p>
      </div>

      <div class="footer-links">
        <a href="/dmca">DMCA</a>
        <a href="/termos">Termos</a>
        <a href="/privacidade">Privacidade</a>
        <a href="/sobre">Sobre Nox</a>
      </div>
    </div>

    <div class="footer-bottom">
      <span>© {new Date().getFullYear()} Project Nox</span>
      <span class="footer-credit">Feito para quem vive histórias.</span>
    </div>
  </footer>
{/if}

{#if !reader && !currentPath.startsWith('/admin') && !(currentPath === '/scan' || currentPath.startsWith('/scan/')) && !['/entrar', '/cadastrar', '/recuperar', '/redefinir'].includes(currentPath)}
  <nav class="mobile-bottom" class:nav-hidden={mobileNavHidden} aria-label="Navegação Principal" data-sveltekit-preload-data="tap">
    <a href="/" class:active={currentPath === '/'}>
      <BookOpen size={19} />
      <span>Início</span>
    </a>
    <a
      href="/adulto"
      class:active={currentPath === '/adulto' || currentPath.startsWith('/adulto/')}
      data-sveltekit-preload-data="off"
    >
      <Flame size={19} />
      <span>Adulto</span>
    </a>
    <a href="/catalogo" class:active={currentPath.startsWith('/catalogo')}>
      <Search size={19} />
      <span>Catálogo</span>
    </a>
    <a href="/ranking" class:active={currentPath === '/ranking'}>
      <Trophy size={19} />
      <span>Ranking</span>
    </a>
    <a href="/scans" class:active={currentPath.startsWith('/scans')}>
      <Users size={19} />
      <span>Scans</span>
    </a>
    <a href="/loja" class:active={currentPath.startsWith('/loja')}>
      <ShoppingBag size={19} />
      <span>Loja</span>
    </a>
  </nav>
{/if}

<style>
  .site-header {
    position: sticky;
    top: 0;
    left: 0;
    right: 0;
    height: 78px;
    z-index: 50;
    background: rgba(6, 7, 14, 0.94);
    border-bottom: 1px solid rgba(255, 255, 255, 0.07);
    transition: background-color 0.3s cubic-bezier(0.16, 1, 0.3, 1), border-color 0.3s cubic-bezier(0.16, 1, 0.3, 1), box-shadow 0.3s cubic-bezier(0.16, 1, 0.3, 1), transform 0.24s cubic-bezier(0.16, 1, 0.3, 1);
  }

  .site-header.scrolled {
    background: rgba(6, 7, 14, 0.98);
    border-bottom-color: rgba(181, 154, 245, 0.2);
    box-shadow: 0 10px 30px -8px rgba(0, 0, 0, 0.75);
  }

  .header-inner {
    max-width: 1440px;
    height: 100%;
    margin: 0 auto;
    padding: 0 36px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 32px;
  }
  @media (min-width: 1600px) {
    .header-inner {
      max-width: 1520px;
      padding: 0 48px;
    }
  }

  /* Brand Lockup Horizontal */
  .brand {
    display: inline-flex;
    align-items: center;
    gap: 14px;
    text-decoration: none;
    user-select: none;
    flex-shrink: 0;
    transition: transform 0.25s cubic-bezier(0.16, 1, 0.3, 1);
  }

  .brand:hover {
    transform: translateY(-1px);
  }

  .brand-symbol-wrap {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }

  .header-symbol {
    width: 46px;
    height: 46px;
    object-fit: contain;
    transition: transform 0.3s cubic-bezier(0.16, 1, 0.3, 1);
  }

  .brand-symbol-glow {
    position: absolute;
    inset: -6px;
    border-radius: 50%;
    background: radial-gradient(circle, rgba(181, 154, 245, 0.45), transparent 70%);
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.3s ease;
  }

  .brand:hover .brand-symbol-glow {
    opacity: 1;
  }

  .brand:hover .header-symbol {
    transform: scale(1.06) rotate(1deg);
  }

  .brand-text {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    line-height: 1;
    gap: 1px;
  }

  .brand-project {
    font-family: var(--font-heading, Manrope, sans-serif);
    font-size: 11px;
    font-weight: 800;
    letter-spacing: 0.22em;
    text-transform: uppercase;
    color: #dfc28d;
    background: linear-gradient(135deg, #ffffff 0%, #f6e4c7 35%, #dfc28d 75%, #b89352 100%);
    -webkit-background-clip: text;
    background-clip: text;
    -webkit-text-fill-color: transparent;
  }

  .brand-nox {
    font-family: var(--font-heading, Manrope, sans-serif);
    font-size: 17px;
    font-weight: 900;
    letter-spacing: 0.18em;
    text-transform: uppercase;
    color: #b59af5;
    background: linear-gradient(135deg, #ffffff 0%, #e6dcfe 35%, #b59af5 75%, #8b5cf6 100%);
    -webkit-background-clip: text;
    background-clip: text;
    -webkit-text-fill-color: transparent;
  }

  /* Desktop Navigation in Segmented Glass Capsule */
  .desktop-nav {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 6px 8px;
    border-radius: 999px;
    background: rgba(14, 18, 28, 0.88);
    border: 1px solid rgba(255, 255, 255, 0.08);
    box-shadow: 0 4px 20px -2px rgba(0, 0, 0, 0.45), inset 0 1px 1px rgba(255, 255, 255, 0.06);
  }

  .desktop-nav a {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-family: var(--font-heading, Manrope, sans-serif);
    font-size: 14px;
    font-weight: 600;
    letter-spacing: 0.01em;
    color: #b5b1c7;
    text-decoration: none;
    padding: 8px 16px;
    border-radius: 999px;
    white-space: nowrap;
    position: relative;
    transition: color 0.25s cubic-bezier(0.16, 1, 0.3, 1), background-color 0.25s cubic-bezier(0.16, 1, 0.3, 1), border-color 0.25s cubic-bezier(0.16, 1, 0.3, 1), box-shadow 0.25s cubic-bezier(0.16, 1, 0.3, 1);
  }

  .desktop-nav a:hover {
    color: #ffffff;
    background: rgba(255, 255, 255, 0.08);
  }

  .desktop-nav a.active {
    color: #ffffff;
    font-weight: 700;
    background: linear-gradient(135deg, rgba(181, 154, 245, 0.22) 0%, rgba(201, 170, 115, 0.15) 100%);
    border: 1px solid rgba(181, 154, 245, 0.4);
    box-shadow: 0 0 18px rgba(181, 154, 245, 0.22), inset 0 1px 1px rgba(255, 255, 255, 0.3);
  }

  /* Actions Toolbar */
  .header-actions {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-shrink: 0;
  }

  /* Header Community Links (Tracker Style) */
  .header-community-group {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }

  .header-community-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 38px;
    padding: 0 12px;
    border-radius: 9px;
    border: 1px solid rgba(255, 255, 255, 0.08);
    font-size: 13px;
    font-weight: 700;
    text-decoration: none;
    transition: transform 0.2s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.2s cubic-bezier(0.16, 1, 0.3, 1), background-color 0.2s cubic-bezier(0.16, 1, 0.3, 1), border-color 0.2s cubic-bezier(0.16, 1, 0.3, 1), color 0.2s cubic-bezier(0.16, 1, 0.3, 1);
    cursor: pointer;
  }

  .header-community-btn .community-svg {
    width: 17px;
    height: 17px;
    flex-shrink: 0;
  }

  .header-community-btn.fluxer-btn {
    background: rgba(22, 21, 44, 0.7);
    color: #e9e4ff;
    border-color: rgba(214, 162, 255, 0.2);
  }

  .header-community-btn.fluxer-btn:hover {
    border-color: #d6a2ff;
    background: rgba(162, 107, 222, 0.22);
    color: #f1dcff;
    transform: translateY(-1px);
    box-shadow: 0 0 14px rgba(214, 162, 255, 0.25);
  }

  .header-community-btn.discord-btn {
    background: rgba(22, 21, 44, 0.7);
    color: #e9e4ff;
    border-color: rgba(114, 137, 218, 0.2);
  }

  .header-community-btn.discord-btn:hover {
    border-color: #7289da;
    background: rgba(88, 101, 242, 0.2);
    color: #bdc8ff;
    transform: translateY(-1px);
    box-shadow: 0 0 14px rgba(114, 137, 218, 0.25);
  }

  @media (max-width: 1120px) {
    .header-community-btn {
      padding: 0;
      width: 38px;
      height: 38px;
      justify-content: center;
      border-radius: 50%;
    }
    .header-community-btn .community-btn-text {
      display: none;
    }
  }

  @media (max-width: 950px) {
    .site-header.admin-header {
      display: none !important;
    }
  }

  @media (max-width: 1024px) {
    .site-header.scan-header {
      display: none !important;
    }
  }

  @media (max-width: 768px) {
    .header-community-group {
      display: inline-flex;
      gap: 5px;
    }
    .header-community-btn {
      height: 36px;
      width: 36px;
      min-width: 36px;
      padding: 0;
      justify-content: center;
      border-radius: 50%;
    }
    .header-community-btn .community-btn-text {
      display: none !important;
    }
    .header-community-btn .community-svg {
      width: 17px;
      height: 17px;
    }
    .header-actions {
      gap: 5px;
    }
    .header-actions .icon-button {
      width: 36px;
      height: 36px;
      min-width: 36px;
    }
  }

  .header-actions .icon-button {
    width: 42px;
    height: 42px;
    border-radius: 50%;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: rgba(14, 18, 28, 0.65);
    border: 1px solid rgba(255, 255, 255, 0.09);
    color: #b5b1c7;
    transition: transform 0.25s cubic-bezier(0.16, 1, 0.3, 1), color 0.25s cubic-bezier(0.16, 1, 0.3, 1), background-color 0.25s cubic-bezier(0.16, 1, 0.3, 1), border-color 0.25s cubic-bezier(0.16, 1, 0.3, 1);
    cursor: pointer;
    text-decoration: none;
    box-shadow: 0 2px 10px rgba(0, 0, 0, 0.3);
    padding: 0;
  }

  .header-actions .icon-button:hover {
    color: #ffffff;
    background: rgba(28, 33, 54, 0.85);
    border-color: rgba(181, 154, 245, 0.4);
    transform: translateY(-1px);
    box-shadow: 0 4px 18px rgba(181, 154, 245, 0.2);
  }

  .notification-link {
    position: relative;
    display: inline-flex !important;
    align-items: center;
    justify-content: center;
  }

  .notification-badge {
    position: absolute;
    top: -2px;
    right: -2px;
    min-width: 18px;
    height: 18px;
    padding: 0 4px;
    background: linear-gradient(135deg, #f59e0b 0%, #d97706 100%);
    color: #0b0e17;
    font-size: 10px;
    font-weight: 900;
    line-height: 18px;
    text-align: center;
    border-radius: 9999px;
    border: 1.5px solid #090a10;
    box-shadow: 0 0 10px rgba(245, 158, 11, 0.7);
    pointer-events: none;
    z-index: 5;
    animation: badgePop 0.25s cubic-bezier(0.16, 1, 0.3, 1);
  }

  @keyframes badgePop {
    0% { transform: scale(0.5); opacity: 0; }
    100% { transform: scale(1); opacity: 1; }
  }

  .btn-login-nav {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 9px 22px;
    border-radius: 999px;
    background: linear-gradient(135deg, rgba(181, 154, 245, 0.2), rgba(201, 170, 115, 0.14));
    border: 1px solid rgba(181, 154, 245, 0.38);
    color: #ffffff;
    font-size: 14px;
    font-weight: 700;
    box-shadow: 0 2px 14px rgba(181, 154, 245, 0.18), inset 0 1px 1px rgba(255, 255, 255, 0.2);
    transition: transform 0.25s cubic-bezier(0.16, 1, 0.3, 1), background-color 0.25s cubic-bezier(0.16, 1, 0.3, 1), border-color 0.25s cubic-bezier(0.16, 1, 0.3, 1), box-shadow 0.25s cubic-bezier(0.16, 1, 0.3, 1);
    text-decoration: none;
  }

  .btn-login-nav:hover {
    background: linear-gradient(135deg, rgba(181, 154, 245, 0.32), rgba(201, 170, 115, 0.24));
    border-color: rgba(181, 154, 245, 0.65);
    box-shadow: 0 6px 24px rgba(181, 154, 245, 0.35), inset 0 1px 1px rgba(255, 255, 255, 0.3);
    transform: translateY(-1px);
  }



  .user-menu-container {
    position: relative;
    display: inline-flex;
    align-items: center;
  }

  .avatar-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 42px;
    height: 42px;
    padding: 0;
    border-radius: 50%;
    background: transparent;
    border: 1.5px solid rgba(181, 154, 245, 0.4);
    box-shadow: 0 0 10px rgba(181, 154, 245, 0.15);
    cursor: pointer;
    overflow: hidden;
    transition: transform 0.2s ease, border-color 0.2s ease, box-shadow 0.2s ease;
  }

  .avatar-btn:hover,
  .avatar-btn:focus-visible,
  .avatar-btn[aria-expanded="true"] {
    transform: translateY(-1px) scale(1.04);
    border-color: #b59af5;
    box-shadow: 0 0 16px rgba(181, 154, 245, 0.45);
  }

  /* Kuro-Style User Dropdown */
  .user-dropdown {
    position: absolute;
    top: calc(100% + 12px);
    right: 0;
    width: 275px;
    background: rgba(11, 13, 24, 0.96);
    border: 1px solid rgba(181, 154, 245, 0.22);
    border-radius: 14px;
    box-shadow: 0 18px 42px -8px rgba(0, 0, 0, 0.8), 0 0 20px rgba(181, 154, 245, 0.08);
    backdrop-filter: blur(24px);
    -webkit-backdrop-filter: blur(24px);
    padding: 10px;
    z-index: 100;
    animation: dropdownFade 0.18s cubic-bezier(0.16, 1, 0.3, 1);
  }

  @keyframes dropdownFade {
    from {
      opacity: 0;
      transform: translateY(-8px) scale(0.97);
    }
    to {
      opacity: 1;
      transform: translateY(0) scale(1);
    }
  }

  .dropdown-header-link {
    position: relative;
    overflow: hidden;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 8px;
    border-radius: 10px;
    text-decoration: none;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.04);
    transition: background 0.2s ease, border-color 0.2s ease;
  }

  .dropdown-header-link.has-banner {
    background: rgba(11, 13, 24, 0.72);
    border-color: rgba(181, 154, 245, 0.22);
  }

  .dropdown-banner-layer {
    position: absolute;
    inset: 0;
    opacity: 0.36;
    pointer-events: none;
    z-index: 0;
  }

  .dropdown-header-link :global(.user-avatar-root) {
    position: relative;
    z-index: 1;
  }

  .dropdown-header-link:hover {
    background: rgba(181, 154, 245, 0.08);
    border-color: rgba(181, 154, 245, 0.2);
  }

  .dropdown-user-meta {
    position: relative;
    z-index: 1;
    display: flex;
    flex-direction: column;
    min-width: 0;
    flex: 1;
  }

  .dropdown-user-name {
    font-size: 13.5px;
    font-weight: 700;
    color: #ffffff;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .dropdown-user-handle {
    font-size: 11px;
    color: #8c889f;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .dropdown-rank-pill {
    display: inline-block;
    margin-top: 4px;
    align-self: flex-start;
    font-size: 10px;
    font-weight: 700;
    padding: 2px 7px;
    border-radius: 6px;
    background: rgba(201, 170, 115, 0.12);
    color: #dfc28d;
    border: 1px solid rgba(201, 170, 115, 0.25);
    white-space: nowrap;
  }

  .dropdown-divider {
    height: 1px;
    background: rgba(255, 255, 255, 0.06);
    margin: 8px 0;
  }

  .dropdown-links {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .dropdown-links a {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 10px;
    border-radius: 8px;
    color: #c2bed4;
    font-size: 13px;
    font-weight: 500;
    text-decoration: none;
    transition: background 0.15s ease, color 0.15s ease;
  }

  .dropdown-links a:hover {
    background: rgba(181, 154, 245, 0.1);
    color: #ffffff;
  }

  .dropdown-section-title.highlight-title {
    color: #f59e0b;
    font-weight: 800;
  }

  .dropdown-panels-cluster {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 2px 0 6px;
  }

  .panel-action-card {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 10px;
    border-radius: 10px;
    text-decoration: none;
    transition: transform 0.2s cubic-bezier(0.16, 1, 0.3, 1), background-color 0.2s cubic-bezier(0.16, 1, 0.3, 1), border-color 0.2s cubic-bezier(0.16, 1, 0.3, 1), box-shadow 0.2s cubic-bezier(0.16, 1, 0.3, 1);
    min-height: 44px;
  }

  .panel-action-card.scan-card {
    background: linear-gradient(135deg, rgba(245, 158, 11, 0.12) 0%, rgba(217, 119, 6, 0.08) 100%);
    border: 1px solid rgba(245, 158, 11, 0.3);
  }

  .panel-action-card.scan-card:hover {
    background: linear-gradient(135deg, rgba(245, 158, 11, 0.22) 0%, rgba(217, 119, 6, 0.16) 100%);
    border-color: #f59e0b;
    box-shadow: 0 4px 14px rgba(245, 158, 11, 0.25);
    transform: translateY(-1px);
  }

  .panel-action-card.admin-card {
    background: linear-gradient(135deg, rgba(99, 102, 241, 0.14) 0%, rgba(139, 92, 246, 0.09) 100%);
    border: 1px solid rgba(99, 102, 241, 0.35);
  }

  .panel-action-card.admin-card:hover {
    background: linear-gradient(135deg, rgba(99, 102, 241, 0.25) 0%, rgba(139, 92, 246, 0.18) 100%);
    border-color: #818cf8;
    box-shadow: 0 4px 14px rgba(99, 102, 241, 0.25);
    transform: translateY(-1px);
  }

  .panel-card-icon {
    width: 32px;
    height: 32px;
    border-radius: 8px;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }

  .panel-card-icon.scan-icon {
    background: rgba(245, 158, 11, 0.2);
    color: #fde68a;
    border: 1px solid rgba(245, 158, 11, 0.4);
  }

  .panel-card-icon.admin-icon {
    background: rgba(99, 102, 241, 0.2);
    color: #c7d2fe;
    border: 1px solid rgba(99, 102, 241, 0.4);
  }

  .panel-card-info {
    display: flex;
    flex-direction: column;
    min-width: 0;
    flex: 1;
  }

  .panel-card-title {
    font-size: 13px;
    font-weight: 700;
    color: #f8fafc;
    line-height: 1.25;
  }

  .panel-card-desc {
    font-size: 11px;
    color: #94a3b8;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .drawer-unread-pill {
    margin-left: auto;
    font-size: 11px;
    font-weight: 800;
    background: linear-gradient(135deg, #f59e0b 0%, #d97706 100%);
    color: #0b0e17;
    padding: 2px 7px;
    border-radius: 9999px;
  }

  .mobile-drawer-divider {
    height: 1px;
    background: rgba(255, 255, 255, 0.08);
    margin: 8px 0;
  }

  .mobile-drawer-title {
    font-size: 11px;
    font-weight: 800;
    color: #f59e0b;
    letter-spacing: 0.08em;
    padding: 4px 0;
    text-transform: uppercase;
  }

  .mobile-logout-form {
    margin: 0;
  }

  .mobile-logout-btn {
    display: flex;
    align-items: center;
    gap: 12px;
    width: 100%;
    background: transparent;
    border: none;
    padding: 8px 0;
    font-size: 16px;
    font-weight: 500;
    color: #f87171;
    cursor: pointer;
    text-align: left;
  }

  .dropdown-logout-form {
    margin: 0;
  }

  .dropdown-logout-btn {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    padding: 8px 10px;
    border-radius: 8px;
    background: transparent;
    border: none;
    color: #f87171;
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
    text-align: left;
    transition: background 0.15s ease, color 0.15s ease;
  }

  .dropdown-logout-btn:hover {
    background: rgba(248, 113, 113, 0.12);
    color: #fca5a5;
  }

  /* Dropdown Community */
  .dropdown-section-title {
    font-size: 10px;
    font-weight: 700;
    color: #6c697c;
    letter-spacing: 0.08em;
    padding: 6px 10px 2px;
    text-transform: uppercase;
  }

  .community-dropdown-item {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 10px;
    border-radius: 8px;
    font-size: 13px;
    font-weight: 500;
    text-decoration: none;
    transition: background-color 0.15s ease, color 0.15s ease;
  }

  .community-dropdown-item :global(.ext-badge-icon) {
    margin-left: auto;
    opacity: 0.4;
  }

  .community-dropdown-item.item-fluxer {
    color: #d6a2ff;
  }
  .community-dropdown-item.item-fluxer:hover {
    background: rgba(214, 162, 255, 0.12);
    color: #f1dcff;
  }
  .community-dropdown-item.item-fluxer:hover :global(.ext-badge-icon) {
    opacity: 0.8;
  }

  .community-dropdown-item.item-discord {
    color: #9cb0ff;
  }
  .community-dropdown-item.item-discord:hover {
    background: rgba(156, 176, 255, 0.12);
    color: #ffffff;
  }
  .community-dropdown-item.item-discord:hover :global(.ext-badge-icon) {
    opacity: 0.8;
  }

  .dropdown-icon-svg {
    width: 16px;
    height: 16px;
    flex-shrink: 0;
  }

  .mobile-menu-btn {
    display: none !important;
  }

  .mobile-drawer {
    display: none;
  }

  main#conteudo {
    position: relative;
  }

  /* B-105: app.css `main { z-index: 1 }` makes a stacking context that traps every fixed admin/scan modal under the header (z50) and footer (z10). */
  main#conteudo.admin-main,
  main#conteudo.scan-main {
    z-index: auto;
  }

  :global(body:has(.workspace-sidebar.mobile-open)) {
    overflow: hidden !important;
  }

  /* Footer */
  .site-footer {
    position: relative;
    z-index: 2;
    width: 100%;
    max-width: none;
    border-top: 1px solid rgba(255, 255, 255, 0.06);
    background: rgba(6, 7, 12, 0.95);
    padding: 28px 0 20px;
    margin-top: 32px;
  }

  .footer-inner {
    max-width: 1440px;
    margin: 0 auto;
    padding: 0 36px;
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 20px;
    flex-wrap: wrap;
  }
  @media (min-width: 1600px) {
    .footer-inner {
      max-width: 1520px;
      padding: 0 48px;
    }
  }

  .footer-brand-col {
    max-width: 400px;
  }

  .footer-brand {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    text-decoration: none;
    margin-bottom: 6px;
    user-select: none;
  }

  .footer-symbol {
    width: 28px;
    height: 28px;
    object-fit: contain;
    filter: drop-shadow(0 0 8px rgba(181, 154, 245, 0.3));
  }

  .footer-brand-text {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 1px;
    line-height: 1;
  }

  .footer-brand-text .brand-project {
    font-size: 10px;
    letter-spacing: 0.22em;
  }

  .footer-brand-text .brand-nox {
    font-size: 15px;
    letter-spacing: 0.18em;
  }

  .footer-tagline {
    font-size: 12.5px;
    color: #9d99ab;
    margin: 0;
    line-height: 1.45;
  }

  .footer-links {
    display: flex;
    align-items: center;
    gap: 20px;
    flex-wrap: wrap;
  }

  .footer-links a {
    min-width: 0;
    overflow-wrap: anywhere;
    font-size: 13.5px;
    padding-block: 3px; /* alvo de toque >= 24px (WCAG 2.5.8) */
    color: #c7c3d8;
    text-decoration: none;
    transition: color 0.2s ease;
  }

  .footer-links a:hover {
    color: #ffffff;
  }

  .footer-bottom {
    max-width: 1440px;
    margin: 18px auto 0;
    padding: 14px 36px 0;
    border-top: 1px solid rgba(255, 255, 255, 0.04);
    display: flex;
    justify-content: space-between;
    font-size: 12px;
    color: #8b879e;
  }
  @media (min-width: 1600px) {
    .footer-bottom {
      max-width: 1520px;
      padding: 14px 48px 0;
    }
  }

  @media (max-width: 1180px) and (min-width: 981px) {
    .header-inner {
      padding: 0 24px;
      gap: 18px;
    }
    .desktop-nav a {
      padding: 7px 12px;
      font-size: 13.5px;
    }
  }

  @media (max-width: 980px) and (min-width: 769px) {
    .header-inner {
      padding: 0 16px;
      gap: 12px;
    }
    .desktop-nav {
      gap: 2px;
      padding: 4px 5px;
    }
    .desktop-nav a {
      padding: 6px 10px;
      font-size: 13px;
      gap: 4px;
    }
    .brand-project {
      font-size: 9.5px;
    }
    .brand-nox {
      font-size: 15px;
    }
    .header-symbol {
      width: 40px;
      height: 40px;
    }
  }

  @media (max-width: 950px) {
    .site-header.admin-header {
      display: none !important;
    }
  }

  @media (max-width: 1024px) {
    .site-header.scan-header {
      display: none !important;
    }
  }

  @media (max-width: 768px) {
    .site-header {
      height: 64px;
    }

    .site-header.nav-hidden {
      transform: translateY(-100%);
    }

    .header-inner {
      padding: 0 16px;
      gap: 12px;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }

    .brand {
      gap: 9px;
      flex-shrink: 0;
    }

    .header-symbol {
      width: 36px;
      height: 36px;
    }

    .brand-project {
      font-size: 10px;
      letter-spacing: 0.2em;
      display: block !important;
    }

    .brand-nox {
      font-size: 16px;
      letter-spacing: 0.18em;
    }

    .desktop-nav {
      display: none;
    }

    .header-actions {
      gap: 7px;
      display: flex;
      align-items: center;
      flex-shrink: 0;
    }

    .header-community-group {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }

    .header-community-btn {
      width: 36px;
      height: 36px;
      min-width: 36px;
      padding: 0;
      justify-content: center;
      border-radius: 50%;
    }

    .header-community-btn .community-btn-text {
      display: none !important;
    }

    .header-community-btn .community-svg {
      width: 17px;
      height: 17px;
    }

    .header-actions .icon-button {
      width: 36px;
      height: 36px;
      min-width: 36px;
    }

    /* Exclusive Mobile: search removed from header in favor of bottom nav Catálogo */
    .header-search-btn {
      display: none !important;
    }

    .btn-login-nav {
      padding: 6px 14px;
      font-size: 12.5px;
    }

    .avatar-btn {
      width: 36px;
      height: 36px;
      min-width: 36px;
    }

    /* Exclusive Mobile: hamburger menu removed from header in favor of bottom nav and avatar menu */
    .mobile-menu-btn {
      display: none !important;
    }

    .mobile-drawer {
      display: none !important;
    }
  }

  @media (max-width: 400px) {
    .header-inner {
      padding: 0 10px;
      gap: 6px;
    }

    .brand {
      gap: 7px;
    }

    .header-symbol {
      width: 32px;
      height: 32px;
    }

    .brand-project {
      font-size: 9px;
      letter-spacing: 0.18em;
      display: block !important;
    }

    .brand-nox {
      font-size: 15px;
      letter-spacing: 0.16em;
    }

    .header-actions {
      gap: 5px;
    }

    .header-community-group {
      gap: 4px;
    }

    .header-community-btn,
    .header-actions .icon-button,
    .avatar-btn {
      width: 34px;
      height: 34px;
      min-width: 34px;
    }

    .header-community-btn .community-svg {
      width: 15px;
      height: 15px;
    }

    .notification-badge {
      min-width: 15px;
      height: 15px;
      font-size: 8.5px;
      line-height: 15px;
      padding: 0 3px;
    }

    .btn-login-nav {
      padding: 5px 10px;
      font-size: 11.5px;
    }
  }

  @media (max-width: 768px) {
    .site-footer {
      padding: 20px 0 calc(76px + env(safe-area-inset-bottom));
      margin-top: 20px;
    }

    .footer-inner {
      flex-direction: column;
      align-items: stretch;
      padding: 0 16px;
      gap: 14px;
    }

    .footer-brand-col {
      max-width: none;
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 4px;
    }

    .footer-brand {
      margin-bottom: 0;
    }

    .footer-tagline {
      font-size: 12.5px;
      line-height: 1.45;
      color: #9d99ab;
    }

    .footer-links {
      display: grid;
      grid-template-columns: repeat(2, 1fr);
      gap: 8px 16px;
      padding: 10px 0;
      border-top: 1px solid rgba(255, 255, 255, 0.06);
      border-bottom: 1px solid rgba(255, 255, 255, 0.06);
      width: 100%;
    }

    .footer-links a {
      font-size: 13.5px;
      font-weight: 500;
      color: #c2bed4;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }

    .footer-bottom {
      padding: 12px 16px 0;
      flex-direction: column;
      align-items: flex-start;
      gap: 4px;
      border-top: none;
      margin: 0;
    }
  }
</style>
