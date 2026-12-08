<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { coverFallback } from '$lib/cover-fallback';
  import { page } from '$app/state';
  import { afterNavigate, goto, invalidateAll } from '$app/navigation';
  import {
    Plus,
    Search,
    X,
    RefreshCw,
    ExternalLink,
    ArrowRight,
    BookOpen,
    AlertCircle,
    CheckCircle2,
    ChevronLeft,
    ChevronRight,
    ChevronsLeft,
    ChevronsRight
  } from '@lucide/svelte';
  import { kindLabels, date } from '$lib/types';
  import { adminWorkHref } from '$lib/admin-urls';

  let { data } = $props();

  let search = $state(data.search || '');
  let searchInputEl = $state<HTMLInputElement | null>(null);
  let selectedKind = $state(data.selectedKind || 'ALL');
  let selectedStatus = $state(data.selectedStatus || 'ALL');
  let notice = $state('');
  let noticeType = $state<'info' | 'success' | 'error'>('info');
  let syncing = $state(false);
  let lastSyncedSearch = $state((data.search || '').trim());

  $effect(() => {
    selectedKind = data.selectedKind || 'ALL';
    selectedStatus = data.selectedStatus || 'ALL';
  });

  afterNavigate(({ type }) => {
    const nextQ = data.search || '';
    // Only sync from URL when navigating externally (e.g. Back/Forward or clear) or when input is unfocused
    // and the URL didn't merely echo an older debounced value while the user kept typing.
    if (type === 'popstate' || (document.activeElement !== searchInputEl && nextQ !== lastSyncedSearch)) {
      search = nextQ;
      lastSyncedSearch = nextQ.trim();
    }
  });

  function updateUrl(
    newParams: { q?: string; tipo?: string; status?: string; pagina?: number; situacao?: string; idade?: string; ordem?: string },
    replaceHistory = false
  ) {
    const url = new URL(page.url);
    for (const key of ['situacao', 'idade', 'ordem'] as const) {
      const v = newParams[key];
      if (v === undefined) continue;
      if (v && v !== 'ALL') url.searchParams.set(key, v);
      else url.searchParams.delete(key);
    }
    if (newParams.q !== undefined) {
      const trimmed = newParams.q.trim();
      lastSyncedSearch = trimmed;
      if (trimmed) url.searchParams.set('q', trimmed);
      else url.searchParams.delete('q');
    }
    if (newParams.tipo !== undefined) {
      if (newParams.tipo && newParams.tipo !== 'ALL') url.searchParams.set('tipo', newParams.tipo);
      else url.searchParams.delete('tipo');
    }
    if (newParams.status !== undefined) {
      if (newParams.status && newParams.status !== 'ALL') url.searchParams.set('status', newParams.status);
      else url.searchParams.delete('status');
    }
    if (newParams.pagina !== undefined) {
      if (newParams.pagina > 1) url.searchParams.set('pagina', String(newParams.pagina));
      else url.searchParams.delete('pagina');
    }
    goto(url.toString(), { keepFocus: true, noScroll: true, replaceState: replaceHistory });
  }

  let isMobileLayout = $state(false);
  onMount(() => {
    const mq = window.matchMedia('(max-width: 820px)');
    isMobileLayout = mq.matches;
    const onChange = (e: MediaQueryListEvent) => {
      isMobileLayout = e.matches;
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  });

  let searchDebounceTimer: any = null;
  onDestroy(() => {
    clearTimeout(searchDebounceTimer);
  });

  function handleSearchInput(e: Event) {
    const val = (e.target as HTMLInputElement).value;
    search = val;
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => {
      updateUrl({ q: search, pagina: 1 }, true);
    }, 280);
  }

  function handleSearchKeyDown(e: KeyboardEvent) {
    if (e.key === 'Enter') {
      clearTimeout(searchDebounceTimer);
      updateUrl({ q: search, pagina: 1 }, true);
    }
  }

  function setStatus(st: string) {
    selectedStatus = st;
    updateUrl({ status: st, pagina: 1 });
  }

  function setKind(kd: string) {
    selectedKind = kd;
    updateUrl({ tipo: kd, pagina: 1 });
  }

  function clearFilters() {
    search = '';
    selectedKind = 'ALL';
    selectedStatus = 'ALL';
    updateUrl({ q: '', tipo: 'ALL', status: 'ALL', situacao: 'ALL', idade: 'ALL', ordem: '', pagina: 1 });
  }

  function goToPage(p: number) {
    if (p < 1 || p > data.totalPages || p === data.page) return;
    updateUrl({ pagina: p });
  }

  let visiblePageNumbers = $derived.by(() => {
    const current = data.page;
    const total = data.totalPages;
    if (total <= 7) {
      return Array.from({ length: total }, (_, i) => i + 1);
    }
    const pages: (number | string)[] = [];
    pages.push(1);
    if (current > 3) pages.push('...');
    for (let i = Math.max(2, current - 1); i <= Math.min(total - 1, current + 1); i++) {
      pages.push(i);
    }
    if (current < total - 2) pages.push('...');
    pages.push(total);
    return pages;
  });

  async function sync() {
    syncing = true;
    notice = '';
    try {
      const response = await fetch('/api/staff', { method: 'POST' });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message || 'Erro ao sincronizar.');
      notice = result.message;
      noticeType = 'success';
      await invalidateAll();
    } catch (e) {
      notice = (e as Error).message;
      noticeType = 'error';
    } finally {
      syncing = false;
    }
  }
</script>

<svelte:head>
  <title>Obras do Catálogo | Project Nox Admin</title>
</svelte:head>

<div class="works-manager-shell">
  <!-- Header with Actions -->
  <header class="page-header">
    <div class="header-titles">
      <span class="eyebrow">CATÁLOGO EDITORIAL</span>
      <h1 class="page-title">Obras Cadastradas</h1>
      <p class="page-subtitle">
        Gerencie as histórias, adicione capítulos, defina metadados e publique no catálogo público.
      </p>
    </div>

    <div class="header-actions">
      <!-- Unidirectional read-only staff sync button -->
      <button
        type="button"
        class="btn-secondary-sync"
        onclick={sync}
        disabled={syncing}
        title="Consultar novas obras aprovadas na central (estritamente unidirecional/leitura)"
      >
        <RefreshCw size={15} class={syncing ? 'spin-icon' : ''} />
        <span>{syncing ? 'Importando…' : 'Importar da Central'}</span>
      </button>

      <a href="/admin/obras/nova" class="btn-primary-add">
        <Plus size={16} />
        <span>Cadastrar Nova Obra</span>
      </a>
    </div>
  </header>

  <!-- Feedback Notice Banner -->
  {#if notice}
    <div class="notice-banner" class:notice-success={noticeType === 'success'} class:notice-error={noticeType === 'error'} role="status">
      {#if noticeType === 'success'}
        <CheckCircle2 size={16} class="notice-icon" />
      {:else if noticeType === 'error'}
        <AlertCircle size={16} class="notice-icon" />
      {/if}
      <span>{notice}</span>
      <button type="button" class="notice-close" onclick={() => (notice = '')} aria-label="Fechar aviso">
        <X size={14} />
      </button>
    </div>
  {/if}

  <!-- Filters & Search Toolbar -->
  <div class="filters-toolbar">
    <!-- Search Input -->
    <div class="search-box">
      <Search size={16} class="search-icon" />
      <input
        bind:this={searchInputEl}
        type="text"
        class="search-input"
        placeholder="Buscar por título, título alternativo, slug ou autor…"
        aria-label="Buscar obras"
        bind:value={search}
        oninput={handleSearchInput}
        onkeydown={handleSearchKeyDown}
      />
      {#if search}
        <button
          type="button"
          class="search-clear"
          onclick={() => { search = ''; updateUrl({ q: '', pagina: 1 }); }}
          aria-label="Limpar busca"
        >
          <X size={14} />
        </button>
      {/if}
    </div>

    <!-- Filter Pills Row -->
    <div class="filter-pills-row">
      <!-- Status Pills -->
      <div class="filter-group">
        <span class="filter-group-label">Status:</span>
        <button
          type="button"
          class="pill-btn"
          class:active={selectedStatus === 'ALL'}
          onclick={() => setStatus('ALL')}
        >
          Todas
        </button>
        <button
          type="button"
          class="pill-btn"
          class:active={selectedStatus === 'PUBLISHED'}
          onclick={() => setStatus('PUBLISHED')}
        >
          <span class="dot-pub"></span>
          No ar
        </button>
        <button
          type="button"
          class="pill-btn"
          class:active={selectedStatus === 'DRAFT'}
          onclick={() => setStatus('DRAFT')}
        >
          <span class="dot-draft"></span>
          Rascunho
        </button>
      </div>

      <!-- Format Pills -->
      <div class="filter-group">
        <span class="filter-group-label">Formato:</span>
        <button
          type="button"
          class="pill-btn"
          class:active={selectedKind === 'ALL'}
          onclick={() => setKind('ALL')}
        >
          Todos
        </button>
        <button
          type="button"
          class="pill-btn"
          class:active={selectedKind === 'MANHWA'}
          onclick={() => setKind('MANHWA')}
        >
          Manhwa
        </button>
        <button
          type="button"
          class="pill-btn"
          class:active={selectedKind === 'MANGA'}
          onclick={() => setKind('MANGA')}
        >
          Mangá
        </button>
        <button
          type="button"
          class="pill-btn"
          class:active={selectedKind === 'MANHUA'}
          onclick={() => setKind('MANHUA')}
        >
          Manhua
        </button>
        <!-- B-058: kinds the editor accepts (WORK_KINDS); 'Novel' matched nothing while Webtoon and unclassified had no filter. -->
        <button
          type="button"
          class="pill-btn"
          class:active={selectedKind === 'WEBTOON'}
          onclick={() => setKind('WEBTOON')}
        >
          Webtoon
        </button>
        <button
          type="button"
          class="pill-btn"
          class:active={selectedKind === 'UNKNOWN'}
          onclick={() => setKind('UNKNOWN')}
        >
          Não classificado
        </button>
      </div>

      <!-- Work status, age and order: selects keep the row compact on phones -->
      <div class="filter-group">
        <label class="filter-group-label" for="f-situacao">Situação:</label>
        <select id="f-situacao" class="pill-select" value={data.selectedSituacao} onchange={(e) => updateUrl({ situacao: e.currentTarget.value, pagina: 1 })}>
          <option value="ALL">Todas</option>
          <option value="ONGOING">Em andamento</option>
          <option value="COMPLETED">Concluída</option>
          <option value="HIATUS">Em pausa</option>
          <option value="CANCELLED">Cancelada</option>
          <option value="UNKNOWN">Não classificada</option>
        </select>
      </div>
      <div class="filter-group">
        <label class="filter-group-label" for="f-idade">Classificação:</label>
        <select id="f-idade" class="pill-select" value={data.selectedIdade} onchange={(e) => updateUrl({ idade: e.currentTarget.value, pagina: 1 })}>
          <option value="ALL">Todas</option>
          <option value="livre">Sem +18</option>
          <option value="adulto">+18</option>
        </select>
      </div>
      <div class="filter-group">
        <label class="filter-group-label" for="f-ordem">Ordenar:</label>
        <select id="f-ordem" class="pill-select" value={data.selectedOrdem} onchange={(e) => updateUrl({ ordem: e.currentTarget.value, pagina: 1 })}>
          <option value="">{search ? 'Relevância' : 'Mais recentes'}</option>
          {#if search}<option value="recentes">Mais recentes</option>{/if}
          <option value="antigas">Mais antigas</option>
          <option value="az">Título A–Z</option>
          <option value="za">Título Z–A</option>
        </select>
      </div>
    </div>

    <!-- Results Count -->
    <div class="results-count">
      {#if data.listFailed}
        <span>Lista indisponível</span>
      {:else if data.total === 0}
        <span>Nenhuma obra encontrada</span>
      {:else if data.fuzzy}
        <span>Nenhuma obra com “{data.search}”. Mostrando <strong>{data.total.toLocaleString('pt-BR')}</strong> com grafia parecida.</span>
      {:else if data.total === 1}
        <span>Mostrando <strong>1</strong> de <strong>1</strong> obra encontrada</span>
      {:else}
        <span>
          Mostrando <strong>{(data.page - 1) * data.perPage + 1}–{Math.min(data.page * data.perPage, data.total)}</strong>
          de <strong>{data.total.toLocaleString('pt-BR')}</strong> obras
          {#if data.totalPages > 1}
            <span class="page-count-badge">(Pág. {data.page}/{data.totalPages})</span>
          {/if}
        </span>
      {/if}
    </div>
  </div>

  <!-- Works Container -->
  {#if data.works.length > 0}
    {#if !isMobileLayout}
    <!-- 1. Desktop Rich Table -->
    <div class="desktop-table-card">
      <table class="works-table">
        <thead>
          <tr>
            <th class="th-cover">Capa</th>
            <th class="th-work">Obra & Endereço</th>
            <th class="th-kind">Formato</th>
            <th class="th-status">Situação</th>
            <th class="th-date">Atualizada em</th>
            <th class="th-actions">Ações</th>
          </tr>
        </thead>
        <tbody>
          {#each data.works as work (work.id)}
            <tr class="work-table-row">
              <!-- Cover Column -->
              <td class="td-cover">
                <a href={adminWorkHref(work)} class="cover-mini-frame" tabindex="-1" aria-label={work.title}>
                  {#if work.cover_id}
                    <img
                      onerror={coverFallback}
                      src="/media/{work.cover_id}?size=thumb&v=3"
                      alt=""
                      width="44"
                      height="62"
                      class="table-cover-img"
                      loading="lazy"
                      decoding="async"
                    />
                  {:else}
                    <div class="table-cover-placeholder">NOX</div>
                  {/if}
                </a>
              </td>

              <!-- Title & Slug Column -->
              <td class="td-work">
                <div class="work-title-cluster">
                  <a href={adminWorkHref(work)} class="work-title-link">
                    {work.title}
                  </a>
                  <div class="work-meta-subline">
                    <span class="work-slug-label">/obra/{work.slug}</span>
                    {#if work.aliases && work.aliases.length > 0}
                      <span class="work-alias-pill" title="Títulos alternativos: {work.aliases.join(', ')}">
                        {work.aliases[0]}{#if work.aliases.length > 1} +{work.aliases.length - 1}{/if}
                      </span>
                    {/if}
                  </div>
                </div>
              </td>

              <!-- Kind Column -->
              <td class="td-kind">
                <span class="kind-chip">{kindLabels[work.kind] || work.kind}</span>
              </td>

              <!-- Status Column -->
              <td class="td-status">
                {#if work.published}
                  <span class="status-badge status-live">
                    <span class="status-dot-live"></span>
                    <span>No ar</span>
                  </span>
                {:else}
                  <span class="status-badge status-draft">
                    <span class="status-dot-draft"></span>
                    <span>Rascunho</span>
                  </span>
                {/if}
              </td>

              <!-- Updated At Column -->
              <td class="td-date">
                <span class="date-text">{date(work.updated_at || work.created_at)}</span>
              </td>

              <!-- Actions Column -->
              <td class="td-actions">
                <div class="action-buttons-group">
                  <a href={adminWorkHref(work)} class="btn-manage-work">
                    <span>Gerenciar</span>
                    <ArrowRight size={13} />
                  </a>

                  {#if work.published}
                    <a
                      href="/obra/{work.slug}"
                      target="_blank"
                      rel="noopener noreferrer"
                      class="btn-view-site"
                      title="Ver obra no site público"
                    >
                      <ExternalLink size={13} />
                    </a>
                  {/if}
                </div>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
    {:else}
    <!-- 2. Mobile Responsive Cards (< 820px) -->
    <div class="mobile-cards-feed">
      {#each data.works as work (work.id)}
        <div class="mobile-work-card">
          <!-- Mini Cover -->
          <a href={adminWorkHref(work)} class="mobile-cover-wrap" tabindex="-1" aria-label={work.title}>
            {#if work.cover_id}
              <img
                onerror={coverFallback}
                src="/media/{work.cover_id}?size=thumb&v=3"
                alt=""
                width="56"
                height="78"
                class="mobile-cover-img"
                loading="lazy"
                decoding="async"
              />
            {:else}
              <div class="mobile-cover-placeholder">NOX</div>
            {/if}
          </a>

          <!-- Info -->
          <div class="mobile-card-content">
            <div class="mobile-card-top">
              <a href={adminWorkHref(work)} class="mobile-card-title">
                {work.title}
              </a>
              {#if work.aliases && work.aliases.length > 0}
                <span class="mobile-alias-sub">{work.aliases[0]}</span>
              {/if}
              {#if work.published}
                <span class="status-badge status-live">
                  <span class="status-dot-live"></span>
                  <span>No ar</span>
                </span>
              {:else}
                <span class="status-badge status-draft">
                  <span class="status-dot-draft"></span>
                  <span>Rascunho</span>
                </span>
              {/if}
            </div>

            <div class="mobile-card-mid">
              <span class="kind-chip">{kindLabels[work.kind] || work.kind}</span>
              <span class="mobile-date">{date(work.updated_at || work.created_at)}</span>
            </div>

            <div class="mobile-card-actions">
              <a href={adminWorkHref(work)} class="btn-manage-work mobile-btn">
                <span>Gerenciar</span>
                <ArrowRight size={13} />
              </a>
              {#if work.published}
                <a
                  href="/obra/{work.slug}"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="btn-view-site"
                  title="Ver no site público"
                >
                  <ExternalLink size={14} />
                </a>
              {/if}
            </div>
          </div>
        </div>
      {/each}
    </div>
    {/if}

    <!-- 3. Pagination Bar -->
    {#if data.totalPages > 1}
      <nav class="pagination-bar" aria-label="Paginação do catálogo de obras">
        <div class="pagination-info">
          Página <strong>{data.page}</strong> de <strong>{data.totalPages}</strong> ({data.total.toLocaleString('pt-BR')} obras)
        </div>
        <div class="pagination-controls">
          <button
            type="button"
            class="page-btn page-arrow"
            disabled={data.page <= 1}
            onclick={() => goToPage(1)}
            title="Primeira página"
            aria-label="Primeira página"
          >
            <ChevronsLeft size={16} />
          </button>

          <button
            type="button"
            class="page-btn page-arrow"
            disabled={data.page <= 1}
            onclick={() => goToPage(data.page - 1)}
            title="Página anterior"
            aria-label="Página anterior"
          >
            <ChevronLeft size={16} />
          </button>

          {#each visiblePageNumbers as p, idx (`${p}-${idx}`)}
            {#if p === '...'}
              <span class="page-ellipsis">…</span>
            {:else}
              <button
                type="button"
                class="page-btn page-number"
                class:active={data.page === p}
                onclick={() => goToPage(Number(p))}
              >
                {p}
              </button>
            {/if}
          {/each}

          <button
            type="button"
            class="page-btn page-arrow"
            disabled={data.page >= data.totalPages}
            onclick={() => goToPage(data.page + 1)}
            title="Próxima página"
            aria-label="Próxima página"
          >
            <ChevronRight size={16} />
          </button>

          <button
            type="button"
            class="page-btn page-arrow"
            disabled={data.page >= data.totalPages}
            onclick={() => goToPage(data.totalPages)}
            title="Última página"
            aria-label="Última página"
          >
            <ChevronsRight size={16} />
          </button>
        </div>
      </nav>
    {/if}
  {:else}
    <!-- Empty State -->
    <div class="empty-catalog-card">
      <div class="empty-icon-circle">
        <BookOpen size={34} />
      </div>
      {#if data.listFailed}
        <!-- B-056: a failed query used to read as "Catálogo de obras vazio". -->
        <h3 role="alert">Não foi possível carregar as obras</h3>
        <p>O banco não respondeu a tempo. Isso não significa que o catálogo esteja vazio.</p>
        <button type="button" class="btn-reset-filters" onclick={() => invalidateAll()}>Tentar novamente</button>
      {:else if search || selectedKind !== 'ALL' || selectedStatus !== 'ALL' || data.selectedSituacao !== 'ALL' || data.selectedIdade !== 'ALL'}
        <h3>Nenhuma obra encontrada</h3>
        <p>Nenhuma história corresponde aos filtros ou busca selecionados.</p>
        <button type="button" class="btn-reset-filters" onclick={clearFilters}>
          Limpar filtros de busca
        </button>
      {:else}
        <h3>Catálogo de obras vazio</h3>
        <p>Comece adicionando a primeira obra ou importe rascunhos da central.</p>
        <div class="empty-buttons-row">
          <a href="/admin/obras/nova" class="btn-primary-add">
            <Plus size={16} />
            <span>Cadastrar Primeira Obra</span>
          </a>
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .works-manager-shell {
    display: flex;
    flex-direction: column;
    gap: 24px;
    width: 100%;
    max-width: 1280px;
  }

  /* Header */
  .page-header {
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    gap: 20px;
    padding-bottom: 20px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  }

  .header-titles {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .eyebrow {
    font-size: 11px;
    font-weight: 750;
    color: #dfc28d;
    letter-spacing: 0.12em;
    text-transform: uppercase;
  }

  .page-title {
    margin: 0;
    font-family: var(--font-heading, 'Manrope', sans-serif);
    font-size: clamp(1.8rem, 3.2vw, 2.3rem);
    font-weight: 800;
    color: #ffffff;
    letter-spacing: -0.02em;
    line-height: 1.15;
  }

  .page-subtitle {
    margin: 0;
    color: #8c93a8;
    font-size: 0.92rem;
    max-width: 600px;
  }

  .header-actions {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
  }

  .btn-primary-add {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 10px 18px;
    border-radius: 9px;
    background: linear-gradient(135deg, #dfc28d 0%, #c49c5e 100%);
    color: #0d0c14;
    font-size: 13px;
    font-weight: 750;
    text-decoration: none;
    box-shadow: 0 4px 18px rgba(223, 194, 141, 0.35);
    transition: all 0.2s cubic-bezier(0.16, 1, 0.3, 1);
    white-space: nowrap;
  }

  .btn-primary-add:hover {
    transform: translateY(-2px);
    box-shadow: 0 6px 24px rgba(223, 194, 141, 0.5);
  }

  .btn-secondary-sync {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 10px 16px;
    border-radius: 9px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.12);
    color: #d5d9e6;
    font-size: 12.5px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.2s ease;
    white-space: nowrap;
  }

  .btn-secondary-sync:hover:not(:disabled) {
    background: rgba(181, 154, 245, 0.12);
    border-color: rgba(181, 154, 245, 0.35);
    color: #ffffff;
  }

  .btn-secondary-sync:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  :global(.spin-icon) {
    animation: spin 1s linear infinite;
  }

  @keyframes spin {
    from {
      transform: rotate(0deg);
    }
    to {
      transform: rotate(360deg);
    }
  }

  /* Notice Banner */
  .notice-banner {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 12px 16px;
    border-radius: 10px;
    background: rgba(56, 189, 248, 0.1);
    border: 1px solid rgba(56, 189, 248, 0.3);
    color: #7dd3fc;
    font-size: 13px;
    font-weight: 500;
  }

  .notice-banner.notice-success {
    background: rgba(16, 185, 129, 0.1);
    border-color: rgba(16, 185, 129, 0.35);
    color: #6ee7b7;
  }

  .notice-banner.notice-error {
    background: rgba(239, 68, 68, 0.1);
    border-color: rgba(239, 68, 68, 0.35);
    color: #fca5a5;
  }

  :global(.notice-icon) {
    flex-shrink: 0;
  }

  .notice-close {
    margin-left: auto;
    background: none;
    border: none;
    color: inherit;
    opacity: 0.7;
    cursor: pointer;
    padding: 2px;
  }

  .notice-close:hover {
    opacity: 1;
  }

  /* Filters Toolbar */
  .filters-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    flex-wrap: wrap;
    padding: 14px 18px;
    background: rgba(13, 16, 26, 0.6);
    border: 1px solid rgba(255, 255, 255, 0.06);
    border-radius: 12px;
    backdrop-filter: blur(12px);
  }

  .search-box {
    position: relative;
    display: flex;
    align-items: center;
    min-width: min(280px, 100%); /* a fixed 280px overflowed the filter panel at 320px */
    flex: 1;
    max-width: 420px;
  }

  :global(.search-icon) {
    position: absolute;
    left: 12px;
    color: #646b80;
    pointer-events: none;
  }

  .search-input {
    width: 100%;
    min-height: 44px;
    padding: 9px 36px 9px 36px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 8px;
    color: #ffffff;
    font-size: 13px;
    outline: none;
    transition: all 0.2s ease;
  }

  .search-input:focus {
    background: rgba(255, 255, 255, 0.08);
    border-color: rgba(223, 194, 141, 0.4);
    box-shadow: 0 0 12px rgba(223, 194, 141, 0.15);
  }

  .search-clear {
    position: absolute;
    right: 10px;
    background: none;
    border: none;
    color: #7b8396;
    cursor: pointer;
    padding: 2px;
  }

  .search-clear:hover {
    color: #ffffff;
  }

  .filter-pills-row {
    display: flex;
    align-items: center;
    gap: 16px;
    flex-wrap: wrap;
  }

  .filter-group {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  .filter-group-label {
    font-size: 11px;
    font-weight: 600;
    color: #6b7280;
  }

  .pill-select {
    padding: 5px 8px;
    border-radius: 6px;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.08);
    color: #c8d0e0;
    font-size: 11.5px;
    font-weight: 600;
    max-width: 100%;
  }

  .pill-select option {
    background: #11141c;
  }

  .pill-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 5px 11px;
    border-radius: 6px;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.08);
    color: #98a2b8;
    font-size: 11.5px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .pill-btn:hover {
    background: rgba(255, 255, 255, 0.08);
    color: #ffffff;
  }

  .pill-btn.active {
    background: rgba(181, 154, 245, 0.14);
    border-color: rgba(181, 154, 245, 0.35);
    color: #ffffff;
  }

  .dot-pub {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: #10b981;
  }

  .dot-draft {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: #f59e0b;
  }

  .results-count {
    font-size: 11.5px;
    color: #7b8396;
  }

  .results-count strong {
    color: #dfc28d;
  }

  /* Desktop Table Card */
  .desktop-table-card {
    background: rgba(13, 16, 26, 0.7);
    border: 1px solid rgba(255, 255, 255, 0.07);
    border-radius: 14px;
    overflow: hidden;
    backdrop-filter: blur(14px);
  }

  .works-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 13px;
  }

  .works-table th {
    background: rgba(18, 22, 34, 0.6);
    padding: 12px 18px;
    text-align: left;
    font-size: 11px;
    font-weight: 700;
    color: #7b8396;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  }

  .work-table-row {
    border-bottom: 1px solid rgba(255, 255, 255, 0.05);
    transition: background 0.15s ease;
  }

  .work-table-row:hover {
    background: rgba(22, 28, 44, 0.5);
  }

  .work-table-row:last-child {
    border-bottom: none;
  }

  .works-table td {
    padding: 14px 18px;
    vertical-align: middle;
  }

  .th-cover,
  .td-cover {
    width: 64px;
    padding-right: 0 !important;
  }

  .cover-mini-frame {
    display: block;
    width: 44px;
    height: 62px;
    border-radius: 6px;
    overflow: hidden;
    text-decoration: none;
  }

  .table-cover-img {
    width: 44px;
    height: 62px;
    object-fit: cover;
    display: block;
    border: 1px solid rgba(255, 255, 255, 0.08);
    transition: transform 0.2s ease;
  }

  .cover-mini-frame:hover .table-cover-img {
    transform: scale(1.05);
  }

  .table-cover-placeholder {
    width: 44px;
    height: 62px;
    border-radius: 6px;
    background: #171926;
    font-size: 9px;
    font-weight: 800;
    color: #dfc28d;
    display: flex;
    align-items: center;
    justify-content: center;
    border: 1px solid rgba(255, 255, 255, 0.08);
  }

  .work-title-cluster {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }

  .work-title-link {
    font-size: 13.5px;
    font-weight: 750;
    color: #ffffff;
    text-decoration: none;
    transition: color 0.2s ease;
  }

  .work-title-link:hover {
    color: #dfc28d;
  }

  .work-slug-label {
    font-size: 11px;
    color: #646b80;
    font-family: monospace;
  }

  .kind-chip {
    display: inline-block;
    padding: 3px 8px;
    border-radius: 5px;
    background: rgba(181, 154, 245, 0.1);
    border: 1px solid rgba(181, 154, 245, 0.25);
    color: #cbb4ff;
    font-size: 10.5px;
    font-weight: 650;
    letter-spacing: 0.04em;
    text-transform: uppercase;
  }

  .status-badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 8px;
    border-radius: 5px;
    font-size: 11px;
    font-weight: 650;
    white-space: nowrap;
    flex-shrink: 0;
  }

  .status-live {
    background: rgba(16, 185, 129, 0.1);
    border: 1px solid rgba(16, 185, 129, 0.3);
    color: #6ee7b7;
  }

  .status-dot-live {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: #10b981;
    box-shadow: 0 0 6px #10b981;
  }

  .status-draft {
    background: rgba(245, 158, 11, 0.1);
    border: 1px solid rgba(245, 158, 11, 0.3);
    color: #fbbf24;
  }

  .status-dot-draft {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: #f59e0b;
  }

  .date-text {
    font-size: 12px;
    color: #8c93a8;
  }

  .action-buttons-group {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .btn-manage-work {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 6px 12px;
    border-radius: 7px;
    background: rgba(223, 194, 141, 0.1);
    border: 1px solid rgba(223, 194, 141, 0.28);
    color: #dfc28d;
    font-size: 12px;
    font-weight: 700;
    text-decoration: none;
    transition: all 0.2s ease;
  }

  .btn-manage-work:hover {
    background: rgba(223, 194, 141, 0.2);
    border-color: rgba(223, 194, 141, 0.5);
    transform: translateX(2px);
  }

  .btn-view-site {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 30px;
    height: 30px;
    border-radius: 7px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.08);
    color: #98a2b8;
    text-decoration: none;
    transition: all 0.2s ease;
  }

  .btn-view-site:hover {
    color: #ffffff;
    border-color: rgba(255, 255, 255, 0.2);
  }

  /* Mobile Responsive Cards (< 820px) */
  .mobile-cards-feed {
    display: none;
    flex-direction: column;
    gap: 12px;
  }

  .mobile-work-card {
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 12px;
    background: rgba(13, 16, 26, 0.7);
    border: 1px solid rgba(255, 255, 255, 0.07);
    border-radius: 12px;
    backdrop-filter: blur(12px);
  }

  .mobile-cover-wrap {
    flex-shrink: 0;
    text-decoration: none;
  }

  .mobile-cover-img {
    width: 56px;
    height: 78px;
    object-fit: cover;
    border-radius: 6px;
    border: 1px solid rgba(255, 255, 255, 0.08);
  }

  .mobile-cover-placeholder {
    width: 56px;
    height: 78px;
    border-radius: 6px;
    background: #171926;
    font-size: 10px;
    font-weight: 800;
    color: #dfc28d;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .mobile-card-content {
    display: flex;
    flex-direction: column;
    gap: 6px;
    flex: 1;
    min-width: 0;
  }

  .mobile-card-top {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 8px;
  }

  /* The title is what staff scan for: own row, up to two lines (was cut to ~6 chars at 390px). */
  .mobile-card-title {
    flex: 1 0 100%;
    font-size: 14px;
    font-weight: 750;
    line-height: 1.3;
    color: #ffffff;
    text-decoration: none;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    overflow-wrap: anywhere;
  }

  .mobile-card-mid {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .mobile-date {
    font-size: 11px;
    color: #7b8396;
  }

  .mobile-card-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 2px;
  }

  .mobile-btn {
    flex: 1;
    justify-content: center;
  }

  /* Empty Catalog Card */
  .empty-catalog-card {
    padding: 50px 20px;
    text-align: center;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 12px;
    border-radius: 14px;
    background: rgba(13, 16, 26, 0.4);
    border: 1px dashed rgba(255, 255, 255, 0.1);
  }

  .empty-icon-circle {
    color: #dfc28d;
  }

  .empty-catalog-card h3 {
    margin: 0;
    font-size: 16px;
    font-weight: 750;
    color: #ffffff;
  }

  .empty-catalog-card p {
    margin: 0;
    font-size: 13px;
    color: #7b8396;
    max-width: 440px;
  }

  .btn-reset-filters {
    padding: 8px 16px;
    border-radius: 8px;
    background: rgba(223, 194, 141, 0.12);
    border: 1px solid rgba(223, 194, 141, 0.35);
    color: #dfc28d;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .btn-reset-filters:hover {
    background: rgba(223, 194, 141, 0.25);
  }

  /* Responsive Display Rules */
  @media (max-width: 820px) {
    .desktop-table-card {
      display: none;
    }

    .mobile-cards-feed {
      display: flex;
    }

    .page-header {
      flex-direction: column;
      align-items: flex-start;
      gap: 16px;
    }

    .header-actions {
      width: 100%;
      display: flex;
      gap: 10px;
    }

    .btn-primary-add,
    .btn-secondary-sync {
      flex: 1;
      justify-content: center;
    }
  }

  /* Pagination Bar */
  .pagination-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    padding: 14px 18px;
    background: rgba(18, 16, 26, 0.7);
    border: 1px solid rgba(255, 255, 255, 0.07);
    border-radius: 12px;
    margin-top: 14px;
    flex-wrap: wrap;
  }

  .pagination-info {
    font-size: 13px;
    color: #8c93a8;
  }

  .pagination-info strong {
    color: #ffffff;
  }

  .page-count-badge {
    font-size: 11px;
    color: #dfc28d;
    background: rgba(223, 194, 141, 0.1);
    border: 1px solid rgba(223, 194, 141, 0.2);
    padding: 1px 6px;
    border-radius: 4px;
    margin-left: 4px;
  }

  .pagination-controls {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  .page-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 34px;
    height: 34px;
    padding: 0 8px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.08);
    color: #c9cedd;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .page-btn:hover:not(:disabled) {
    background: rgba(223, 194, 141, 0.15);
    border-color: rgba(223, 194, 141, 0.4);
    color: #dfc28d;
  }

  .page-btn:disabled {
    opacity: 0.35;
    cursor: not-allowed;
  }

  .page-btn.active {
    background: linear-gradient(135deg, #dfc28d 0%, #c49c5e 100%);
    border-color: #dfc28d;
    color: #0d0c14;
    font-weight: 750;
    box-shadow: 0 2px 8px rgba(223, 194, 141, 0.3);
  }

  .page-ellipsis {
    color: #636b83;
    padding: 0 4px;
    font-size: 13px;
  }

  .work-meta-subline {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    margin-top: 2px;
  }

  .work-alias-pill {
    display: inline-block;
    vertical-align: middle;
    line-height: 1.4;
    font-size: 11px;
    color: #c0a8f8;
    background: rgba(181, 154, 245, 0.12);
    border: 1px solid rgba(181, 154, 245, 0.25);
    padding: 1px 7px;
    border-radius: 4px;
    max-width: 260px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .mobile-alias-sub {
    display: inline-block;
    font-size: 11px;
    color: #c0a8f8;
    background: rgba(181, 154, 245, 0.12);
    border: 1px solid rgba(181, 154, 245, 0.25);
    padding: 1px 6px;
    border-radius: 4px;
    margin-top: 3px;
    max-width: 220px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  @media (max-width: 540px) {
    .header-actions {
      flex-direction: column;
    }

    .btn-primary-add,
    .btn-secondary-sync {
      width: 100%;
      box-sizing: border-box;
    }

    .pagination-bar {
      flex-direction: column;
      align-items: center;
      gap: 12px;
    }

    .pagination-controls {
      justify-content: center;
      width: 100%;
    }
  }
</style>
