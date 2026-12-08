<script lang="ts">
  import {
    Link2,
    ExternalLink,
    Plus,
    Trash2,
    Search,
    X,
    Edit3,
    Copy,
    Check,
    BookOpen,
    Wrench,
    Globe,
    Languages,
    FileText
  } from '@lucide/svelte';
  import { enhance } from '$app/forms';
  import { sanitizeSafeHttpUrl } from '$lib/scan-deadlines';

  type SourceCategoryKey =
    | 'RAW_SOURCE'
    | 'TRANSLATION_REF'
    | 'DICTIONARY'
    | 'TOOL'
    | 'PRODUCTION_LINK'
    | 'OTHER';

  const SOURCE_CATEGORIES: Array<{ key: SourceCategoryKey; label: string; short: string }> = [
    { key: 'RAW_SOURCE', label: 'Fontes de Capítulos & Raws', short: 'Raws & Capítulos' },
    { key: 'TRANSLATION_REF', label: 'Referências para Traduções', short: 'Traduções' },
    { key: 'DICTIONARY', label: 'Dicionários & Consulta', short: 'Dicionários' },
    { key: 'TOOL', label: 'Ferramentas Externas', short: 'Ferramentas' },
    { key: 'PRODUCTION_LINK', label: 'Links Úteis de Produção', short: 'Links de Produção' },
    { key: 'OTHER', label: 'Outros Recursos', short: 'Outros' }
  ];

  const CATEGORY_TAG_RE = /^\[FONTE:([A-Z_]+)\]\s*/;

  let {
    references = [],
    works = [],
    team = [],
    scanId = '',
    isOwnerOrAdmin = false,
    isUploader = false
  }: {
    references?: any[];
    works?: any[];
    team?: any[];
    scanId?: string;
    isOwnerOrAdmin?: boolean;
    isUploader?: boolean;
  } = $props();

  let selectedWorkId = $state<string>('ALL');
  let selectedCategory = $state<'ALL' | SourceCategoryKey>('ALL');
  let searchQuery = $state('');
  let copiedRefId = $state<string | null>(null);

  let showModal = $state(false);
  let editingRef = $state<any>(null);
  let formWorkId = $state('');
  let formTitle = $state('');
  let formRefType = $state<'LINK' | 'TEXT' | 'NOTE'>('LINK');
  let formSourceCategory = $state<SourceCategoryKey>('RAW_SOURCE');
  let formContent = $state('');
  let formNotes = $state('');

  let canEdit = $derived(isOwnerOrAdmin || isUploader);

  function extractSourceMeta(ref: any): { category: SourceCategoryKey; cleanNotes: string } {
    const rawNotes = String(ref?.notes || '');
    const match = rawNotes.match(CATEGORY_TAG_RE);
    if (match) {
      const candidate = match[1] as SourceCategoryKey;
      const valid = SOURCE_CATEGORIES.some((c) => c.key === candidate);
      if (valid) {
        return {
          category: candidate,
          cleanNotes: rawNotes.replace(CATEGORY_TAG_RE, '').trim()
        };
      }
    }

    const haystack = `${ref?.title || ''} ${ref?.content || ''}`.toLowerCase();
    const refType = String(ref?.ref_type || 'LINK').toUpperCase();
    if (refType === 'LINK') {
      if (/(raw|naver|kakao|piccoma|ridi|webtoon|kuaikan|bilibili|syosetsu|alphapolis|mangaplus|lezhin|bomtoon)/.test(haystack)) {
        return { category: 'RAW_SOURCE', cleanNotes: rawNotes.trim() };
      }
      if (/(jisho|papago|deepl|dicion|dic|translate|kanji|hanja|wiktionary|michaelis|priberam)/.test(haystack)) {
        return { category: 'DICTIONARY', cleanNotes: rawNotes.trim() };
      }
      if (/(photoshop|psd|krita|clip|font|drive\.google|mega\.nz|dropbox|waifu|upscale|tool|ferramenta)/.test(haystack)) {
        return { category: 'TOOL', cleanNotes: rawNotes.trim() };
      }
      return { category: 'PRODUCTION_LINK', cleanNotes: rawNotes.trim() };
    }
    if (refType === 'TEXT') {
      return { category: 'TRANSLATION_REF', cleanNotes: rawNotes.trim() };
    }
    return { category: 'OTHER', cleanNotes: rawNotes.trim() };
  }

  function encodeNotesWithCategory(category: SourceCategoryKey, notesText: string): string {
    const clean = notesText.trim();
    return clean ? `[FONTE:${category}]\n${clean}` : `[FONTE:${category}]`;
  }

  function getCategoryLabel(key: SourceCategoryKey): string {
    return SOURCE_CATEGORIES.find((c) => c.key === key)?.label || 'Outros Recursos';
  }

  function resolveCreatorName(userId?: string | null): string | null {
    if (!userId || !Array.isArray(team)) return null;
    const m = team.find((t: any) => t.id === userId || t.user_id === userId);
    return m ? (m.display_name || m.username || null) : null;
  }

  let enrichedReferences = $derived(
    (references || []).map((ref: any) => {
      const meta = extractSourceMeta(ref);
      return {
        ...ref,
        sourceCategory: meta.category,
        cleanNotes: meta.cleanNotes
      };
    })
  );

  let categoryCounts = $derived.by(() => {
    const counts: Record<string, number> = { ALL: enrichedReferences.length };
    for (const c of SOURCE_CATEGORIES) counts[c.key] = 0;
    for (const r of enrichedReferences) {
      counts[r.sourceCategory] = (counts[r.sourceCategory] || 0) + 1;
    }
    return counts;
  });

  let filteredReferences = $derived(
    enrichedReferences.filter((ref: any) => {
      if (selectedWorkId !== 'ALL' && ref.work_id !== selectedWorkId) return false;
      if (selectedCategory !== 'ALL' && ref.sourceCategory !== selectedCategory) return false;
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        return (
          (ref.title || '').toLowerCase().includes(q) ||
          (ref.content || '').toLowerCase().includes(q) ||
          (ref.cleanNotes || '').toLowerCase().includes(q)
        );
      }
      return true;
    })
  );

  function openCreateModal() {
    editingRef = null;
    formWorkId = selectedWorkId !== 'ALL' ? selectedWorkId : (works[0]?.id || '');
    formTitle = '';
    formRefType = 'LINK';
    formSourceCategory = selectedCategory !== 'ALL' ? selectedCategory : 'RAW_SOURCE';
    formContent = '';
    formNotes = '';
    showModal = true;
  }

  function openEditModal(ref: any) {
    editingRef = ref;
    formWorkId = ref.work_id || works[0]?.id || '';
    formTitle = ref.title || '';
    formRefType = (['LINK', 'TEXT', 'NOTE'].includes(String(ref.ref_type || '').toUpperCase())
      ? String(ref.ref_type).toUpperCase()
      : 'LINK') as 'LINK' | 'TEXT' | 'NOTE';
    formSourceCategory = ref.sourceCategory || 'RAW_SOURCE';
    formContent = ref.content || '';
    formNotes = ref.cleanNotes || '';
    showModal = true;
  }

  function closeModal() {
    showModal = false;
    editingRef = null;
  }

  function dismissModalBackdrop(event: MouseEvent) {
    if (event.target === event.currentTarget) closeModal();
  }

  function closeModalOnEscape(event: KeyboardEvent) {
    if (event.key === 'Escape' && showModal) closeModal();
  }

  async function copyContent(refId: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      copiedRefId = refId;
      setTimeout(() => {
        if (copiedRefId === refId) copiedRefId = null;
      }, 1800);
    } catch {
      // ignore clipboard errors
    }
  }
</script>

<svelte:window onkeydown={closeModalOnEscape} />

<div class="sources-tab">
  <header class="tab-header">
    <div class="header-text">
      <div class="sources-badge">
        <Link2 size={14} />
        <span>FONTES & RECURSOS</span>
      </div>
      <h2 class="title">Fontes de Produção, Raws & Dicionários</h2>
      <p class="subtitle">
        Centralize fontes oficiais de capítulos/raws, dicionários, ferramentas externas e referências de tradução por obra.
      </p>
    </div>
    {#if canEdit}
      <button type="button" class="btn-primary" onclick={openCreateModal}>
        <Plus size={16} />
        <span>Nova Fonte</span>
      </button>
    {/if}
  </header>

  <!-- Category Pills -->
  <div class="category-pills-row">
    <button
      type="button"
      class="cat-pill"
      class:active={selectedCategory === 'ALL'}
      onclick={() => (selectedCategory = 'ALL')}
    >
      Todas ({categoryCounts.ALL || 0})
    </button>
    {#each SOURCE_CATEGORIES as cat (cat.key)}
      <button
        type="button"
        class="cat-pill"
        class:active={selectedCategory === cat.key}
        onclick={() => (selectedCategory = cat.key)}
      >
        {cat.short} ({categoryCounts[cat.key] || 0})
      </button>
    {/each}
  </div>

  <!-- Search + Work Filter -->
  <div class="filter-bar">
    <div class="search-box">
      <Search size={16} class="search-icon" />
      <input
        type="text"
        placeholder="Buscar fontes, links, dicionários ou observações..."
        bind:value={searchQuery}
        class="search-input"
      />
      {#if searchQuery}
        <button type="button" class="clear-search" aria-label="Limpar busca" onclick={() => (searchQuery = '')}>
          <X size={14} />
        </button>
      {/if}
    </div>

    <select bind:value={selectedWorkId} class="filter-select" aria-label="Filtrar fontes por obra">
      <option value="ALL">Todas as Obras ({works.length})</option>
      {#each works as work (work.id)}
        <option value={work.id}>{work.title}</option>
      {/each}
    </select>
  </div>

  <!-- Sources List -->
  {#if filteredReferences.length === 0}
    <div class="empty-state">
      <Link2 size={44} class="empty-icon" />
      <h3>Nenhuma fonte cadastrada para este filtro</h3>
      <p>
        Cadastre links de raws (Naver, Kakao, Piccoma), dicionários técnicos, packs de fontes ou diretrizes de tradução por obra.
      </p>
      {#if canEdit}
        <button type="button" class="btn-secondary" onclick={openCreateModal}>
          <Plus size={16} />
          <span>Adicionar primeira fonte</span>
        </button>
      {/if}
    </div>
  {:else}
    <div class="refs-grid">
      {#each filteredReferences as ref (ref.id)}
        {@const work = works.find((w: any) => w.id === ref.work_id)}
        {@const creator = resolveCreatorName(ref.created_by)}
        <article class="ref-card">
          <div class="ref-header">
            <div class="badge-row">
              <span class="cat-badge {ref.sourceCategory.toLowerCase()}">
                {#if ref.sourceCategory === 'RAW_SOURCE'}
                  <Globe size={11} />
                {:else if ref.sourceCategory === 'TRANSLATION_REF'}
                  <Languages size={11} />
                {:else if ref.sourceCategory === 'DICTIONARY'}
                  <BookOpen size={11} />
                {:else if ref.sourceCategory === 'TOOL'}
                  <Wrench size={11} />
                {:else}
                  <FileText size={11} />
                {/if}
                <span>{getCategoryLabel(ref.sourceCategory)}</span>
              </span>
              {#if work}
                <span class="work-badge truncate">{work.title}</span>
              {/if}
            </div>

            {#if canEdit}
              <div class="ref-card-actions">
                <button
                  type="button"
                  class="btn-icon"
                  title="Editar fonte"
                  aria-label="Editar fonte"
                  onclick={() => openEditModal(ref)}
                >
                  <Edit3 size={14} />
                </button>
                <form
                  method="POST"
                  action="?/deleteReference"
                  use:enhance={() => async ({ update }) => { await update(); }}
                  onsubmit={(e) => {
                    if (!confirm('Excluir esta fonte permanentemente?')) e.preventDefault();
                  }}
                >
                  <input type="hidden" name="ref_id" value={ref.id} />
                  <button type="submit" class="btn-icon danger" title="Excluir fonte" aria-label="Excluir fonte">
                    <Trash2 size={14} />
                  </button>
                </form>
              </div>
            {/if}
          </div>

          <h4 class="ref-title">{ref.title}</h4>

          <div class="ref-body">
            {#if ref.ref_type === 'LINK'}
              {@const safeHref = sanitizeSafeHttpUrl(ref.content)}
              {#if safeHref}
                <div class="link-row">
                  <a href={safeHref} target="_blank" rel="noopener noreferrer" class="link-target">
                    <ExternalLink size={14} />
                    <span class="link-url">{ref.content}</span>
                  </a>
                  <button
                    type="button"
                    class="btn-copy-url"
                    title="Copiar link"
                    onclick={() => copyContent(ref.id, ref.content)}
                  >
                    {#if copiedRefId === ref.id}
                      <Check size={13} />
                    {:else}
                      <Copy size={13} />
                    {/if}
                  </button>
                </div>
              {:else}
                <div class="text-content">{ref.content}</div>
              {/if}
            {:else}
              <div class="text-content">{ref.content}</div>
            {/if}

            {#if ref.cleanNotes}
              <p class="ref-notes">{ref.cleanNotes}</p>
            {/if}
          </div>

          <div class="ref-footer">
            <span class="type-chip">{ref.ref_type === 'LINK' ? 'Link Externo' : ref.ref_type === 'TEXT' ? 'Guia / Texto' : 'Nota'}</span>
            <span class="date">
              {creator ? `Por ${creator} • ` : ''}{new Date(ref.updated_at || ref.created_at).toLocaleDateString('pt-BR')}
            </span>
          </div>
        </article>
      {/each}
    </div>
  {/if}

  <!-- Create / Edit Modal -->
  {#if showModal}
    <div class="modal-backdrop" onclick={dismissModalBackdrop} role="presentation">
      <div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="source-dialog-title" tabindex="-1">
        <div class="modal-header">
          <h3 id="source-dialog-title">{editingRef ? 'Editar Fonte / Recurso' : 'Adicionar Fonte / Recurso'}</h3>
          <button type="button" class="btn-close" aria-label="Fechar editor de fonte" onclick={closeModal}>
            <X size={18} />
          </button>
        </div>

        <form
          method="POST"
          action={editingRef ? '?/updateReference' : '?/saveReference'}
          use:enhance={({ formData }) => {
            formData.set('notes', encodeNotesWithCategory(formSourceCategory, formNotes));
            return async ({ update, result }) => {
              await update();
              if (result.type === 'success') {
                closeModal();
              }
            };
          }}
          class="modal-form"
        >
          <input type="hidden" name="scan_id" value={scanId} />
          {#if editingRef}
            <input type="hidden" name="ref_id" value={editingRef.id} />
          {/if}

          <div class="form-group">
            <label for="src-work">Obra Relacionada *</label>
            <select id="src-work" name="work_id" bind:value={formWorkId} required class="input">
              {#each works as w (w.id)}
                <option value={w.id}>{w.title}</option>
              {/each}
            </select>
          </div>

          <div class="form-row">
            <div class="form-group flex-1">
              <label for="src-cat">Categoria da Fonte *</label>
              <select id="src-cat" bind:value={formSourceCategory} class="input">
                {#each SOURCE_CATEGORIES as cat (cat.key)}
                  <option value={cat.key}>{cat.label}</option>
                {/each}
              </select>
            </div>

            <div class="form-group">
              <label for="src-type">Formato</label>
              <select id="src-type" name="ref_type" bind:value={formRefType} class="input">
                <option value="LINK">Link Externo (URL)</option>
                <option value="TEXT">Texto / Guia</option>
                <option value="NOTE">Nota Rápida</option>
              </select>
            </div>
          </div>

          <div class="form-group">
            <label for="src-title">Título do Recurso *</label>
            <input
              id="src-title"
              type="text"
              name="title"
              bind:value={formTitle}
              placeholder="Ex: Raw Oficial Naver Series / Dicionário Hanja"
              required
              class="input"
            />
          </div>

          <div class="form-group">
            <label for="src-content">
              {formRefType === 'LINK' ? 'URL (https://...) *' : 'Conteúdo / Informações *'}
            </label>
            {#if formRefType === 'LINK'}
              <input
                id="src-content"
                type="url"
                name="content"
                bind:value={formContent}
                placeholder="https://series.naver.com/..."
                required
                class="input"
              />
            {:else}
              <textarea
                id="src-content"
                name="content"
                bind:value={formContent}
                rows="4"
                placeholder="Insira instruções, convenções de tradução ou credenciais não-sensíveis..."
                required
                class="input textarea"
              ></textarea>
            {/if}
          </div>

          <div class="form-group">
            <label for="src-notes">Observações para a Equipe (Opcional)</label>
            <textarea
              id="src-notes"
              bind:value={formNotes}
              rows="2"
              placeholder="Ex: Atualiza toda terça às 11h BRT; usar apenas para capítulos extras..."
              class="input textarea"
            ></textarea>
          </div>

          <div class="modal-actions">
            <button type="button" class="btn-secondary" onclick={closeModal}>Cancelar</button>
            <button type="submit" class="btn-primary">
              {editingRef ? 'Salvar Alterações' : 'Salvar Fonte'}
            </button>
          </div>
        </form>
      </div>
    </div>
  {/if}
</div>

<style>
  .sources-tab {
    display: flex;
    flex-direction: column;
    gap: 1.15rem;
    max-width: 100%;
    min-width: 0;
  }

  .tab-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 1rem;
    padding-bottom: 12px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.06);
  }

  .header-text {
    min-width: 0;
    flex: 1 1 300px;
  }

  .sources-badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    font-weight: 800;
    letter-spacing: 0.06em;
    color: #38bdf8;
    background: rgba(56, 189, 248, 0.12);
    border: 1px solid rgba(56, 189, 248, 0.28);
    padding: 3px 9px;
    border-radius: 6px;
    margin-bottom: 8px;
  }

  .title {
    font-size: 1.25rem;
    font-weight: 800;
    color: #f8fafc;
    margin: 0;
  }

  .subtitle {
    font-size: 0.86rem;
    color: #94a3b8;
    margin: 0.3rem 0 0;
    line-height: 1.45;
  }

  .btn-primary,
  .btn-secondary {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 8px 14px;
    border-radius: 8px;
    font-size: 0.84rem;
    font-weight: 600;
    cursor: pointer;
    border: 1px solid transparent;
    white-space: nowrap;
  }

  .btn-primary {
    background: #8b5cf6;
    color: #fff;
  }

  .btn-primary:hover { background: #7c3aed; }

  .btn-secondary {
    background: rgba(255, 255, 255, 0.05);
    border-color: rgba(255, 255, 255, 0.12);
    color: #e2e8f0;
  }

  .category-pills-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
  }

  .cat-pill {
    padding: 6px 12px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.08);
    background: rgba(255, 255, 255, 0.03);
    color: #94a3b8;
    font-size: 0.78rem;
    font-weight: 600;
    cursor: pointer;
  }

  .cat-pill.active {
    background: rgba(56, 189, 248, 0.18);
    border-color: rgba(56, 189, 248, 0.42);
    color: #bae6fd;
  }

  .filter-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.75rem;
    background: rgba(15, 23, 42, 0.6);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 0.75rem;
    padding: 0.75rem;
  }

  .search-box {
    display: flex;
    align-items: center;
    position: relative;
    flex: 1 1 220px;
    min-width: 0;
  }

  .search-box :global(.search-icon) {
    position: absolute;
    left: 0.75rem;
    color: var(--scan-text-muted, #94a3b8);
    pointer-events: none;
  }

  .search-input {
    width: 100%;
    box-sizing: border-box;
    padding: 0.5rem 2rem 0.5rem 2.25rem;
    background: rgba(0, 0, 0, 0.3);
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 0.5rem;
    color: #f1f5f9;
    font-size: 0.875rem;
    outline: none;
  }

  .search-input:focus { border-color: #8b5cf6; }

  .clear-search {
    position: absolute;
    right: 0.5rem;
    background: transparent;
    border: none;
    color: #94a3b8;
    cursor: pointer;
    display: flex;
    align-items: center;
  }

  .filter-select {
    padding: 0.5rem 0.75rem;
    background: #10121b;
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 0.5rem;
    color: #cbd5e1;
    font-size: 0.875rem;
    outline: none;
    max-width: 100%;
  }

  .refs-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(320px, 100%), 1fr));
    gap: 1rem;
  }

  .ref-card {
    background: #0d0f18;
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 12px;
    padding: 1rem;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    min-width: 0;
  }

  .ref-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 8px;
  }

  .badge-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    min-width: 0;
  }

  .cat-badge {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 0.7rem;
    font-weight: 700;
    padding: 3px 8px;
    border-radius: 6px;
    background: rgba(56, 189, 248, 0.14);
    color: #7dd3fc;
  }

  .cat-badge.translation_ref { background: rgba(139, 92, 246, 0.16); color: #c4b5fd; }
  .cat-badge.dictionary { background: rgba(16, 185, 129, 0.15); color: #34d399; }
  .cat-badge.tool { background: rgba(245, 158, 11, 0.15); color: #fbbf24; }
  .cat-badge.production_link { background: rgba(99, 102, 241, 0.16); color: #a5b4fc; }
  .cat-badge.other { background: rgba(148, 163, 184, 0.15); color: #cbd5e1; }

  .work-badge {
    font-size: 0.7rem;
    font-weight: 600;
    padding: 2px 7px;
    border-radius: 5px;
    background: rgba(255, 255, 255, 0.06);
    color: #cbd5e1;
    max-width: 170px;
  }

  .ref-card-actions {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
  }

  .btn-icon {
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.08);
    color: #94a3b8;
    border-radius: 6px;
    padding: 5px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
  }

  .btn-icon:hover { color: #f8fafc; }
  .btn-icon.danger:hover { color: #f87171; border-color: rgba(239, 68, 68, 0.35); }

  .ref-title {
    margin: 0;
    font-size: 0.98rem;
    font-weight: 700;
    color: #f8fafc;
    overflow-wrap: anywhere;
  }

  .ref-body {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
  }

  .link-row {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }

  .link-target {
    flex: 1;
    min-width: 0;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 7px 10px;
    border-radius: 8px;
    background: rgba(139, 92, 246, 0.1);
    border: 1px solid rgba(139, 92, 246, 0.28);
    color: #c4b5fd;
    font-size: 0.8rem;
    text-decoration: none;
  }

  .link-url {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .btn-copy-url {
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.1);
    color: #cbd5e1;
    border-radius: 8px;
    padding: 7px;
    cursor: pointer;
    flex-shrink: 0;
  }

  .text-content {
    font-size: 0.84rem;
    color: #cbd5e1;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    line-height: 1.5;
  }

  .ref-notes {
    margin: 0;
    font-size: 0.78rem;
    color: #94a3b8;
    background: rgba(255, 255, 255, 0.025);
    padding: 7px 10px;
    border-radius: 7px;
    overflow-wrap: anywhere;
  }

  .ref-footer {
    margin-top: auto;
    padding-top: 8px;
    border-top: 1px solid rgba(255, 255, 255, 0.05);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    font-size: 0.72rem;
    color: #94a3b8;
  }

  .type-chip {
    background: rgba(255, 255, 255, 0.05);
    padding: 2px 6px;
    border-radius: 4px;
    font-weight: 600;
  }

  .empty-state {
    background: #0d0f18;
    border: 1px dashed rgba(255, 255, 255, 0.12);
    border-radius: 12px;
    padding: 40px 20px;
    text-align: center;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
    color: #94a3b8;
  }

  .empty-state h3 { margin: 0; color: #f8fafc; font-size: 1rem; }
  .empty-state p { margin: 0; max-width: 480px; font-size: 0.84rem; }

  .modal-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.76);
    backdrop-filter: blur(4px);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
    z-index: 80;
  }

  .modal-card {
    background: #0e101a;
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 14px;
    width: 100%;
    max-width: 580px;
    max-height: 90dvh;
    overflow-y: auto;
    box-shadow: 0 24px 50px rgba(0, 0, 0, 0.65);
  }

  .modal-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 14px 18px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.07);
  }

  .modal-header h3 { margin: 0; font-size: 1rem; color: #f8fafc; }
  .btn-close { background: transparent; border: none; color: #94a3b8; cursor: pointer; }

  .modal-form {
    padding: 18px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .form-row {
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
  }

  .form-group {
    display: flex;
    flex-direction: column;
    gap: 6px;
    flex: 1 1 180px;
    min-width: 0;
  }

  .form-group.flex-1 { flex: 1.3 1 220px; }
  .form-group label { font-size: 0.78rem; font-weight: 600; color: #cbd5e1; }

  .input {
    width: 100%;
    box-sizing: border-box;
    background: #07080f;
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 8px;
    padding: 9px 11px;
    color: #f8fafc;
    font-size: 0.85rem;
    font-family: inherit;
    outline: none;
  }

  .input:focus { border-color: #8b5cf6; }

  .modal-actions {
    display: flex;
    justify-content: flex-end;
    gap: 10px;
    flex-wrap: wrap;
  }
</style>
