<script lang="ts">
  import { onDestroy, onMount, untrack } from 'svelte';
  import { SvelteURLSearchParams } from 'svelte/reactivity';
  import { replaceState } from '$app/navigation';
  import { page as pageState } from '$app/state';
  import WorkCard from '$lib/components/WorkCard.svelte';
  import Empty from '$lib/components/Empty.svelte';
  import { isAdultTag } from '$lib/adult-classification';
  import { kindLabels, statusLabels } from '$lib/types';
  import { restoreScrollPosition } from '$lib/home-snapshot';
  import type { Snapshot } from './$types';
  import { Loader2, Search, ShieldAlert, Sparkles, X } from '@lucide/svelte';

  let { data } = $props();

  let works = $state<any[]>(untrack(() => data.works || []));
  let count = $state<number>(untrack(() => data.count || 0));
  let hasMore = $state<boolean>(untrack(() => data.hasMore === true));
  let suggestions = $state<Array<{ id: string; slug: string; title: string }>>(untrack(() => data.suggestions || []));
  let loadError = $state<boolean>(untrack(() => data.loadError === true));
  let loadedTags = $state<any[]>(untrack(() => data.tags || []));
  let tagsLoading = $state(false);
  let loadedAdultTags = $state(false);

  let q = $state<string>(untrack(() => data.q || ''));
  let tag = $state<string>(untrack(() => data.tag || ''));
  let kind = $state<string>(untrack(() => data.kind || ''));
  let status = $state<string>(untrack(() => data.status || ''));
  let sort = $state<string>(untrack(() => data.sort || 'recentes'));
  let anoMin = $state<string>(untrack(() => data.anoMin || data.ano || ''));
  let anoMax = $state<string>(untrack(() => data.anoMax || data.ano || ''));
  let capsFaixa = $state<string>(untrack(() => data.capsFaixa || ''));
  let adultOptIn = $state<boolean>(untrack(() => Boolean(data.adultOptIn)));
  let currentPage = $state<number>(untrack(() => data.page || 1));

  let isSearching = $state(false);
  let isComposing = $state(false);
  let pendingAdultEnable = $state(false);
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let activeController: AbortController | null = null;
  let requestSeq = 0;
  let hasRestoredSnapshot = false;

  interface CatalogSnapshot {
    works: any[];
    count: number;
    hasMore: boolean;
    suggestions: Array<{ id: string; slug: string; title: string }>;
    loadError: boolean;
    q: string;
    tag: string;
    kind: string;
    status: string;
    sort: string;
    anoMin: string;
    anoMax: string;
    capsFaixa: string;
    adultOptIn: boolean;
    currentPage: number;
    scrollY: number;
  }

  function buildDataSnapshotKey(): string {
    return [
      data.q || '',
      data.tag || '',
      data.kind || '',
      data.status || '',
      data.sort || 'recentes',
      data.anoMin || data.ano || '',
      data.anoMax || data.ano || '',
      data.capsFaixa || '',
      data.adultOptIn ? '1' : '0',
      data.page || 1,
      (data.works || []).map((w: any) => w.id).join(',')
    ].join('|');
  }

  let lastDataSnapshotKey = untrack(() => buildDataSnapshotKey());

  export const snapshot: Snapshot<CatalogSnapshot> = {
    capture: () => ({
      works: [...works],
      count,
      hasMore,
      suggestions: [...suggestions],
      loadError,
      q,
      tag,
      kind,
      status,
      sort,
      anoMin,
      anoMax,
      capsFaixa,
      adultOptIn,
      currentPage,
      scrollY: typeof window !== 'undefined' ? window.scrollY : 0
    }),
    restore: (value) => {
      if (!value) return;
      hasRestoredSnapshot = true;
      lastDataSnapshotKey = buildDataSnapshotKey();
      works = Array.isArray(value.works) ? value.works : [];
      count = value.count || 0;
      hasMore = Boolean(value.hasMore);
      suggestions = Array.isArray(value.suggestions) ? value.suggestions : [];
      loadError = Boolean(value.loadError);
      q = value.q || '';
      tag = value.tag || '';
      kind = value.kind || '';
      status = value.status || '';
      sort = value.sort || 'recentes';
      anoMin = value.anoMin || '';
      anoMax = value.anoMax || '';
      capsFaixa = value.capsFaixa || '';
      adultOptIn = Boolean(value.adultOptIn);
      currentPage = value.currentPage || 1;
      if (value.scrollY > 0) {
        void restoreScrollPosition(value.scrollY);
      }
    }
  };

  // Keep reactive state aligned when SvelteKit navigates (e.g. pagination), without wiping restored snapshot.
  $effect(() => {
    const nextKey = buildDataSnapshotKey();
    if (hasRestoredSnapshot) {
      hasRestoredSnapshot = false;
      lastDataSnapshotKey = nextKey;
      return;
    }
    if (nextKey === lastDataSnapshotKey) return;
    lastDataSnapshotKey = nextKey;
    works = data.works || [];
    count = data.count || 0;
    hasMore = data.hasMore === true;
    suggestions = data.suggestions || [];
    loadError = data.loadError === true;
    q = data.q || '';
    tag = data.tag || '';
    kind = data.kind || '';
    status = data.status || '';
    sort = data.sort || 'recentes';
    anoMin = data.anoMin || data.ano || '';
    anoMax = data.anoMax || data.ano || '';
    capsFaixa = data.capsFaixa || '';
    adultOptIn = Boolean(data.adultOptIn);
    currentPage = data.page || 1;
  });

  // If the visitor clicked "+18" and just completed the AgeGateModal, enable adult opt-in automatically.
  $effect(() => {
    const currentAgeStatus = pageState.data?.ageStatus;
    if (pendingAdultEnable && currentAgeStatus === 'ADULT') {
      pendingAdultEnable = false;
      adultOptIn = true;
      currentPage = 1;
      void fetchTagsForMode(true);
      void executeLiveSearch(true);
    }
  });

  const filterTags = $derived.by(() => {
    const baseTags = adultOptIn ? loadedTags : loadedTags.filter((t) => !isAdultTag(t));
    const selected = tag && !baseTags.some((item) => item?.slug === tag)
      ? { id: `selected:${tag}`, slug: tag, name: tag, kind: 'TAG' }
      : null;
    return selected ? [selected, ...baseTags] : baseTags;
  });

  const hasActiveFilters = $derived(
    Boolean(q.trim() || tag || kind || status || sort !== 'recentes' || anoMin || anoMax || capsFaixa || adultOptIn)
  );

  async function fetchTagsForMode(includeAdult: boolean) {
    if (tagsLoading) return;
    tagsLoading = true;
    try {
      const endpoint = includeAdult ? '/api/catalog/tags?adult=1' : '/api/catalog/tags';
      const response = await fetch(endpoint, {
        cache: includeAdult ? 'no-store' : 'force-cache',
        credentials: 'same-origin'
      });
      if (!response.ok) return;
      const payload = await response.json();
      if (Array.isArray(payload?.tags)) {
        loadedTags = payload.tags;
        loadedAdultTags = includeAdult;
      }
    } catch {
      // A failed enhancement must not block search or change an active URL.
    } finally {
      tagsLoading = false;
    }
  }

  onMount(() => {
    if (loadedTags.length <= 1 || (adultOptIn && !loadedAdultTags)) {
      void fetchTagsForMode(adultOptIn);
    }
    if (data.needsAgeGate && typeof window !== 'undefined') {
      pendingAdultEnable = true;
      window.dispatchEvent(new CustomEvent('nox:open-age-gate'));
    }
  });

  onDestroy(() => {
    if (debounceTimer) clearTimeout(debounceTimer);
    activeController?.abort();
  });

  function buildCatalogSearchParams(pageNum: number): SvelteURLSearchParams {
    const params = new SvelteURLSearchParams();
    const trimmedQ = q.trim();
    if (trimmedQ) params.set('q', trimmedQ);
    if (tag) params.set('tag', tag);
    if (kind) params.set('tipo', kind);
    if (status) params.set('status', status);
    if (sort && sort !== 'recentes') params.set('ordem', sort);
    if (anoMin.trim()) params.set('ano_min', anoMin.trim());
    if (anoMax.trim()) params.set('ano_max', anoMax.trim());
    if (capsFaixa) params.set('caps_faixa', capsFaixa);
    if (adultOptIn) params.set('adult', '1');
    if (pageNum > 1) params.set('pagina', String(pageNum));
    return params;
  }

  const pageUrl = (n: number) => {
    const qs = buildCatalogSearchParams(n).toString();
    return qs ? `?${qs}` : '/catalogo';
  };

  function syncUrlToFilters(pageNum: number) {
    if (typeof window === 'undefined') return;
    const qs = buildCatalogSearchParams(pageNum).toString();
    const nextUrl = qs ? `/catalogo?${qs}` : '/catalogo';
    const currentUrl = `${window.location.pathname}${window.location.search}`;
    if (currentUrl === nextUrl) return;
    try {
      replaceState(nextUrl, {});
    } catch {
      window.history.replaceState(window.history.state, '', nextUrl);
    }
  }

  async function executeLiveSearch(resetPage = true) {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (resetPage) currentPage = 1;

    const seq = ++requestSeq;
    activeController?.abort();
    const controller = new AbortController();
    activeController = controller;
    isSearching = true;

    const apiParams = new SvelteURLSearchParams();
    const trimmedQ = q.trim();
    if (trimmedQ) apiParams.set('q', trimmedQ);
    if (tag) apiParams.set('tag', tag);
    if (kind) apiParams.set('tipo', kind);
    if (status) apiParams.set('status', status);
    if (sort && sort !== 'recentes') apiParams.set('ordem', sort);
    if (anoMin.trim()) apiParams.set('ano_min', anoMin.trim());
    if (anoMax.trim()) apiParams.set('ano_max', anoMax.trim());
    if (capsFaixa) apiParams.set('caps_faixa', capsFaixa);
    if (adultOptIn) apiParams.set('adult', '1');
    apiParams.set('limit', '20');
    apiParams.set('offset', String((currentPage - 1) * 20));
    apiParams.set('include_total', 'false');

    syncUrlToFilters(currentPage);

    try {
      const response = await fetch(`/api/works?${apiParams.toString()}`, {
        signal: controller.signal,
        credentials: 'same-origin'
      });

      if (seq !== requestSeq) return;

      if (response.status === 403) {
        const errPayload = await response.json().catch(() => ({}));
        if (errPayload?.ageGateRequired) {
          adultOptIn = false;
          pendingAdultEnable = true;
          syncUrlToFilters(currentPage);
          window.dispatchEvent(new CustomEvent('nox:open-age-gate'));
          return;
        }
      }

      if (!response.ok) {
        loadError = true;
        return;
      }

      const payload = await response.json();
      if (seq !== requestSeq) return;

      works = Array.isArray(payload.works) ? payload.works : [];
      hasMore = payload.hasMore === true;
      count = typeof payload.total === 'number' ? payload.total : works.length;
      suggestions = Array.isArray(payload.suggestions) ? payload.suggestions : [];
      loadError = false;
    } catch (err: any) {
      if (err?.name === 'AbortError') return;
      if (seq === requestSeq) {
        loadError = true;
      }
    } finally {
      if (seq === requestSeq) {
        isSearching = false;
      }
    }
  }

  function scheduleSearch(delayMs = 200) {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      void executeLiveSearch(true);
    }, delayMs);
  }

  function handleQueryInput(event: Event) {
    q = (event.currentTarget as HTMLInputElement).value;
    if (isComposing) return;
    scheduleSearch(200);
  }

  function handleQueryKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape' && q) {
      event.preventDefault();
      q = '';
      void executeLiveSearch(true);
    }
  }

  function clearQuery() {
    q = '';
    void executeLiveSearch(true);
  }

  function handleFilterImmediate() {
    void executeLiveSearch(true);
  }

  function handleAdultToggle(event: Event) {
    const checked = (event.currentTarget as HTMLInputElement).checked;
    if (checked) {
      const currentAgeStatus = pageState.data?.ageStatus;
      if (currentAgeStatus !== 'ADULT') {
        (event.currentTarget as HTMLInputElement).checked = false;
        adultOptIn = false;
        pendingAdultEnable = true;
        window.dispatchEvent(new CustomEvent('nox:open-age-gate'));
        return;
      }
      adultOptIn = true;
      void fetchTagsForMode(true);
      void executeLiveSearch(true);
    } else {
      pendingAdultEnable = false;
      adultOptIn = false;
      if (tag && isAdultTag({ slug: tag, name: tag })) {
        tag = '';
      }
      void fetchTagsForMode(false);
      void executeLiveSearch(true);
    }
  }

  function applySuggestion(suggestedTitle: string) {
    q = suggestedTitle;
    void executeLiveSearch(true);
  }

  function resetAllFilters() {
    q = '';
    tag = '';
    kind = '';
    status = '';
    sort = 'recentes';
    anoMin = '';
    anoMax = '';
    capsFaixa = '';
    adultOptIn = false;
    pendingAdultEnable = false;
    void fetchTagsForMode(false);
    void executeLiveSearch(true);
  }

  function handleFormSubmit(event: SubmitEvent) {
    event.preventDefault();
    void executeLiveSearch(true);
  }
</script>

<svelte:head>
  <title>Catálogo | Project Nox</title>
</svelte:head>

<div class="container catalog-page spacer-bottom">
  <div class="page-top">
    <div class="badge-tag">
      <Sparkles size={12} />
      <span>ACERVO OFICIAL</span>
    </div>
    <h1 class="catalog-title">Explorar Leituras</h1>
    <p class="catalog-subtitle">Descubra mangás, manhwas e webtoons organizados por formato, gênero e status.</p>
  </div>

  <form class="filters-glass-form" role="search" onsubmit={handleFormSubmit}>
    <div class="search-input-wrap">
      <Search size={18} class="search-icon" />
      <input
        class="search-text-input"
        name="q"
        type="search"
        value={q}
        oninput={handleQueryInput}
        onkeydown={handleQueryKeydown}
        oncompositionstart={() => { isComposing = true; }}
        oncompositionend={() => { isComposing = false; scheduleSearch(150); }}
        placeholder="Buscar por título ou título alternativo…"
        aria-label="Título ou título alternativo da obra"
        autocomplete="off"
      />
      {#if isSearching}
        <span class="search-spinner" aria-hidden="true">
          <Loader2 size={16} class="spin-icon" />
        </span>
      {:else if q}
        <button
          type="button"
          class="btn-clear-search"
          onclick={clearQuery}
          aria-label="Limpar busca"
        >
          <X size={15} />
        </button>
      {/if}
    </div>

    <div class="filters-selects-group">
      <select
        name="tag"
        bind:value={tag}
        onchange={handleFilterImmediate}
        aria-label="Gênero ou tag"
        class="filter-select"
      >
        <option value="">Todos os gêneros</option>
        {#each filterTags as item (item?.id)}
          <option value={item.slug}>{item.name}</option>
        {/each}
      </select>

      <select
        name="tipo"
        bind:value={kind}
        onchange={handleFilterImmediate}
        aria-label="Tipo de obra"
        class="filter-select"
      >
        <option value="">Todos os formatos</option>
        {#each Object.entries(kindLabels) as [value, label] (value)}
          <option {value}>{label}</option>
        {/each}
      </select>

      <select
        name="status"
        bind:value={status}
        onchange={handleFilterImmediate}
        aria-label="Status da obra"
        class="filter-select"
      >
        <option value="">Todos os status</option>
        {#each ['ONGOING', 'COMPLETED', 'HIATUS', 'CANCELLED'] as value (value)}
          <option {value}>{statusLabels[value]}</option>
        {/each}
      </select>

      <select
        name="caps_faixa"
        bind:value={capsFaixa}
        onchange={handleFilterImmediate}
        aria-label="Quantidade de capítulos"
        class="filter-select"
      >
        <option value="">Qualquer nº de capítulos</option>
        <option value="curta">Curta (1–20 caps)</option>
        <option value="media">Média (21–80 caps)</option>
        <option value="longa">Longa (81+ caps)</option>
      </select>

      <select
        name="ordem"
        bind:value={sort}
        onchange={handleFilterImmediate}
        aria-label="Ordenação"
        class="filter-select"
      >
        <option value="recentes">Atualizados recentemente</option>
        <option value="views">Mais Lidas</option>
        <option value="titulo">Título A–Z</option>
        <option value="pub_desc">Mais recentes (publicação)</option>
        <option value="pub_asc">Mais antigas (publicação)</option>
      </select>

      <div class="year-range-group" aria-label="Ano de publicação">
        <input
          type="number"
          name="ano_min"
          min="1900"
          max="2200"
          inputmode="numeric"
          placeholder="Ano de"
          aria-label="Ano mínimo de publicação"
          class="filter-year-input"
          bind:value={anoMin}
          oninput={() => scheduleSearch(260)}
          onchange={handleFilterImmediate}
        />
        <span class="year-sep" aria-hidden="true">–</span>
        <input
          type="number"
          name="ano_max"
          min="1900"
          max="2200"
          inputmode="numeric"
          placeholder="Ano até"
          aria-label="Ano máximo de publicação"
          class="filter-year-input"
          bind:value={anoMax}
          oninput={() => scheduleSearch(260)}
          onchange={handleFilterImmediate}
        />
      </div>

      <label class="adult-optin-toggle">
        <input
          type="checkbox"
          name="adult"
          value="1"
          checked={adultOptIn}
          onchange={handleAdultToggle}
        />
        <ShieldAlert size={14} />
        <span>Incluir +18</span>
      </label>

      <button type="submit" class="btn-filter-submit" aria-label="Buscar">Buscar</button>

      {#if hasActiveFilters}
        <button type="button" class="btn-reset-filters" onclick={resetAllFilters}>
          Limpar
        </button>
      {/if}
    </div>
  </form>

  {#if !loadError}
    <div class="results-meta-bar" aria-live="polite">
      <span class="count-pill">
        {#if isSearching}
          Buscando…
        {:else if hasMore}
          {count}+ obras encontradas
        {:else}
          {count} {count === 1 ? 'obra encontrada' : 'obras encontradas'}
        {/if}
      </span>
    </div>
  {/if}

  {#if loadError}
    <Empty title="Não foi possível carregar o catálogo." text="Tente novamente em instantes." href="/catalogo" label="Tentar novamente" />
  {:else if works.length}
    <div class="catalog-grid">
      {#each works as work, index (work.id)}
        <WorkCard
          {work}
          {index}
          eager={index < 12}
          priority={index < 4 ? 'high' : 'auto'}
        />
      {/each}
    </div>
  {:else}
    {#if suggestions.length > 0 && q.trim().length >= 3}
      <div class="did-you-mean-box" role="region" aria-label="Sugestões de busca">
        <span class="did-you-mean-label">Você quis dizer:</span>
        <div class="did-you-mean-chips">
          {#each suggestions as sug (sug.id)}
            <button
              type="button"
              class="suggestion-chip"
              onclick={() => applySuggestion(sug.title)}
            >
              {sug.title}
            </button>
          {/each}
        </div>
      </div>
    {/if}
    <Empty
      title={hasActiveFilters
        ? 'Nenhuma história com esses filtros.'
        : 'O catálogo está sendo preparado.'}
      text={hasActiveFilters
        ? 'Experimente outro título, título alternativo, gênero ou faixa de capítulos.'
        : 'Os capítulos aparecem aqui assim que a equipe concluir a revisão e publicação.'}
      href={hasActiveFilters ? '/catalogo' : '/'}
      label={hasActiveFilters ? 'Limpar filtros' : 'Voltar ao início'}
    />
  {/if}

  {#if currentPage > 1 || hasMore}
    <div class="pagination-bar">
      {#if currentPage > 1}
        <a class="button secondary" href={pageUrl(currentPage - 1)}>Anterior</a>
      {/if}
      <span class="page-num">Página {currentPage}</span>
      {#if hasMore}
        <a class="button secondary" href={pageUrl(currentPage + 1)}>Próxima</a>
      {/if}
    </div>
  {/if}
</div>

<style>
  .catalog-page {
    position: relative;
    z-index: 1;
    max-width: 100%;
    overflow-x: clip;
  }

  .badge-tag {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.12em;
    color: #c9aa73;
    margin-bottom: 8px;
  }

  .catalog-title {
    font-size: clamp(28px, 4.5vw, 48px);
    font-weight: 800;
    margin: 0 0 10px;
    color: #ffffff;
  }

  .catalog-subtitle {
    font-size: 15px;
    color: #9d99ab;
    margin: 0 0 28px;
    max-width: 600px;
  }

  .filters-glass-form {
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding: 18px;
    border-radius: 18px;
    background: rgba(13, 16, 26, 0.65);
    border: 1px solid rgba(255, 255, 255, 0.08);
    backdrop-filter: blur(16px);
    margin-bottom: 24px;
    max-width: 100%;
    box-sizing: border-box;
  }

  .search-input-wrap {
    position: relative;
    display: flex;
    align-items: center;
    width: 100%;
    min-width: 0;
  }

  :global(.search-icon) {
    position: absolute;
    left: 16px;
    color: #8c899a;
    pointer-events: none;
  }

  .search-text-input {
    width: 100%;
    min-width: 0;
    box-sizing: border-box;
    padding: 14px 44px 14px 46px;
    border-radius: 12px;
    background: rgba(8, 10, 18, 0.6);
    border: 1px solid rgba(255, 255, 255, 0.08);
    color: #ffffff;
    font-size: 14px;
    transition: border-color 0.2s ease;
  }

  .search-text-input::-webkit-search-cancel-button {
    -webkit-appearance: none;
  }

  .search-text-input:focus {
    outline: none;
    border-color: #b59af5;
  }

  .search-spinner,
  .btn-clear-search {
    position: absolute;
    right: 12px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: #9d99ab;
  }

  .btn-clear-search {
    width: 28px;
    height: 28px;
    border-radius: 8px;
    border: none;
    background: rgba(255, 255, 255, 0.06);
    cursor: pointer;
    transition: background-color 0.15s ease, color 0.15s ease;
  }

  .btn-clear-search:hover {
    background: rgba(255, 255, 255, 0.14);
    color: #ffffff;
  }

  :global(.spin-icon) {
    animation: spin-catalog 0.9s linear infinite;
  }

  @keyframes spin-catalog {
    to {
      transform: rotate(360deg);
    }
  }

  .filters-selects-group {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    min-width: 0;
  }

  .filter-select {
    padding: 10px 14px;
    border-radius: 10px;
    background: rgba(18, 22, 36, 0.7);
    border: 1px solid rgba(255, 255, 255, 0.08);
    color: #d1cde0;
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
    max-width: 100%;
    min-width: 0;
    box-sizing: border-box;
  }

  .filter-select:focus {
    outline: none;
    border-color: #b59af5;
  }

  .year-range-group {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    max-width: 100%;
  }

  .filter-year-input {
    width: 88px;
    min-width: 0;
    padding: 10px 10px;
    border-radius: 10px;
    background: rgba(18, 22, 36, 0.7);
    border: 1px solid rgba(255, 255, 255, 0.08);
    color: #d1cde0;
    font-size: 13px;
    box-sizing: border-box;
  }

  .filter-year-input:focus {
    outline: none;
    border-color: #b59af5;
  }

  .year-sep {
    color: #7c788f;
    font-size: 13px;
  }

  .adult-optin-toggle {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 9px 12px;
    border-radius: 10px;
    background: rgba(18, 22, 36, 0.7);
    border: 1px solid rgba(255, 255, 255, 0.08);
    color: #d1cde0;
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
    user-select: none;
    white-space: nowrap;
  }

  .adult-optin-toggle input {
    accent-color: #8b5cf6;
    cursor: pointer;
  }

  .btn-filter-submit {
    padding: 10px 20px;
    border-radius: 10px;
    background: linear-gradient(135deg, #8b5cf6, #6d28d9);
    border: 1px solid rgba(255, 255, 255, 0.15);
    color: #ffffff;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .btn-filter-submit:hover {
    background: linear-gradient(135deg, #9333ea, #7c3aed);
    transform: translateY(-1px);
  }

  .btn-reset-filters {
    padding: 10px 14px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.1);
    color: #c5c1d6;
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
  }

  .btn-reset-filters:hover {
    background: rgba(255, 255, 255, 0.1);
    color: #ffffff;
  }

  .results-meta-bar {
    margin-bottom: 24px;
  }

  .count-pill {
    font-size: 12px;
    font-weight: 600;
    color: #8c899a;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.06);
    padding: 4px 12px;
    border-radius: 999px;
  }

  .did-you-mean-box {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    padding: 14px 18px;
    margin-bottom: 20px;
    border-radius: 14px;
    background: rgba(139, 92, 246, 0.08);
    border: 1px solid rgba(181, 154, 245, 0.24);
  }

  .did-you-mean-label {
    font-size: 13px;
    font-weight: 600;
    color: #d6c8ff;
  }

  .did-you-mean-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }

  .suggestion-chip {
    padding: 6px 12px;
    border-radius: 999px;
    background: rgba(139, 92, 246, 0.2);
    border: 1px solid rgba(181, 154, 245, 0.35);
    color: #ffffff;
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
    transition: background-color 0.15s ease, transform 0.15s ease;
  }

  .suggestion-chip:hover {
    background: rgba(139, 92, 246, 0.38);
    transform: translateY(-1px);
  }

  .catalog-grid {
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
    gap: 22px;
  }

  .pagination-bar {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 16px;
    margin-top: 48px;
  }

  .page-num {
    font-size: 14px;
    color: #a6a3b8;
  }

  @media (max-width: 1200px) {
    .catalog-grid {
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 18px;
    }
  }

  @media (max-width: 1024px) {
    .catalog-grid {
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 16px;
    }
  }

  @media (max-width: 768px) {
    .filters-glass-form {
      padding: 14px;
    }

    .filters-selects-group {
      flex-direction: column;
      align-items: stretch;
    }

    .filter-select,
    .btn-filter-submit,
    .btn-reset-filters,
    .adult-optin-toggle {
      width: 100%;
      box-sizing: border-box;
    }

    .year-range-group {
      width: 100%;
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
    }

    .filter-year-input {
      width: 100%;
    }

    .catalog-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.75rem;
    }
  }
</style>
