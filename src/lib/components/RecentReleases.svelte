<script lang="ts">
  import {
    ArrowRight,
    BookOpen,
    Clock,
    AlertTriangle,
    RefreshCw
  } from '@lucide/svelte';
  import { isAdultWork, type HomeMode } from '$lib/adult-classification';
  import { kindLabels, relativeTime } from '$lib/types';
  import { page } from '$app/state';
  import { resolveCoverUrl, resolveOriginalCoverUrl } from '$lib/covers';
  import { decodeHtmlEntities } from '$lib/html-entities';
  import { chapterDisplayNumber, chapterReaderHref, compareChapterIdentity } from '$lib/chapter-identity';
  import { deferImage } from '$lib/actions/defer-image';
  import { connectReleasesRealtime, mergeIncrementalReleases } from '$lib/releases-realtime-client';

  type ReleaseItem = {
    workId: string;
    workSlug: string;
    workTitle: string;
    coverId: string | null;
    kind: string;
    contentRating?: string | null;
    ageRating?: number | string | null;
    isAdult?: boolean;
    latestPublishedAt: string;
    chapters: Array<{
      id: string;
      number: number | string | null;
      display_number?: string | null;
      canonical_chapter_key?: string | null;
      chapter_order_key?: string | null;
      chapter_kind?: string | null;
      edition?: string | null;
      language?: string | null;
      title: string | null;
      publishedAt: string;
    }>;
  };

  type Props = {
    releases: ReleaseItem[];
    loadError?: boolean;
    isStale?: boolean;
    mode?: HomeMode;
  };

  let { releases = [], loadError = false, isStale = false, mode = 'NORMAL' }: Props = $props();

  let streamedReleases = $state<ReleaseItem[] | null>(null);
  $effect(() => {
    void releases;
    void mode;
    streamedReleases = null;
  });

  let currentReleases = $derived(streamedReleases ?? releases ?? []);

  $effect(() => {
    const activeMode = mode;
    return connectReleasesRealtime({
      mode: activeMode,
      getCurrentTopTimestamp: () => currentReleases[0]?.latestPublishedAt || null,
      onRefreshNeeded: async () => {
        const res = await fetch(`/api/releases?mode=${encodeURIComponent(activeMode)}&limit=18`, {
          cache: 'no-store',
          credentials: 'same-origin'
        });
        if (!res.ok) return;
        const payload = await res.json();
        if (Array.isArray(payload?.releases) && payload.releases.length > 0) {
          streamedReleases = mergeIncrementalReleases(currentReleases, payload.releases, 18);
        }
      }
    });
  });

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

<section id="lancamentos" class="releases-section">
  <div class="releases-header">
    <div class="title-cluster">
      <h2 class="releases-title">
        <span class="title-accent-bar"></span>
        <span>Lançamentos</span>
      </h2>
      <span class="releases-subtitle">
        {mode === 'ADULT'
          ? 'Capítulos +18 recém-publicados pelos scans e tradutores'
          : 'Capítulos recém-publicados pelos scans e tradutores'}
      </span>
    </div>

    <div class="header-right-tools">
      <a href={mode === 'ADULT' ? '/catalogo?tag=adulto-18&adult=1' : '/lancamentos'} class="view-all-link">
        <span>{mode === 'ADULT' ? 'Ver catálogo +18' : 'Ver todos os lançamentos'}</span>
        <ArrowRight size={14} />
      </a>
    </div>
  </div>

  {#if isStale}
    <div class="stale-notice">
      <RefreshCw size={14} />
      <span>Exibindo lançamentos em cache temporário. Atualizando dados...</span>
    </div>
  {/if}

  {#if currentReleases.length > 0}
    <div class="releases-grid">
      {#each currentReleases as rel, i (rel.workId)}
        {@const isAdult =
          mode === 'ADULT' ||
          isAdultWork({
            content_rating: rel.contentRating,
            age_rating: rel.ageRating,
            is_adult: rel.isAdult
          })}
        {@const effectiveBlur = isAdult && (page.data?.blurNsfw ?? true)}
        {@const displayedChapters = rel.chapters.slice().sort((a, b) => compareChapterIdentity(b, a)).slice(0, 4)}
        {@const thumbCover = resolveCoverUrl(rel.coverId, rel.workSlug, rel.workId, { size: 'thumb' })}
        {@const isEager = i < 3}
        {@const titleDecoded = decodeHtmlEntities(rel.workTitle)}

        <article class="release-row-card">
          <!-- Mini Cover Thumbnail -->
          <a href="/obra/{rel.workSlug}" class="cover-thumb-link" tabindex="-1">
            <div class="thumb-wrap">
              {#if isEager}
                <img
                  use:fallbackCover
                  src={thumbCover}
                  alt={titleDecoded}
                  class="thumb-img"
                  class:blurred-cover={effectiveBlur}
                  width="68"
                  height="94"
                  loading="eager"
                  fetchpriority="auto"
                  decoding="async"
                />
              {:else}
                <img
                  use:fallbackCover
                  use:deferImage={{ src: thumbCover }}
                  src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='1' height='1'/%3E"
                  alt={titleDecoded}
                  class="thumb-img"
                  class:blurred-cover={effectiveBlur}
                  width="68"
                  height="94"
                  loading="lazy"
                  fetchpriority="auto"
                  decoding="async"
                />
              {/if}
              {#if isAdult}
                <span class="adult-badge-mini">+18</span>
              {/if}
            </div>
          </a>

          <!-- Details & Interactive Chapter Pills -->
          <div class="release-main">
            <!-- Top Row: Title, Kind Tag & Timestamp -->
            <div class="release-top-row">
              <div class="work-title-group">
                <a href="/obra/{rel.workSlug}" class="work-link" title={titleDecoded}>
                  {titleDecoded}
                </a>
                <span class="kind-tag">{kindLabels[rel.kind] || rel.kind || 'Mangá'}</span>
              </div>

              <!-- Relative Update Time -->
              <div class="timestamp-box" title={new Date(rel.latestPublishedAt).toLocaleString('pt-BR')}>
                <Clock size={11} class="time-clock" />
                <time datetime={rel.latestPublishedAt}>
                  {relativeTime(rel.latestPublishedAt)}
                </time>
              </div>
            </div>

            <!-- Clickable Chapter Pills List (Newest to Oldest) -->
            <div class="chapter-pills-row">
              {#each displayedChapters as ch, idx (ch.id)}
                {@const chNum = chapterDisplayNumber(ch)}
                {@const chTitle = ch.title ? decodeHtmlEntities(ch.title) : ''}
                {@const chHref = chapterReaderHref(ch, '', rel.workSlug)}
                {#if chHref}
                  <a
                    href={chHref}
                    class="chapter-pill"
                    class:latest-pill={idx === 0}
                    title={`Ler Capítulo ${chNum}${chTitle ? ` — ${chTitle}` : ''}`}
                  >
                    {#if idx === 0}
                      <span class="pill-dot"></span>
                    {/if}
                    <span class="ch-text">Cap. {chNum}</span>
                  </a>
                {/if}
              {/each}
            </div>
          </div>
        </article>
      {/each}
    </div>
  {:else if loadError}
    <div class="degraded-releases-alert" role="alert">
      <AlertTriangle size={36} class="alert-icon" />
      <h3>Não foi possível carregar os lançamentos agora</h3>
      <p>O catálogo continua preservado. Ocorreu uma lentidão temporária. Tente recarregar.</p>
      <button type="button" class="btn-retry" onclick={() => window.location.reload()}>
        <RefreshCw size={16} />
        <span>Recarregar lançamentos</span>
      </button>
    </div>
  {:else}
    <div class="empty-releases">
      <BookOpen size={36} />
      <h3>{mode === 'ADULT' ? 'Nenhum capítulo +18 lançado recentemente' : 'Nenhum capítulo lançado recentemente'}</h3>
      <p>Novos lançamentos aparecerão aqui assim que forem publicados.</p>
    </div>
  {/if}
</section>

<style>
  .releases-section {
    position: relative;
    margin-bottom: 3.5rem;
    width: 100%;
    contain: layout style;
  }

  .releases-header {
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    gap: 1rem;
    margin-bottom: 1.35rem;
    padding-bottom: 0.85rem;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  }

  .title-cluster {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }

  .releases-title {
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
    background: linear-gradient(180deg, #a78bfa 0%, #7c3aed 100%);
    box-shadow: 0 0 10px rgba(167, 139, 250, 0.4);
  }

  .releases-subtitle {
    font-size: 0.86rem;
    font-weight: 500;
    color: #94a3b8;
  }

  .header-right-tools {
    display: flex;
    align-items: center;
    gap: 1.25rem;
  }

  .view-all-link {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    font-size: 0.88rem;
    font-weight: 600;
    color: #94a3b8;
    text-decoration: none;
    transition: color 0.2s ease;
  }

  .view-all-link:hover {
    color: #a78bfa;
  }

  .stale-notice {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.55rem 1rem;
    border-radius: 8px;
    background: rgba(124, 58, 237, 0.1);
    border: 1px solid rgba(139, 92, 246, 0.25);
    color: #c4b5fd;
    font-size: 0.82rem;
    margin-bottom: 1.25rem;
  }

  /* Grid Feed: 3 columns on desktop, 2 on tablet, 1 on mobile */
  .releases-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 1.15rem;
    width: 100%;
  }

  /* Release Card Anatomy with Fixed Proportional Structure */
  .release-row-card {
    position: relative;
    display: flex;
    align-items: center;
    gap: 1rem;
    padding: 0.85rem 1.05rem;
    background: var(--card-surface, #0d101a);
    border: 1px solid var(--card-border, rgba(255, 255, 255, 0.08));
    border-radius: var(--card-radius, 14px);
    transition: background-color 0.25s cubic-bezier(0.16, 1, 0.3, 1), border-color 0.25s cubic-bezier(0.16, 1, 0.3, 1), box-shadow 0.25s cubic-bezier(0.16, 1, 0.3, 1), transform 0.25s cubic-bezier(0.16, 1, 0.3, 1);
    min-height: 112px;
    width: 100%;
    min-width: 0;
    box-sizing: border-box;
  }

  .release-row-card:hover {
    background: rgba(18, 22, 36, 0.95);
    border-color: var(--card-border-hover, rgba(181, 154, 245, 0.38));
    box-shadow:
      0 10px 28px -6px rgba(0, 0, 0, 0.75),
      0 0 16px -2px rgba(124, 58, 237, 0.18);
    transform: translateY(-3px);
  }

  /* Cover Thumbnail */
  .cover-thumb-link {
    flex-shrink: 0;
    text-decoration: none;
  }

  .thumb-wrap {
    position: relative;
    width: 68px;
    height: auto;
    aspect-ratio: 5 / 7;
    border-radius: var(--card-cover-radius, 12px);
    overflow: hidden;
    background: #0f111c;
    border: 1px solid var(--card-border, rgba(255, 255, 255, 0.08));
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.5);
  }

  .thumb-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
    transition: transform 0.25s ease;
  }

  .release-row-card:hover .thumb-img {
    transform: scale(1.05);
  }

  .adult-badge-mini {
    position: absolute;
    top: 4px;
    left: 4px;
    background: #dc2626;
    color: #ffffff;
    font-size: 9px;
    font-weight: 800;
    padding: 2px 5px;
    border-radius: 4px;
    letter-spacing: 0.04em;
    box-shadow: 0 2px 8px rgba(220, 38, 38, 0.55);
    z-index: 2;
  }

  /* Release Main */
  .release-main {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
  }

  .release-top-row {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 0.6rem;
  }

  .work-title-group {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    min-width: 0;
    flex: 1;
  }

  /* Title: Fix Truncation Bug! Uses full available space with ellipsis */
  .work-link {
    flex: 1;
    min-width: 0;
    font-size: 0.94rem;
    font-weight: 750;
    color: #f1f5f9;
    text-decoration: none;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    transition: color 0.15s ease;
  }

  .work-link:hover {
    color: #b59af5;
  }

  .kind-tag {
    font-size: 10px;
    font-weight: 750;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: #dfc28d;
    background: rgba(223, 194, 141, 0.1);
    border: 1px solid rgba(223, 194, 141, 0.3);
    padding: 2px 6px;
    border-radius: 5px;
    flex-shrink: 0;
    white-space: nowrap;
  }

  .timestamp-box {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    font-size: 0.74rem;
    color: #8c93a8;
    white-space: nowrap;
    flex-shrink: 0;
  }

  /* Chapter Pills List */
  .chapter-pills-row {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    flex-wrap: wrap;
  }

  .chapter-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.34rem 0.72rem;
    min-height: 32px;
    border-radius: 7px;
    font-size: 0.8rem;
    font-weight: 700;
    text-decoration: none;
    color: #cbd5e1;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.09);
    transition: background-color 0.2s ease, border-color 0.2s ease, color 0.2s ease, transform 0.2s ease;
  }

  .chapter-pill:hover {
    background: rgba(124, 58, 237, 0.22);
    border-color: rgba(167, 139, 250, 0.45);
    color: #ffffff;
    transform: translateY(-1px);
  }

  .latest-pill {
    background: rgba(124, 58, 237, 0.14);
    border-color: rgba(139, 92, 246, 0.35);
    color: #e2e8f0;
    font-weight: 750;
  }

  .pill-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: #10b981;
    box-shadow: 0 0 6px #10b981;
    flex-shrink: 0;
  }

  .ch-text {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  @media (max-width: 1100px) {
    .releases-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }

  @media (max-width: 680px) {
    .releases-section {
      margin-bottom: 2.75rem;
    }

    .releases-header {
      align-items: flex-start;
      margin-bottom: 1rem;
      padding-bottom: 0.75rem;
    }

    .releases-title {
      font-size: 1.35rem;
    }

    .releases-subtitle {
      font-size: 0.8rem;
    }

    .view-all-link {
      font-size: 0.8rem;
    }

    .releases-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
      width: 100%;
      gap: 0.75rem;
    }

    .release-row-card {
      width: 100%;
      min-width: 0;
      max-width: 100%;
      box-sizing: border-box;
      flex-direction: column;
      align-items: stretch;
      padding: 0;
      gap: 0;
      min-height: auto;
      border-radius: var(--card-radius, 14px);
      overflow: hidden;
    }

    .cover-thumb-link {
      display: block;
      width: 100%;
    }

    .thumb-wrap {
      width: 100%;
      height: auto;
      min-width: 0;
      aspect-ratio: 5 / 7;
      border-radius: 0;
      border: none;
      border-bottom: 1px solid var(--card-border, rgba(255, 255, 255, 0.08));
      box-shadow: none;
    }

    .adult-badge-mini {
      top: auto;
      bottom: 6px;
      left: 6px;
      padding: 2px 6px;
      font-size: 9.5px;
      border-radius: 5px;
    }

    .release-main {
      padding: 9px 10px 10px;
      gap: 0.4rem;
      width: 100%;
      box-sizing: border-box;
    }

    .release-top-row {
      flex-direction: column;
      align-items: flex-start;
      gap: 0.25rem;
    }

    .work-title-group {
      width: 100%;
      flex-direction: column;
      align-items: flex-start;
      gap: 0.3rem;
    }

    .work-link {
      flex: none;
      width: 100%;
      min-width: 0;
      font-size: 13.5px;
      font-weight: 750;
      line-height: 1.3;
      min-height: 2.6em;
      white-space: normal;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
      word-break: break-word;
      overflow-wrap: anywhere;
    }

    .kind-tag {
      font-size: 9.5px;
      padding: 2px 6px;
    }

    .timestamp-box {
      font-size: 0.7rem;
      color: #94a3b8;
    }

    .chapter-pills-row {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.35rem;
      margin-top: 0.25rem;
    }

    .chapter-pill {
      width: 100%;
      min-width: 0;
      justify-content: center;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      box-sizing: border-box;
      min-height: 30px;
      padding: 0.28rem 0.45rem;
      font-size: 0.74rem;
      font-weight: 750;
      border-radius: 7px;
    }
  }

  @media (max-width: 380px) {
    .work-link {
      font-size: 13px;
    }

    .chapter-pill {
      min-height: 28px;
      padding: 0.24rem 0.46rem;
      font-size: 0.72rem;
    }
  }

  /* Degraded / Empty States */
  .degraded-releases-alert,
  .empty-releases {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 3rem 2rem;
    background: #0d101d;
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 16px;
    text-align: center;
    gap: 0.75rem;
  }

  .alert-icon {
    color: #f59e0b;
  }

  .degraded-releases-alert h3,
  .empty-releases h3 {
    margin: 0;
    color: #f1f5f9;
    font-size: 1.15rem;
    font-weight: 750;
  }

  .degraded-releases-alert p,
  .empty-releases p {
    margin: 0;
    color: #8c93a8;
    font-size: 0.88rem;
    max-width: 480px;
  }

  .btn-retry {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.6rem 1.25rem;
    border-radius: 8px;
    background: rgba(124, 58, 237, 0.2);
    border: 1px solid rgba(139, 92, 246, 0.4);
    color: #c4b5fd;
    font-size: 0.84rem;
    font-weight: 700;
    cursor: pointer;
    margin-top: 0.5rem;
  }

  :global(.spin) {
    animation: spinAnimation 1s linear infinite;
  }

  @keyframes spinAnimation {
    from { transform: rotate(0deg); }
    to { transform: rotate(360deg); }
  }

  .blurred-cover {
    filter: blur(14px) brightness(0.65);
    transform: scale(1.15);
  }
</style>