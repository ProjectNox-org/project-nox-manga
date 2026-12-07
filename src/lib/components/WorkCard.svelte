<script lang="ts">
  import type { Work } from '$lib/types';
  import { kindLabels, statusLabels } from '$lib/types';
  import { isAdultWork } from '$lib/adult-classification';
  import { BookOpen, Sparkles, Eye, ShieldCheck } from '@lucide/svelte';
  import { page } from '$app/state';
  import { resolveCoverUrl, resolveOriginalCoverUrl } from '$lib/covers';
  import { deferImage } from '$lib/actions/defer-image';
  import { decodeHtmlEntities } from '$lib/html-entities';

  let {
    work,
    index = 0,
    blurNsfw,
    eager = false,
    priority = 'auto'
  }: {
    work: Work & {
      work_scans?: any[];
      primary_scan?: any;
      contentRating?: string | null;
      coverId?: string | null;
      is_adult?: boolean | null;
      isAdult?: boolean | null;
      tags?: any[];
    };
    index?: number;
    blurNsfw?: boolean;
    eager?: boolean;
    priority?: 'high' | 'auto' | 'low';
  } = $props();

  let isAdult = $derived(isAdultWork(work));
  let effectiveBlur = $derived(
    isAdult && (blurNsfw !== undefined ? blurNsfw : (page.data?.blurNsfw ?? true))
  );

  let scanInfo = $derived.by(() => {
    const list = (work.work_scans || []).filter((ws: any) => ws.scans && ws.scans.name);
    if (list.length === 0) {
      if (work.primary_scan?.name) {
        return {
          name: work.primary_scan.name,
          logo_id: work.primary_scan.logo_id || work.primary_scan.logoId,
          is_official: work.primary_scan.is_official || work.primary_scan.isOfficial,
          extraCount: 0
        };
      }
      return null;
    }
    const primaryRow = list.find((ws: any) => ws.is_primary || ws.isPrimary) || list[0];
    const primary = primaryRow.scans;
    const extraCount = list.length - 1;
    return {
      name: primary.name,
      logo_id: primary.logo_id || primary.logoId,
      is_official: primary.is_official || primary.isOfficial,
      extraCount
    };
  });

  function formatViews(n?: number): string {
    if (!n) return '0';
    if (n >= 1_000_000) return (n / 1_000_000).toFixed(1).replace('.0', '') + 'M';
    if (n >= 1_000) return (n / 1_000).toFixed(1).replace('.0', '') + 'k';
    return String(n);
  }

  let coverSrc = $derived(resolveCoverUrl(work.cover_id || work.coverId, work.slug, work.id, { size: 'thumb' }));
  let hasCover = $derived(Boolean(work.cover_id || work.coverId));
  let placeholderLetter = $derived(decodeHtmlEntities(work.title).trim().charAt(0).toUpperCase() || '?');

  function fallbackCover(node: HTMLImageElement) {
    const onError = () => {
      if (node.src.includes('size=thumb') || node.src.includes('size=hero')) {
        node.src = resolveOriginalCoverUrl(node.src);
        return;
      }
      if (!node.src.includes('/brand/nox-symbol.webp')) {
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
</script>

<a
  class="editorial-card"
  href="/obra/{work.slug}"
  data-sveltekit-preload-data="tap"
  style="--stagger:{index * 40}ms"
>
  <div class="card-inner">
    <div class="card-media">
      {#if hasCover}
        {#if eager}
          <img
            use:fallbackCover
            src={coverSrc}
            alt="Capa de {decodeHtmlEntities(work.title)}"
            loading="eager"
            fetchpriority={priority}
            decoding="async"
            width="300"
            height="420"
            class="card-img"
            class:blurred-cover={effectiveBlur}
          />
        {:else}
          <img
            use:fallbackCover
            use:deferImage={{ src: coverSrc }}
            src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='1' height='1'/%3E"
            alt="Capa de {decodeHtmlEntities(work.title)}"
            loading="lazy"
            fetchpriority="auto"
            decoding="async"
            width="300"
            height="420"
            class="card-img"
            class:blurred-cover={effectiveBlur}
          />
        {/if}
      {:else}
        <div class="cover-placeholder" aria-hidden="true">{placeholderLetter}</div>
      {/if}

      <!-- 1 + 2. Top row: views left, type/featured right; wraps instead of overlapping -->
      <div class="card-top-badges">
        <div class="card-views-top-left" title="{work.views_total || 0} visualizações">
          <Eye size={11} />
          <span>{formatViews(work.views_total)}</span>
        </div>

        <div class="card-badges-top-right">
          {#if work.featured}
            <span class="featured-chip"><Sparkles size={11} /> Destaque</span>
          {/if}
          <span class="kind-chip">{kindLabels[work.kind] || work.kind || 'Mangá'}</span>
        </div>
      </div>

      <!-- 3. +18: Inferior Esquerdo (Bottom-Left) - Único indicador de +18 -->
      {#if isAdult}
        <span class="adult-badge-bottom-left">+18</span>
      {/if}

      <!-- 4. Scan: Inferior Direito (Bottom-Right - sem fallback de Project Nox, múltiplos compactos) -->
      {#if scanInfo}
        <div class="card-scan-bottom-right" title="Traduzido por {scanInfo.name}{scanInfo.extraCount > 0 ? ` (+${scanInfo.extraCount} scans)` : ''}">
          {#if scanInfo.logo_id}
            <img src="/media/{scanInfo.logo_id}" alt="" class="scan-chip-logo" />
          {:else if scanInfo.is_official}
            <ShieldCheck size={11} class="scan-official-icon" />
          {/if}
          <span class="scan-chip-name">
            {scanInfo.name}
            {#if scanInfo.extraCount > 0}
              <span class="scan-extra-tag">× +{scanInfo.extraCount}</span>
            {/if}
          </span>
        </div>
      {/if}

      <div class="card-gradient"></div>

      <div class="card-hover-action">
        <span class="action-pill"><BookOpen size={14} /> Ler Obra</span>
      </div>
    </div>

    <div class="card-meta">
      <h3 class="card-title" title={decodeHtmlEntities(work.title)}>{decodeHtmlEntities(work.title)}</h3>
      <span class="kind-chip mobile-kind-chip">{kindLabels[work.kind] || work.kind || 'Mangá'}</span>
      <div class="card-sub">
        <span class="card-status">{statusLabels[work.status] || work.status}</span>
        {#if work.year}
          <span class="meta-dot">·</span>
          <span class="card-year">{work.year}</span>
        {/if}
      </div>
    </div>
  </div>
</a>

<style>
  .editorial-card {
    display: flex;
    flex-direction: column;
    position: relative;
    width: 100%;
    min-width: 0;
    container-type: inline-size;
    border-radius: 14px;
    background: #0d101a;
    border: 1px solid rgba(255, 255, 255, 0.08);
    overflow: hidden;
    text-decoration: none;
    transition: transform 0.35s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.35s cubic-bezier(0.16, 1, 0.3, 1), border-color 0.35s cubic-bezier(0.16, 1, 0.3, 1);
    animation: cardFadeIn 0.5s cubic-bezier(0.16, 1, 0.3, 1) both;
    animation-delay: var(--stagger, 0ms);
  }

  .card-inner {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-width: 0;
    width: 100%;
  }

  @keyframes cardFadeIn {
    from {
      opacity: 0;
      transform: translateY(12px);
    }
    to {
      opacity: 1;
      transform: translateY(0);
    }
  }

  .editorial-card:hover {
    transform: translateY(-5px);
    border-color: rgba(181, 154, 245, 0.38);
    box-shadow: 0 16px 36px -8px rgba(109, 40, 217, 0.28), 0 0 20px rgba(181, 154, 245, 0.12);
  }

  .card-media {
    position: relative;
    width: 100%;
    aspect-ratio: 5 / 7;
    overflow: hidden;
    background: linear-gradient(135deg, #0f111c, #191c32);
  }

  .card-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    object-position: center;
    transition: transform 0.5s cubic-bezier(0.16, 1, 0.3, 1);
  }

  .cover-placeholder {
    width: 100%;
    height: 100%;
    display: grid;
    place-items: center;
    background: linear-gradient(135deg, #17122a, #302052);
    color: #e9ddff;
    font-size: clamp(28px, 5vw, 48px);
    font-weight: 800;
  }

  .editorial-card:hover .card-img {
    transform: scale(1.05);
  }

  .card-fallback {
    width: 100%;
    height: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 20px;
    text-align: center;
    background: linear-gradient(135deg, #0f1220, #191c32);
  }

  .fallback-logo {
    font-size: 14px;
    font-weight: 800;
    letter-spacing: 0.2em;
    color: #b59af5;
    margin-bottom: 8px;
  }

  .fallback-title {
    font-size: 16px;
    color: #ffffff;
  }

  /* Single top row: views + badges share the space, so a narrow card wraps the
     badge group under the counter instead of letting it overlap/cut. */
  .card-top-badges {
    position: absolute;
    top: 9px;
    left: 9px;
    right: 9px;
    display: flex;
    align-items: flex-start;
    flex-wrap: wrap;
    gap: 5px;
    row-gap: 4px;
    z-index: 5;
    pointer-events: none;
  }

  .card-views-top-left {
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 3px 7px;
    border-radius: 6px;
    background: rgba(8, 10, 18, 0.9);
    border: 1px solid rgba(255, 255, 255, 0.14);
    color: #e2e8f0;
    font-size: 10px;
    font-weight: 700;
    pointer-events: none;
  }

  .adult-badge-bottom-left {
    position: absolute;
    bottom: 9px;
    left: 9px;
    background: #dc2626;
    color: #ffffff;
    font-size: 10px;
    font-weight: 800;
    padding: 2px 7px;
    border-radius: 5px;
    letter-spacing: 0.04em;
    box-shadow: 0 2px 8px rgba(220, 38, 38, 0.55);
    z-index: 5;
    pointer-events: none;
  }

  .card-scan-bottom-right {
    position: absolute;
    bottom: 9px;
    right: 9px;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 7px;
    border-radius: 6px;
    background: rgba(8, 10, 18, 0.92);
    border: 1px solid rgba(139, 92, 246, 0.34);
    color: #c4b5fd;
    font-size: 10px;
    font-weight: 650;
    max-width: 140px;
    z-index: 5;
    pointer-events: none;
  }

  .scan-chip-logo {
    width: 13px;
    height: 13px;
    border-radius: 3px;
    object-fit: cover;
    flex-shrink: 0;
  }

  .scan-chip-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .scan-extra-tag {
    font-size: 9px;
    font-weight: 700;
    color: #dfc28d;
    margin-left: 3px;
  }

  .card-badges-top-right {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    flex-wrap: wrap;
    gap: 5px;
    row-gap: 4px;
    margin-left: auto;
    min-width: 0;
    pointer-events: none;
  }

  .kind-chip {
    font-size: 10px;
    font-weight: 750;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: #dfc28d;
    background: rgba(8, 10, 18, 0.92);
    padding: 3px 7px;
    border-radius: 6px;
    border: 1px solid rgba(223, 194, 141, 0.32);
    white-space: nowrap;
    max-width: 100%;
  }

  .mobile-kind-chip {
    display: none;
    align-self: flex-start;
  }

  .featured-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 10px;
    font-weight: 700;
    color: #ffffff;
    background: linear-gradient(135deg, #7c3aed, #6d28d9);
    padding: 3px 8px;
    border-radius: 6px;
    border: 1px solid rgba(181, 154, 245, 0.4);
  }

  .card-gradient {
    position: absolute;
    inset: 0;
    background: linear-gradient(
      to bottom,
      transparent 50%,
      rgba(10, 12, 20, 0.6) 80%,
      rgba(10, 12, 20, 0.95) 100%
    );
    pointer-events: none;
  }

  .card-hover-action {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    background: rgba(7, 8, 15, 0.68);
    opacity: 0;
    transition: opacity 0.3s ease;
    z-index: 3;
  }

  .editorial-card:hover .card-hover-action {
    opacity: 1;
  }

  .action-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 8px 16px;
    border-radius: 999px;
    background: rgba(181, 154, 245, 0.9);
    color: #0d091e;
    font-size: 13px;
    font-weight: 700;
    box-shadow: 0 4px 16px rgba(181, 154, 245, 0.4);
    transform: translateY(6px);
    transition: transform 0.3s cubic-bezier(0.16, 1, 0.3, 1);
  }

  .editorial-card:hover .action-pill {
    transform: translateY(0);
  }

  .card-meta {
    padding: 10px 12px 12px;
    display: flex;
    flex-direction: column;
    gap: 5px;
    min-width: 0;
  }

  .card-title {
    font-size: 14px;
    font-weight: 750;
    color: #f1f5f9;
    margin: 0;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    text-overflow: ellipsis;
    line-height: 1.35;
    min-height: 2.7em;
    min-width: 0;
    word-break: break-word;
    overflow-wrap: anywhere;
    transition: color 0.2s ease;
  }

  .editorial-card:hover .card-title {
    color: #b59af5;
  }

  .card-sub {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 3px 6px;
    font-size: 12px;
    color: #8c899a;
    min-width: 0;
  }

  .card-status {
    color: #dfc28d;
    font-weight: 600;
  }

  .meta-dot {
    color: #4b4859;
  }

  .card-year {
    color: #94a3b8;
  }

  .blurred-cover {
    filter: blur(18px) brightness(0.65);
    transform: scale(1.12);
  }

  @media (max-width: 639px) {
    /* Default for 2-column mobile grids (/scans, /u, /biblioteca): vertical card avoids 60px text crushes */
    .card-media {
      width: 100%;
      height: auto;
      max-height: none;
      aspect-ratio: 5 / 7;
    }

    .card-top-badges {
      top: 6px;
      left: 6px;
      right: 6px;
    }

    .card-views-top-left {
      padding: 2px 6px;
      font-size: 9.5px;
      border-radius: 5px;
    }

    .adult-badge-bottom-left {
      bottom: 6px;
      left: 6px;
      padding: 2px 6px;
      font-size: 9.5px;
    }

    .card-badges-top-right,
    .card-scan-bottom-right,
    .card-hover-action {
      display: none;
    }

    .mobile-kind-chip {
      display: inline-flex;
      font-size: 9.5px;
      padding: 2px 6px;
    }

    .card-meta {
      min-width: 0;
      padding: 9px 10px 11px;
      gap: 5px;
    }

    .card-title {
      min-height: 2.6em;
      font-size: 13.5px;
      line-height: 1.3;
    }

    .card-sub {
      font-size: 11.5px;
    }

    /* 1-column mobile grids (/catalogo, /me): horizontal card with generous text width */
    @container (min-width: 260px) {
      .card-inner {
        display: grid;
        grid-template-columns: 92px minmax(0, 1fr);
        gap: 12px;
        align-items: start;
        padding: 10px;
        box-sizing: border-box;
      }

      .card-media {
        width: 92px;
        border-radius: 9px;
      }

      .card-meta {
        padding: 2px 0;
        gap: 6px;
      }

      .card-title {
        min-height: 0;
        font-size: 14px;
        line-height: 1.35;
      }

      .card-sub {
        font-size: 12px;
      }
    }
  }

  .adult-badge {
    background: #dc2626;
    color: #ffffff;
    font-size: 10px;
    font-weight: 800;
    padding: 2px 6px;
    border-radius: 4px;
    letter-spacing: 0.04em;
    box-shadow: 0 2px 8px rgba(220, 38, 38, 0.5);
  }

  .nsfw-overlay {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 4;
    pointer-events: none;
  }

  .nsfw-tag {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 5px 10px;
    border-radius: 999px;
    background: rgba(15, 18, 29, 0.94);
    border: 1px solid rgba(239, 68, 68, 0.5);
    color: #fca5a5;
    font-size: 11px;
    font-weight: 800;
    letter-spacing: 0.08em;
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.6);
  }
</style>
