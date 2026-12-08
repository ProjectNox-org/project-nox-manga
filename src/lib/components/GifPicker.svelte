<script lang="ts">
  import { onMount } from 'svelte';
  import { SvelteURLSearchParams } from 'svelte/reactivity';
  import { Search, X, Loader2, Upload, Sparkles, AlertCircle, Link2 } from '@lucide/svelte';
  import { gifPerf } from '$lib/actions/gif-perf';
  import { resolveMediaResizeUrl } from '$lib/covers';

  export interface SelectedGif {
    id: string;
    title: string;
    previewUrl: string;
    gifUrl: string;
    width: number;
    height: number;
    isGif: true;
  }

  let {
    onselect,
    onclose,
    onuploadclick
  }: {
    onselect: (gif: SelectedGif) => void;
    onclose?: () => void;
    onuploadclick?: () => void;
  } = $props();

  const CATEGORIES = [
    { id: 'popular', label: 'Populares' },
    { id: 'anime', label: 'Anime' },
    { id: 'risos', label: 'Risos' },
    { id: 'chocado', label: 'Chocado' },
    { id: 'feliz', label: 'Feliz' },
    { id: 'triste', label: 'Triste' },
    { id: 'bravo', label: 'Bravo' },
    { id: 'aplausos', label: 'Aplausos' }
  ] as const;

  let query = $state('');
  let activeCategory = $state<string>('popular');
  let loading = $state(false);
  let available = $state(true);
  let unavailableReason = $state<string | null>(null);
  let directUrl = $state('');
  let directUrlError = $state('');
  let items = $state<
    Array<{
      id: string;
      title: string;
      previewUrl: string;
      gifUrl: string;
      width: number;
      height: number;
    }>
  >([]);

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let abortCtrl: AbortController | null = null;

  async function loadGifs(qText: string, category: string) {
    if (abortCtrl) abortCtrl.abort();
    abortCtrl = new AbortController();
    loading = true;

    try {
      const params = new SvelteURLSearchParams();
      if (qText.trim()) {
        params.set('q', qText.trim());
      } else if (category && category !== 'popular') {
        params.set('category', category);
      }
      params.set('limit', '18');

      const res = await fetch(`/api/gifs/search?${params.toString()}`, {
        signal: abortCtrl.signal
      });

      if (!res.ok) {
        available = false;
        unavailableReason = 'provider_unavailable';
        items = [];
        return;
      }

      const data: any = await res.json();
      available = data?.available !== false;
      unavailableReason = data?.reason || null;
      items = Array.isArray(data?.items) ? data.items : [];
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        available = false;
        unavailableReason = 'provider_unavailable';
        items = [];
      }
    } finally {
      loading = false;
    }
  }

  onMount(() => {
    void loadGifs('', 'popular');
    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      if (abortCtrl) abortCtrl.abort();
    };
  });

  function handleQueryInput() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      void loadGifs(query, activeCategory);
    }, 280);
  }

  function selectCategory(catId: string) {
    activeCategory = catId;
    query = '';
    void loadGifs('', catId);
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.stopPropagation();
      onclose?.();
    }
  }

  function handleAttachDirectUrl() {
    directUrlError = '';
    const trimmed = directUrl.trim();
    if (!trimmed) {
      directUrlError = 'Cole um link HTTPS de GIF.';
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      directUrlError = 'URL inválida.';
      return;
    }
    if (parsed.protocol !== 'https:') {
      directUrlError = 'Use apenas links seguros HTTPS.';
      return;
    }
    const safeUrl = parsed.toString();
    directUrl = '';
    onselect({
      id: `url-${Date.now()}`,
      title: 'GIF via URL',
      previewUrl: safeUrl,
      gifUrl: safeUrl,
      width: 320,
      height: 240,
      isGif: true
    });
  }
</script>

<div
  class="nox-gif-picker"
  role="dialog"
  tabindex="-1"
  aria-label="Selecionar GIF"
  onkeydown={handleKeydown}
>
  <div class="gif-picker-header">
    <div class="gif-search-box">
      <Search size={13} class="search-icon" />
      <input
        bind:value={query}
        oninput={handleQueryInput}
        type="search"
        placeholder="Buscar GIFs (ex: anime, risos, surpreso)…"
        class="gif-search-input"
        aria-label="Buscar GIFs"
      />
      {#if query}
        <button
          type="button"
          class="gif-clear-btn"
          onclick={() => {
            query = '';
            void loadGifs('', activeCategory);
          }}
          aria-label="Limpar busca de GIF"
        >
          <X size={12} />
        </button>
      {/if}
    </div>

    {#if onclose}
      <button type="button" class="gif-close-btn" onclick={onclose} aria-label="Fechar seletor de GIFs">
        <X size={14} />
      </button>
    {/if}
  </div>

  {#if available}
    <div class="gif-categories" role="tablist" aria-label="Categorias de GIF">
      {#each CATEGORIES as cat (cat.id)}
        <button
          type="button"
          class="gif-cat-pill"
          class:active={!query && activeCategory === cat.id}
          onclick={() => selectCategory(cat.id)}
          role="tab"
          aria-selected={!query && activeCategory === cat.id}
        >
          {cat.label}
        </button>
      {/each}
    </div>
  {/if}

  <div class="gif-grid-container">
    {#if loading}
      <div class="gif-status-box">
        <Loader2 size={18} class="spin-anim" />
        <span>Carregando GIFs…</span>
      </div>
    {:else if !available}
      <div class="gif-fallback-box">
        <AlertCircle size={20} class="fallback-icon" />
        <p class="fallback-title">
          {unavailableReason === 'provider_not_configured'
            ? 'Catálogo de busca de GIFs não configurado neste ambiente'
            : 'Catálogo de GIFs temporariamente indisponível'}
        </p>
        <p class="fallback-desc">
          Você ainda pode enviar GIFs ou imagens do seu aparelho ou colar um link direto de GIF no comentário.
        </p>
        {#if onuploadclick}
          <button
            type="button"
            class="btn-fallback-upload"
            onclick={() => {
              onclose?.();
              onuploadclick?.();
            }}
          >
            <Upload size={13} />
            <span>Enviar GIF/Imagem local</span>
          </button>
        {/if}
      </div>
    {:else if items.length === 0}
      <div class="gif-status-box">
        <Sparkles size={16} />
        <span>Nenhum GIF encontrado. Tente outro termo!</span>
      </div>
    {:else}
      <div class="gif-results-grid">
        {#each items as item (item.id)}
          <button
            type="button"
            class="gif-tile"
            onclick={() =>
              onselect({
                ...item,
                isGif: true
              })}
            title={item.title || 'Anexar GIF'}
            aria-label={`Anexar GIF: ${item.title || 'GIF'}`}
          >
            <img
              src={item.previewUrl.startsWith('/media/') ? resolveMediaResizeUrl(item.previewUrl, 384) : item.previewUrl}
              alt={item.title || 'GIF'}
              loading="lazy"
              decoding="async"
              referrerpolicy="no-referrer"
              use:gifPerf={{ isAnimated: true, pauseOffscreen: true, pauseHidden: true }}
            />
            <span class="gif-tile-badge">GIF</span>
          </button>
        {/each}
      </div>
    {/if}
  </div>

  <div class="gif-picker-footer">
    <div class="gif-url-row">
      <Link2 size={13} class="url-icon" />
      <input
        type="url"
        bind:value={directUrl}
        placeholder="Ou cole URL HTTPS de GIF…"
        class="gif-url-input"
        aria-label="Colar URL HTTPS de GIF"
        onkeydown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            handleAttachDirectUrl();
          }
        }}
      />
      <button type="button" class="gif-url-btn" onclick={handleAttachDirectUrl}>
        Usar
      </button>
      {#if onuploadclick}
        <button
          type="button"
          class="gif-upload-mini-btn"
          title="Enviar GIF ou imagem do aparelho"
          aria-label="Enviar GIF ou imagem do aparelho"
          onclick={() => {
            onclose?.();
            onuploadclick?.();
          }}
        >
          <Upload size={13} />
        </button>
      {/if}
    </div>
    {#if directUrlError}
      <p class="gif-url-error" role="alert">{directUrlError}</p>
    {/if}
  </div>
</div>

<style>
  .nox-gif-picker {
    position: relative;
    width: min(370px, calc(100vw - 24px));
    max-width: 100%;
    max-height: min(440px, 75dvh);
    display: flex;
    flex-direction: column;
    background: rgba(16, 17, 26, 0.98);
    border: 1px solid rgba(168, 85, 247, 0.3);
    border-radius: 12px;
    box-shadow: 0 14px 36px rgba(0, 0, 0, 0.65), 0 0 20px rgba(168, 85, 247, 0.14);
    color: #f8fafc;
    overflow: hidden;
    z-index: 60;
    backdrop-filter: blur(12px);
    box-sizing: border-box;
  }

  .gif-picker-header {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 8px 10px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    background: rgba(10, 11, 18, 0.9);
  }

  .gif-search-box {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: 1;
    min-width: 0;
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 8px;
    padding: 4px 8px;
  }

  .gif-search-box :global(.search-icon) {
    color: #94a3b8;
    flex-shrink: 0;
  }

  .gif-search-input {
    width: 100%;
    min-width: 0;
    background: transparent;
    border: none;
    color: #f8fafc;
    font-size: 12px;
    outline: none;
  }

  .gif-search-input::placeholder {
    color: #64748b;
  }

  .gif-clear-btn,
  .gif-close-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 32px;
    min-height: 32px;
    border-radius: 7px;
    border: 1px solid rgba(255, 255, 255, 0.1);
    background: rgba(255, 255, 255, 0.05);
    color: #cbd5e1;
    cursor: pointer;
    flex-shrink: 0;
    touch-action: manipulation;
  }

  .gif-clear-btn {
    min-width: 22px;
    min-height: 22px;
    border: none;
    background: transparent;
  }

  .gif-categories {
    display: flex;
    align-items: center;
    gap: 5px;
    padding: 6px 10px;
    overflow-x: auto;
    border-bottom: 1px solid rgba(255, 255, 255, 0.06);
    scrollbar-width: none;
  }

  .gif-categories::-webkit-scrollbar {
    display: none;
  }

  .gif-cat-pill {
    flex-shrink: 0;
    padding: 4px 9px;
    min-height: 28px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.1);
    background: rgba(255, 255, 255, 0.04);
    color: #cbd5e1;
    font-size: 11px;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
    touch-action: manipulation;
  }

  .gif-cat-pill.active,
  .gif-cat-pill:hover {
    background: rgba(168, 85, 247, 0.22);
    border-color: rgba(168, 85, 247, 0.45);
    color: #f3e8ff;
  }

  .gif-grid-container {
    flex: 1 1 auto;
    min-height: 140px;
    max-height: min(240px, 40dvh);
    overflow-y: auto;
    padding: 8px;
    scrollbar-width: thin;
    scrollbar-color: rgba(168, 85, 247, 0.35) transparent;
  }

  .gif-picker-footer {
    padding: 7px 10px;
    border-top: 1px solid rgba(255, 255, 255, 0.08);
    background: rgba(10, 11, 18, 0.92);
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .gif-url-row {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
  }

  .gif-url-row :global(.url-icon) {
    color: #94a3b8;
    flex-shrink: 0;
  }

  .gif-url-input {
    flex: 1 1 auto;
    min-width: 0;
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 7px;
    padding: 5px 8px;
    color: #f8fafc;
    font-size: 11.5px;
    outline: none;
  }

  .gif-url-input:focus {
    border-color: rgba(168, 85, 247, 0.55);
  }

  .gif-url-input::placeholder {
    color: #64748b;
  }

  .gif-url-btn,
  .gif-upload-mini-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: 30px;
    padding: 0 9px;
    border-radius: 7px;
    border: 1px solid rgba(168, 85, 247, 0.4);
    background: rgba(168, 85, 247, 0.18);
    color: #f3e8ff;
    font-size: 11px;
    font-weight: 700;
    cursor: pointer;
    flex-shrink: 0;
    touch-action: manipulation;
  }

  .gif-upload-mini-btn {
    padding: 0 8px;
    border-color: rgba(255, 255, 255, 0.12);
    background: rgba(255, 255, 255, 0.05);
    color: #cbd5e1;
  }

  .gif-url-btn:hover {
    background: rgba(168, 85, 247, 0.32);
  }

  .gif-upload-mini-btn:hover {
    background: rgba(255, 255, 255, 0.12);
    color: #ffffff;
  }

  .gif-url-error {
    margin: 0;
    font-size: 11px;
    color: #fca5a5;
  }

  .gif-results-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 6px;
  }

  .gif-tile {
    position: relative;
    aspect-ratio: 4 / 3;
    border-radius: 8px;
    overflow: hidden;
    border: 1px solid rgba(255, 255, 255, 0.1);
    background: rgba(255, 255, 255, 0.04);
    padding: 0;
    cursor: pointer;
    transition: transform 0.12s ease, border-color 0.15s ease;
    touch-action: manipulation;
  }

  .gif-tile:hover,
  .gif-tile:focus-visible {
    transform: translateY(-1px);
    border-color: rgba(168, 85, 247, 0.65);
  }

  .gif-tile img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }

  .gif-tile-badge {
    position: absolute;
    right: 4px;
    bottom: 4px;
    padding: 1px 4px;
    border-radius: 4px;
    background: rgba(0, 0, 0, 0.72);
    color: #f8fafc;
    font-size: 9px;
    font-weight: 800;
    letter-spacing: 0.04em;
  }

  .gif-status-box,
  .gif-fallback-box {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
    gap: 8px;
    padding: 20px 12px;
    font-size: 12px;
    color: #94a3b8;
  }

  .gif-fallback-box :global(.fallback-icon) {
    color: #c084fc;
  }

  .fallback-title {
    margin: 0;
    font-size: 12.5px;
    font-weight: 700;
    color: #e2e8f0;
  }

  .fallback-desc {
    margin: 0;
    font-size: 11.5px;
    line-height: 1.45;
    color: #94a3b8;
    max-width: 280px;
  }

  .btn-fallback-upload {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-height: 36px;
    padding: 6px 12px;
    border-radius: 8px;
    border: 1px solid rgba(168, 85, 247, 0.45);
    background: rgba(168, 85, 247, 0.18);
    color: #f3e8ff;
    font-size: 12px;
    font-weight: 700;
    cursor: pointer;
    touch-action: manipulation;
  }

  .btn-fallback-upload:hover {
    background: rgba(168, 85, 247, 0.3);
  }

  :global(.spin-anim) {
    animation: gifSpin 0.8s linear infinite;
  }

  @keyframes gifSpin {
    to {
      transform: rotate(360deg);
    }
  }

  @media (max-width: 480px) {
    .nox-gif-picker {
      width: 100%;
    }
    .gif-results-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }
</style>
