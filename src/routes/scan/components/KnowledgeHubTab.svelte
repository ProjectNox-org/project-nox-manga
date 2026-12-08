<script lang="ts">
  import {
    GraduationCap,
    BookOpen,
    BookA,
    Search,
    Plus,
    Edit3,
    Trash2,
    Lightbulb,
    FileText,
    Download,
    X,
    Bold,
    Italic,
    Heading,
    List,
    CheckSquare,
    Link,
    Minus,
    UploadCloud,
    Paperclip,
    AlertTriangle,
    ArrowLeft,
    Pin,
    Info,
    Sparkles
  } from '@lucide/svelte';
  import { enhance } from '$app/forms';
  import { invalidateAll } from '$app/navigation';
  import { sanitizeSafeHttpUrl } from '$lib/scan-deadlines';

  type KnowledgeSection = 'ALL' | 'tutoriais' | 'wiki' | 'glossario';

  let {
    tutorials = [],
    attachments = [],
    positions = [],
    wikiPages = [],
    glossary = [],
    works = [],
    scanName = 'Scan',
    scanId = '',
    isOwnerOrAdmin = false,
    canEditGlossary = false,
    initialSection = 'ALL',
    initialItemId = ''
  }: {
    tutorials?: any[];
    attachments?: any[];
    positions?: any[];
    wikiPages?: any[];
    glossary?: any[];
    works?: any[];
    scanName?: string;
    scanId?: string;
    isOwnerOrAdmin?: boolean;
    canEditGlossary?: boolean;
    initialSection?: 'ALL' | 'all' | 'tutoriais' | 'wiki' | 'glossario';
    initialItemId?: string;
  } = $props();

  function normalizeSection(s?: string): KnowledgeSection {
    const clean = (s || 'ALL').toLowerCase();
    if (clean === 'tutoriais') return 'tutoriais';
    if (clean === 'wiki') return 'wiki';
    if (clean === 'glossario') return 'glossario';
    return 'ALL';
  }

  let activeSection = $derived<KnowledgeSection>(normalizeSection(initialSection));
  let searchQuery = $state('');

  // ---------------------------------------------------------------------------
  // TUTORIAIS & TREINAMENTO STATE
  // ---------------------------------------------------------------------------
  const TUTORIAL_CATEGORIES = [
    'Tradução',
    'Revisão',
    'Clean / Redraw',
    'Typeset',
    'QC',
    'Upload',
    'Ferramentas',
    'Regras',
    'Geral'
  ];

  let selectedTutorialCategory = $state<string>('ALL');
  let activeTutorial = $state<any>(tutorials[0] || null);
  let mobileTutorialReaderOpen = $state(false);

  let showTutorialModal = $state(false);
  let showTutorialDiscardConfirm = $state(false);
  let deleteTutorialModal = $state<any>(null);
  let editTutorialId = $state<string | null>(null);
  let tutorialTitle = $state('');
  let tutorialCategory = $state('Tradução');
  let tutorialContent = $state('');
  let tutorialStatus = $state<'PUBLISHED' | 'DRAFT' | 'ARCHIVED'>('PUBLISHED');
  let tutorialPositionId = $state('');
  let initialDraftTitle = $state('');
  let initialDraftCategory = $state('Tradução');
  let initialDraftContent = $state('');
  let initialDraftStatus = $state<'PUBLISHED' | 'DRAFT' | 'ARCHIVED'>('PUBLISHED');
  let initialDraftPositionId = $state('');
  let tutorialEditorTextarea = $state<HTMLTextAreaElement | null>(null);

  let isTutorialDraftDirty = $derived(
    showTutorialModal &&
      (tutorialTitle !== initialDraftTitle ||
        tutorialCategory !== initialDraftCategory ||
        tutorialContent !== initialDraftContent ||
        tutorialStatus !== initialDraftStatus ||
        tutorialPositionId !== initialDraftPositionId)
  );

  let isUploadingAttachment = $state(false);
  let isDraggingFile = $state(false);
  let uploadError = $state('');

  let filteredTutorials = $derived(
    tutorials.filter((t: any) => {
      if (selectedTutorialCategory !== 'ALL' && t.category !== selectedTutorialCategory) return false;
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        return (
          (t.title || '').toLowerCase().includes(q) ||
          (t.content || '').toLowerCase().includes(q) ||
          (t.category || '').toLowerCase().includes(q)
        );
      }
      return true;
    })
  );

  let activeTutorialAttachments = $derived(
    attachments.filter(
      (a: any) => a.context_type === 'TUTORIAL' && a.context_id === activeTutorial?.id
    )
  );

  $effect(() => {
    if (filteredTutorials.length > 0 && (!activeTutorial || !filteredTutorials.some((t: any) => t.id === activeTutorial.id))) {
      activeTutorial = filteredTutorials[0];
    }
  });

  // ---------------------------------------------------------------------------
  // WIKI & DOCUMENTAÇÃO STATE
  // ---------------------------------------------------------------------------
  let wikiCategoryFilter = $state('ALL');
  let selectedWikiPage = $state<any>(wikiPages[0] || null);
  let mobileWikiReaderOpen = $state(false);
  let showWikiModal = $state(false);
  let editingWikiPage = $state<any>(null);
  let wikiTitle = $state('');
  let wikiCategory = $state('Geral');
  let wikiContent = $state('');
  let wikiPinned = $state(false);

  let wikiCategories = $derived([
    ...new Set(wikiPages.map((p: any) => p.category).filter(Boolean))
  ]);

  let filteredWikiPages = $derived(
    wikiPages.filter((p: any) => {
      if (wikiCategoryFilter !== 'ALL' && p.category !== wikiCategoryFilter) return false;
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        return (
          (p.title || '').toLowerCase().includes(q) ||
          (p.content || '').toLowerCase().includes(q) ||
          (p.category || '').toLowerCase().includes(q)
        );
      }
      return true;
    })
  );

  $effect(() => {
    if (filteredWikiPages.length === 0) {
      mobileWikiReaderOpen = false;
      return;
    }
    if (!selectedWikiPage || !filteredWikiPages.some((p: any) => p.id === selectedWikiPage.id)) {
      selectedWikiPage = filteredWikiPages[0];
    }
  });

  // ---------------------------------------------------------------------------
  // GLOSSÁRIO TÉCNICO STATE
  // ---------------------------------------------------------------------------
  const GLOSSARY_CATEGORIES = ['Personagem', 'Local', 'Habilidade', 'Título', 'Geral', 'Outro'];
  let selectedWorkId = $state<string>('ALL');
  let glossaryCategoryFilter = $state<string>('ALL');
  let showGlossaryModal = $state(false);
  let editingGlossaryEntry = $state<any>(null);
  let formWorkId = $state('');
  let formSourceTerm = $state('');
  let formPreferredTranslation = $state('');
  let formGlossaryCategory = $state('Personagem');
  let formGlossaryNotes = $state('');

  let canManageGlossary = $derived(isOwnerOrAdmin || canEditGlossary);

  let filteredGlossary = $derived(
    glossary.filter((item: any) => {
      if (selectedWorkId !== 'ALL' && item.work_id !== selectedWorkId) return false;
      if (glossaryCategoryFilter !== 'ALL' && item.category !== glossaryCategoryFilter) return false;
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        return (
          (item.source_term || '').toLowerCase().includes(q) ||
          (item.preferred_translation || '').toLowerCase().includes(q) ||
          (item.notes && item.notes.toLowerCase().includes(q))
        );
      }
      return true;
    })
  );

  // Sync deep-linked item from Command Palette / URL
  $effect(() => {
    if (!initialItemId) return;
    const tut = tutorials.find((t: any) => t.id === initialItemId);
    if (tut) {
      activeSection = 'tutoriais';
      activeTutorial = tut;
      mobileTutorialReaderOpen = true;
      return;
    }
    const wp = wikiPages.find((p: any) => p.id === initialItemId);
    if (wp) {
      activeSection = 'wiki';
      selectedWikiPage = wp;
      mobileWikiReaderOpen = true;
    }
  });

  // ---------------------------------------------------------------------------
  // HANDLERS: TUTORIAIS
  // ---------------------------------------------------------------------------
  function openCreateTutorial() {
    editTutorialId = null;
    tutorialTitle = '';
    tutorialCategory = 'Tradução';
    tutorialContent = '';
    tutorialStatus = 'PUBLISHED';
    tutorialPositionId = '';
    initialDraftTitle = '';
    initialDraftCategory = 'Tradução';
    initialDraftContent = '';
    initialDraftStatus = 'PUBLISHED';
    initialDraftPositionId = '';
    showTutorialDiscardConfirm = false;
    showTutorialModal = true;
  }

  function openEditTutorial(tut: any) {
    editTutorialId = tut.id;
    tutorialTitle = tut.title;
    tutorialCategory = tut.category || 'Geral';
    tutorialContent = tut.content;
    tutorialStatus = tut.status || (tut.is_published === false ? 'DRAFT' : 'PUBLISHED');
    tutorialPositionId = tut.target_position_id || '';
    initialDraftTitle = tutorialTitle;
    initialDraftCategory = tutorialCategory;
    initialDraftContent = tutorialContent;
    initialDraftStatus = tutorialStatus;
    initialDraftPositionId = tutorialPositionId;
    showTutorialDiscardConfirm = false;
    showTutorialModal = true;
  }

  function requestCloseTutorialModal() {
    if (isTutorialDraftDirty) {
      showTutorialDiscardConfirm = true;
      return;
    }
    showTutorialDiscardConfirm = false;
    showTutorialModal = false;
  }

  function confirmDiscardTutorialDraft() {
    showTutorialDiscardConfirm = false;
    showTutorialModal = false;
  }

  function handleWindowBeforeUnload(event: BeforeUnloadEvent) {
    if (showTutorialModal && isTutorialDraftDirty) {
      event.preventDefault();
      event.returnValue = '';
    }
  }

  function insertFormat(prefix: string, suffix: string = '', defaultText: string = 'texto') {
    if (!tutorialEditorTextarea) {
      tutorialContent += `${prefix}${defaultText}${suffix}`;
      return;
    }
    const start = tutorialEditorTextarea.selectionStart;
    const end = tutorialEditorTextarea.selectionEnd;
    const selected = tutorialContent.substring(start, end) || defaultText;
    tutorialContent =
      tutorialContent.substring(0, start) +
      prefix +
      selected +
      suffix +
      tutorialContent.substring(end);
    setTimeout(() => {
      if (tutorialEditorTextarea) {
        tutorialEditorTextarea.focus();
        tutorialEditorTextarea.setSelectionRange(
          start + prefix.length,
          start + prefix.length + selected.length
        );
      }
    }, 10);
  }

  async function handleTutorialFileUpload(file: File) {
    if (!activeTutorial?.id || !scanId) return;
    isUploadingAttachment = true;
    uploadError = '';
    try {
      const formData = new FormData();
      formData.append('scan_id', scanId);
      formData.append('context_type', 'TUTORIAL');
      formData.append('context_id', activeTutorial.id);
      formData.append('file', file);

      const res = await fetch('/api/scan/attachments/upload', {
        method: 'POST',
        headers: { Accept: 'application/json' },
        body: formData
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || data.error) {
        throw new Error(data?.error || 'Falha no envio do anexo');
      }
      await invalidateAll();
    } catch (err: any) {
      uploadError = err.message || 'Erro ao enviar anexo';
    } finally {
      isUploadingAttachment = false;
    }
  }

  function handleFileInputChange(e: Event) {
    const input = e.target as HTMLInputElement;
    const files = input.files;
    if (!files || files.length === 0) return;
    for (let i = 0; i < files.length; i++) {
      handleTutorialFileUpload(files[i]);
    }
    input.value = '';
  }

  function handleDrop(e: DragEvent) {
    e.preventDefault();
    isDraggingFile = false;
    const files = e.dataTransfer?.files;
    if (!files || files.length === 0) return;
    for (let i = 0; i < files.length; i++) {
      handleTutorialFileUpload(files[i]);
    }
  }

  function formatBytes(bytes: number): string {
    if (!bytes || bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  }

  // ---------------------------------------------------------------------------
  // HANDLERS: WIKI & GLOSSÁRIO
  // ---------------------------------------------------------------------------
  function openCreateWiki() {
    editingWikiPage = null;
    wikiTitle = '';
    wikiCategory = 'Geral';
    wikiContent = '';
    wikiPinned = false;
    showWikiModal = true;
  }

  function openEditWiki(page: any) {
    editingWikiPage = page;
    wikiTitle = page.title;
    wikiCategory = page.category || 'Geral';
    wikiContent = page.content;
    wikiPinned = Boolean(page.is_pinned);
    showWikiModal = true;
  }

  function openCreateGlossary() {
    editingGlossaryEntry = null;
    formWorkId = selectedWorkId !== 'ALL' ? selectedWorkId : (works[0]?.id || '');
    formSourceTerm = '';
    formPreferredTranslation = '';
    formGlossaryCategory = 'Personagem';
    formGlossaryNotes = '';
    showGlossaryModal = true;
  }

  function openEditGlossary(entry: any) {
    editingGlossaryEntry = entry;
    formWorkId = entry.work_id;
    formSourceTerm = entry.source_term;
    formPreferredTranslation = entry.preferred_translation;
    formGlossaryCategory = entry.category || 'Personagem';
    formGlossaryNotes = entry.notes || '';
    showGlossaryModal = true;
  }

  function closeOpenModalsOnEscape(event: KeyboardEvent) {
    if (event.key !== 'Escape') return;
    if (showWikiModal) showWikiModal = false;
    if (showGlossaryModal) {
      showGlossaryModal = false;
      editingGlossaryEntry = null;
    }
    if (deleteTutorialModal) deleteTutorialModal = null;
  }

  // ---------------------------------------------------------------------------
  // MARKDOWN RENDERER (SAFE INLINE TOKENS)
  // ---------------------------------------------------------------------------
  function parseMarkdownBlocks(raw: string): Array<{ type: string; content: string; items?: string[]; checkItems?: Array<{ checked: boolean; text: string }> }> {
    if (!raw) return [];
    const normalized = raw
      .replace(/\\r\\n/g, '\n')
      .replace(/\\n/g, '\n')
      .replace(/\r\n/g, '\n');
    const rawBlocks = normalized.split(/\n\s*\n/);
    const result: Array<{ type: string; content: string; items?: string[]; checkItems?: Array<{ checked: boolean; text: string }> }> = [];

    for (const block of rawBlocks) {
      const trimmed = block.trim();
      if (!trimmed) continue;

      if (trimmed.startsWith('# ')) {
        result.push({ type: 'h1', content: trimmed.replace(/^#\s+/, '') });
      } else if (trimmed.startsWith('## ')) {
        result.push({ type: 'h2', content: trimmed.replace(/^##\s+/, '') });
      } else if (trimmed.startsWith('### ')) {
        result.push({ type: 'h3', content: trimmed.replace(/^###\s+/, '') });
      } else if (trimmed.startsWith('> ')) {
        result.push({ type: 'callout', content: trimmed.replace(/^>\s+/, '') });
      } else if (trimmed.startsWith('- ') || trimmed.startsWith('* ')) {
        const lines = trimmed.split('\n').map((l) => l.replace(/^[-*]\s+/, '').trim()).filter(Boolean);
        const allChecklist = lines.length > 0 && lines.every((l) => /^\[([ xX])\]\s+/.test(l));
        if (allChecklist) {
          result.push({
            type: 'checklist',
            content: '',
            checkItems: lines.map((l) => {
              const m = l.match(/^\[([ xX])\]\s+(.*)$/);
              return { checked: Boolean(m && m[1].toLowerCase() === 'x'), text: m ? m[2] : l };
            })
          });
        } else {
          result.push({ type: 'ul', content: '', items: lines });
        }
      } else {
        result.push({ type: 'p', content: trimmed });
      }
    }
    return result;
  }

  type InlineToken =
    | { type: 'text' | 'strong' | 'em'; value: string }
    | { type: 'link'; value: string; href: string };

  function parseInlineTokens(text: string): InlineToken[] {
    if (!text) return [];
    const tokens: InlineToken[] = [];
    const pattern = /\*\*([^*]+)\*\*|\*([^*]+)\*|\[([^\]]+)\]\(([^)]+)\)/g;
    let cursor = 0;
    for (const match of text.matchAll(pattern)) {
      const idx = match.index ?? 0;
      if (idx > cursor) {
        tokens.push({ type: 'text', value: text.slice(cursor, idx) });
      }
      if (match[1] !== undefined) {
        tokens.push({ type: 'strong', value: match[1] });
      } else if (match[2] !== undefined) {
        tokens.push({ type: 'em', value: match[2] });
      } else if (match[3] !== undefined && match[4] !== undefined) {
        const safe = sanitizeSafeHttpUrl(match[4]);
        if (safe) {
          tokens.push({ type: 'link', value: match[3], href: safe });
        } else {
          tokens.push({ type: 'text', value: match[3] });
        }
      }
      cursor = idx + match[0].length;
    }
    if (cursor < text.length) {
      tokens.push({ type: 'text', value: text.slice(cursor) });
    }
    return tokens;
  }
</script>

<svelte:window onkeydown={closeOpenModalsOnEscape} onbeforeunload={handleWindowBeforeUnload} />

{#snippet inlineContent(text: string)}
  {#each parseInlineTokens(text) as tok, tokIdx (tokIdx)}
    {#if tok.type === 'strong'}
      <strong>{tok.value}</strong>
    {:else if tok.type === 'em'}
      <em>{tok.value}</em>
    {:else if tok.type === 'link'}
      <a href={tok.href} target="_blank" rel="noopener noreferrer" class="doc-link">{tok.value}</a>
    {:else}
      {tok.value}
    {/if}
  {/each}
{/snippet}

<div class="knowledge-hub-root">
  <!-- Unified Header -->
  <header class="hub-header-bar">
    <div class="hub-title-group">
      <div class="hub-badge">
        <GraduationCap size={15} />
        <span>CENTRAL DE CONHECIMENTO</span>
      </div>
      <h2 class="hub-title">Base Técnica, Tutoriais & Glossário da {scanName}</h2>
      <p class="hub-subtitle">
        Treinamentos por função, documentação interna (Wiki) e terminologia padronizada por obra em um só lugar.
      </p>
    </div>

    <div class="hub-create-actions">
      {#if isOwnerOrAdmin}
        <button type="button" class="btn-primary-hub" onclick={openCreateTutorial}>
          <Plus size={15} />
          <span>Novo Tutorial</span>
        </button>
        <button type="button" class="btn-secondary-hub" onclick={openCreateWiki}>
          <Plus size={15} />
          <span>Novo Artigo Wiki</span>
        </button>
      {/if}
      {#if canManageGlossary}
        <button type="button" class="btn-secondary-hub" onclick={openCreateGlossary}>
          <Plus size={15} />
          <span>Novo Termo</span>
        </button>
      {/if}
    </div>
  </header>

  <!-- Unified Search + Section Switcher -->
  <div class="hub-toolbar">
    <div class="hub-search-box">
      <Search size={15} class="search-icon" />
      <input
        type="text"
        bind:value={searchQuery}
        placeholder="Buscar em tutoriais, documentação Wiki e glossário..."
        class="hub-search-input"
      />
      {#if searchQuery}
        <button type="button" class="btn-clear-search" aria-label="Limpar busca" onclick={() => (searchQuery = '')}>
          <X size={14} />
        </button>
      {/if}
    </div>

    <div class="hub-section-tabs" role="tablist" aria-label="Seções da Central de Conhecimento">
      <button
        type="button"
        role="tab"
        aria-selected={activeSection === 'ALL'}
        class="section-pill"
        class:active={activeSection === 'ALL'}
        onclick={() => (activeSection = 'ALL')}
      >
        <Sparkles size={14} />
        <span>Todos ({tutorials.length + wikiPages.length + glossary.length})</span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeSection === 'tutoriais'}
        class="section-pill"
        class:active={activeSection === 'tutoriais'}
        onclick={() => (activeSection = 'tutoriais')}
      >
        <GraduationCap size={14} />
        <span>Tutoriais & Treinamento ({tutorials.length})</span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeSection === 'wiki'}
        class="section-pill"
        class:active={activeSection === 'wiki'}
        onclick={() => (activeSection = 'wiki')}
      >
        <FileText size={14} />
        <span>Documentação & Wiki ({wikiPages.length})</span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeSection === 'glossario'}
        class="section-pill"
        class:active={activeSection === 'glossario'}
        onclick={() => (activeSection = 'glossario')}
      >
        <BookA size={14} />
        <span>Glossário Técnico ({glossary.length})</span>
      </button>
    </div>
  </div>

  <!-- VIEW 1: TODOS (UNIFIED OVERVIEW + SEARCH) -->
  {#if activeSection === 'ALL'}
    <div class="hub-overview-grid">
      <!-- Tutoriais Column/Card -->
      <section class="overview-panel">
        <header class="overview-panel-head">
          <div class="panel-title-wrap">
            <GraduationCap size={17} class="text-amber-400" />
            <h3>Tutoriais & Treinamento</h3>
            <span class="panel-count">{filteredTutorials.length}</span>
          </div>
          <button type="button" class="btn-view-all" onclick={() => (activeSection = 'tutoriais')}>
            Abrir seção
          </button>
        </header>
        {#if filteredTutorials.length === 0}
          <p class="overview-empty">Nenhum tutorial encontrado{searchQuery ? ` para "${searchQuery}"` : ''}.</p>
        {:else}
          <div class="overview-items-list">
            {#each filteredTutorials.slice(0, 6) as tut (tut.id)}
              <button
                type="button"
                class="overview-item-btn"
                onclick={() => {
                  activeTutorial = tut;
                  mobileTutorialReaderOpen = true;
                  activeSection = 'tutoriais';
                }}
              >
                <div class="overview-item-top">
                  <span class="mini-tag gold">{tut.category || 'Geral'}</span>
                  {#if tut.status === 'DRAFT'}
                    <span class="mini-tag muted">Rascunho</span>
                  {/if}
                </div>
                <strong class="overview-item-title">{tut.title}</strong>
              </button>
            {/each}
          </div>
        {/if}
      </section>

      <!-- Wiki Column/Card -->
      <section class="overview-panel">
        <header class="overview-panel-head">
          <div class="panel-title-wrap">
            <FileText size={17} class="text-indigo-400" />
            <h3>Documentação & Guias (Wiki)</h3>
            <span class="panel-count">{filteredWikiPages.length}</span>
          </div>
          <button type="button" class="btn-view-all" onclick={() => (activeSection = 'wiki')}>
            Abrir seção
          </button>
        </header>
        {#if filteredWikiPages.length === 0}
          <p class="overview-empty">Nenhum artigo na Wiki encontrado{searchQuery ? ` para "${searchQuery}"` : ''}.</p>
        {:else}
          <div class="overview-items-list">
            {#each filteredWikiPages.slice(0, 6) as wp (wp.id)}
              <button
                type="button"
                class="overview-item-btn"
                onclick={() => {
                  selectedWikiPage = wp;
                  mobileWikiReaderOpen = true;
                  activeSection = 'wiki';
                }}
              >
                <div class="overview-item-top">
                  <span class="mini-tag indigo">{wp.category || 'Geral'}</span>
                  {#if wp.is_pinned}
                    <span class="mini-tag gold"><Pin size={10} /> Fixado</span>
                  {/if}
                </div>
                <strong class="overview-item-title">{wp.title}</strong>
              </button>
            {/each}
          </div>
        {/if}
      </section>

      <!-- Glossário Column/Card -->
      <section class="overview-panel">
        <header class="overview-panel-head">
          <div class="panel-title-wrap">
            <BookA size={17} class="text-emerald-400" />
            <h3>Glossário Técnico</h3>
            <span class="panel-count">{filteredGlossary.length}</span>
          </div>
          <button type="button" class="btn-view-all" onclick={() => (activeSection = 'glossario')}>
            Abrir seção
          </button>
        </header>
        {#if filteredGlossary.length === 0}
          <p class="overview-empty">Nenhum termo encontrado{searchQuery ? ` para "${searchQuery}"` : ''}.</p>
        {:else}
          <div class="overview-items-list">
            {#each filteredGlossary.slice(0, 6) as term (term.id)}
              {@const work = works.find((w: any) => w.id === term.work_id)}
              <button
                type="button"
                class="overview-item-btn"
                onclick={() => {
                  if (work) selectedWorkId = work.id;
                  activeSection = 'glossario';
                }}
              >
                <div class="overview-item-top">
                  <span class="mini-tag emerald">{term.category || 'Geral'}</span>
                  {#if work}
                    <span class="mini-tag muted truncate">{work.title}</span>
                  {/if}
                </div>
                <strong class="overview-item-title">{term.source_term} → {term.preferred_translation}</strong>
              </button>
            {/each}
          </div>
        {/if}
      </section>
    </div>

  <!-- VIEW 2: TUTORIAIS & TREINAMENTO -->
  {:else if activeSection === 'tutoriais'}
    <div class="category-pills-bar">
      <button
        type="button"
        class="cat-pill"
        class:active={selectedTutorialCategory === 'ALL'}
        onclick={() => (selectedTutorialCategory = 'ALL')}
      >
        Todos ({tutorials.length})
      </button>
      {#each TUTORIAL_CATEGORIES as cat (cat)}
        <button
          type="button"
          class="cat-pill"
          class:active={selectedTutorialCategory === cat}
          onclick={() => (selectedTutorialCategory = cat)}
        >
          {cat}
        </button>
      {/each}
    </div>

    <div class="split-reader-grid" class:mobile-reader-open={mobileTutorialReaderOpen}>
      <aside class="nav-list-card">
        <div class="nav-list-scroll">
          {#if filteredTutorials.length === 0}
            <p class="empty-nav-txt">Nenhum tutorial encontrado para este filtro.</p>
          {:else}
            {#each filteredTutorials as tut (tut.id)}
              <div
                role="button"
                tabindex="0"
                class="list-nav-item"
                class:active={activeTutorial?.id === tut.id}
                onclick={() => {
                  activeTutorial = tut;
                  mobileTutorialReaderOpen = true;
                }}
                onkeydown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    activeTutorial = tut;
                    mobileTutorialReaderOpen = true;
                  }
                }}
              >
                <div class="item-meta-row">
                  <span class="cat-badge">{tut.category || 'Geral'}</span>
                  {#if tut.status === 'DRAFT'}
                    <span class="status-badge draft">Rascunho</span>
                  {:else if tut.status === 'ARCHIVED'}
                    <span class="status-badge archived">Arquivado</span>
                  {/if}
                  {#if isOwnerOrAdmin}
                    <div class="item-tiny-actions" role="presentation" onclick={(e) => e.stopPropagation()}>
                      <button type="button" class="btn-icon-tiny" title="Editar tutorial" onclick={() => openEditTutorial(tut)}>
                        <Edit3 size={11} />
                      </button>
                      <button type="button" class="btn-icon-tiny delete" title="Excluir tutorial" onclick={() => (deleteTutorialModal = tut)}>
                        <Trash2 size={11} />
                      </button>
                    </div>
                  {/if}
                </div>
                <h4 class="item-nav-title">{tut.title}</h4>
              </div>
            {/each}
          {/if}
        </div>
      </aside>

      <main class="reader-pane-card">
        {#if !activeTutorial}
          <div class="empty-reader-state">
            <BookOpen size={40} class="empty-icon" />
            <p class="empty-title">Selecione um tutorial na lista</p>
            <p class="empty-sub">Manuais detalhados mantêm o padrão de produção da equipe.</p>
          </div>
        {:else}
          <article class="reader-article">
            <button type="button" class="btn-mobile-back" onclick={() => (mobileTutorialReaderOpen = false)}>
              <ArrowLeft size={15} />
              <span>Voltar para Tutoriais</span>
            </button>

            <header class="reader-article-header">
              <div class="reader-header-top">
                <div class="reader-tags">
                  <span class="cat-badge-lg">{activeTutorial.category || 'Geral'}</span>
                  {#if activeTutorial.status === 'DRAFT'}
                    <span class="status-badge-lg draft">Rascunho</span>
                  {:else if activeTutorial.status === 'ARCHIVED'}
                    <span class="status-badge-lg archived">Arquivado</span>
                  {:else}
                    <span class="status-badge-lg published">Publicado</span>
                  {/if}
                </div>
                <div class="reader-right-meta">
                  <span class="reader-date">
                    Atualizado em {new Date(activeTutorial.updated_at || activeTutorial.created_at).toLocaleDateString('pt-BR')}
                  </span>
                  {#if isOwnerOrAdmin}
                    <div class="reader-ctrl-btns">
                      <button type="button" class="btn-ctrl" onclick={() => openEditTutorial(activeTutorial)}>
                        <Edit3 size={13} />
                        <span>Editar</span>
                      </button>
                      <button type="button" class="btn-ctrl danger" onclick={() => (deleteTutorialModal = activeTutorial)}>
                        <Trash2 size={13} />
                        <span>Excluir</span>
                      </button>
                    </div>
                  {/if}
                </div>
              </div>
              <h1 class="reader-heading">{activeTutorial.title}</h1>
            </header>

            <div class="markdown-body">
              {#each parseMarkdownBlocks(activeTutorial.content) as block, blockIdx (blockIdx)}
                {#if block.type === 'h1' || block.type === 'h2'}
                  <h2 class="md-h2">{@render inlineContent(block.content)}</h2>
                {:else if block.type === 'h3'}
                  <h3 class="md-h3">{@render inlineContent(block.content)}</h3>
                {:else if block.type === 'checklist'}
                  <ul class="md-checklist">
                    {#each block.checkItems || [] as ck, itemIdx (`${blockIdx}:${itemIdx}`)}
                      <li class="md-check-item" class:is-checked={ck.checked}>
                        <span class="md-check-box" aria-hidden="true">{ck.checked ? '✓' : ''}</span>
                        <span>{@render inlineContent(ck.text)}</span>
                      </li>
                    {/each}
                  </ul>
                {:else if block.type === 'ul'}
                  <ul class="md-ul">
                    {#each block.items || [] as item, itemIdx (`${blockIdx}:${itemIdx}`)}
                      <li class="md-li">{@render inlineContent(item)}</li>
                    {/each}
                  </ul>
                {:else if block.type === 'callout'}
                  <blockquote class="md-callout">
                    <Lightbulb size={16} class="callout-icon" />
                    <div>{@render inlineContent(block.content)}</div>
                  </blockquote>
                {:else}
                  <p class="md-p">{@render inlineContent(block.content)}</p>
                {/if}
              {/each}
            </div>

            <!-- Tutorial Attachments -->
            <div class="tutorial-resources-section">
              <div class="resources-header">
                <div class="resources-title-row">
                  <Download size={16} class="text-indigo-400" />
                  <h4>Anexos & Arquivos Técnicos do Treinamento</h4>
                </div>
                <span class="resources-count">{activeTutorialAttachments.length} {activeTutorialAttachments.length === 1 ? 'Arquivo' : 'Arquivos'}</span>
              </div>

              {#if isOwnerOrAdmin}
                <div
                  class="attachment-dropzone"
                  class:dragging={isDraggingFile}
                  ondragover={(e) => { e.preventDefault(); isDraggingFile = true; }}
                  ondragleave={() => (isDraggingFile = false)}
                  ondrop={handleDrop}
                >
                  <UploadCloud size={22} class="text-indigo-400" />
                  <div class="dropzone-text">
                    <span class="dropzone-title">Arraste arquivos aqui ou clique para selecionar</span>
                    <span class="dropzone-sub">Suporta PDF, PNG, GIF, ZIP, PSD, KRA (máx 50MB)</span>
                  </div>
                  <label class="btn-ctrl cursor-pointer" class:disabled={isUploadingAttachment}>
                    <Paperclip size={13} />
                    <span>{isUploadingAttachment ? 'Enviando...' : 'Selecionar Arquivo'}</span>
                    <input
                      type="file"
                      class="hidden-file-input"
                      multiple
                      onchange={handleFileInputChange}
                      disabled={isUploadingAttachment}
                    />
                  </label>
                </div>
                {#if uploadError}
                  <span class="upload-err-msg">{uploadError}</span>
                {/if}
              {/if}

              <div class="resources-files-grid">
                {#if activeTutorialAttachments.length === 0}
                  <div class="empty-attachments-box">
                    <FileText size={24} />
                    <p>Nenhum anexo adicionado a este tutorial.</p>
                  </div>
                {:else}
                  {#each activeTutorialAttachments as att (att.id)}
                    <div class="resource-file-card">
                      <div class="file-icon-box"><FileText size={16} /></div>
                      <div class="file-info">
                        <span class="file-name truncate" title={att.original_filename}>{att.original_filename}</span>
                        <span class="file-size">{formatBytes(att.size)}</span>
                      </div>
                      <a
                        href="/api/scan/attachments/{att.id}?download=1"
                        class="btn-download-sm"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        <Download size={12} />
                        <span>Baixar</span>
                      </a>
                    </div>
                  {/each}
                {/if}
              </div>
            </div>
          </article>
        {/if}
      </main>
    </div>

  <!-- VIEW 3: DOCUMENTAÇÃO & GUIAS (WIKI) -->
  {:else if activeSection === 'wiki'}
    {#if wikiPages.length === 0}
      <div class="empty-hub-card">
        <BookOpen size={36} class="empty-icon" />
        <h3>Nenhum artigo na Wiki ainda</h3>
        <p>Centralize regras internas, fluxos de revisão e convenções de estilo para a equipe da Scan.</p>
        {#if isOwnerOrAdmin}
          <button type="button" class="btn-primary-hub" onclick={openCreateWiki}>
            <Plus size={15} />
            <span>Criar Primeiro Artigo</span>
          </button>
        {/if}
      </div>
    {:else}
      <div class="category-pills-bar">
        <button
          type="button"
          class="cat-pill"
          class:active={wikiCategoryFilter === 'ALL'}
          onclick={() => (wikiCategoryFilter = 'ALL')}
        >
          Todos ({wikiPages.length})
        </button>
        {#each wikiCategories as cat (cat)}
          <button
            type="button"
            class="cat-pill"
            class:active={wikiCategoryFilter === cat}
            onclick={() => (wikiCategoryFilter = cat)}
          >
            {cat}
          </button>
        {/each}
      </div>

      <div class="split-reader-grid" class:mobile-reader-open={mobileWikiReaderOpen}>
        <aside class="nav-list-card">
          <div class="nav-list-scroll">
            {#if filteredWikiPages.length === 0}
              <p class="empty-nav-txt">Nenhum artigo encontrado.</p>
            {:else}
              {#each filteredWikiPages as page (page.id)}
                <button
                  type="button"
                  class="wiki-nav-btn"
                  class:active={selectedWikiPage?.id === page.id}
                  onclick={() => {
                    selectedWikiPage = page;
                    mobileWikiReaderOpen = true;
                  }}
                >
                  {#if page.is_pinned}
                    <Pin size={12} class="text-amber-400" />
                  {:else}
                    <FileText size={12} />
                  {/if}
                  <span class="truncate wiki-nav-title">{page.title}</span>
                  <span class="cat-badge">{page.category || 'Geral'}</span>
                </button>
              {/each}
            {/if}
          </div>
        </aside>

        <main class="reader-pane-card">
          {#if selectedWikiPage}
            <article class="reader-article">
              <button type="button" class="btn-mobile-back" onclick={() => (mobileWikiReaderOpen = false)}>
                <ArrowLeft size={15} />
                <span>Voltar para Artigos</span>
              </button>

              <header class="reader-article-header">
                <div class="reader-header-top">
                  <div class="reader-tags">
                    <span class="cat-badge-lg">{selectedWikiPage.category || 'Geral'}</span>
                    {#if selectedWikiPage.is_pinned}
                      <span class="status-badge-lg draft"><Pin size={11} /> Fixado</span>
                    {/if}
                  </div>
                  <div class="reader-right-meta">
                    {#if selectedWikiPage.author?.username}
                      <span class="reader-date">Por @{selectedWikiPage.author.username}</span>
                    {/if}
                    <span class="reader-date">
                      Atualizado em {new Date(selectedWikiPage.updated_at || selectedWikiPage.created_at).toLocaleDateString('pt-BR')}
                    </span>
                    {#if isOwnerOrAdmin}
                      <div class="reader-ctrl-btns">
                        <button type="button" class="btn-ctrl" onclick={() => openEditWiki(selectedWikiPage)}>
                          <Edit3 size={13} />
                          <span>Editar</span>
                        </button>
                        <form method="POST" action="?/deleteWikiPage" use:enhance>
                          <input type="hidden" name="page_id" value={selectedWikiPage.id} />
                          <button
                            type="submit"
                            class="btn-ctrl danger"
                            onclick={(e) => {
                              if (!confirm('Remover este artigo permanentemente?')) e.preventDefault();
                            }}
                          >
                            <Trash2 size={13} />
                            <span>Excluir</span>
                          </button>
                        </form>
                      </div>
                    {/if}
                  </div>
                </div>
                <h1 class="reader-heading">{selectedWikiPage.title}</h1>
              </header>

              <div class="markdown-body">
                {#each parseMarkdownBlocks(selectedWikiPage.content) as block, blockIdx (blockIdx)}
                  {#if block.type === 'h1' || block.type === 'h2'}
                    <h2 class="md-h2">{@render inlineContent(block.content)}</h2>
                  {:else if block.type === 'h3'}
                    <h3 class="md-h3">{@render inlineContent(block.content)}</h3>
                  {:else if block.type === 'checklist'}
                    <ul class="md-checklist">
                      {#each block.checkItems || [] as ck, itemIdx (`w:${blockIdx}:${itemIdx}`)}
                        <li class="md-check-item" class:is-checked={ck.checked}>
                          <span class="md-check-box" aria-hidden="true">{ck.checked ? '✓' : ''}</span>
                          <span>{@render inlineContent(ck.text)}</span>
                        </li>
                      {/each}
                    </ul>
                  {:else if block.type === 'ul'}
                    <ul class="md-ul">
                      {#each block.items || [] as item, itemIdx (`w:${blockIdx}:${itemIdx}`)}
                        <li class="md-li">{@render inlineContent(item)}</li>
                      {/each}
                    </ul>
                  {:else if block.type === 'callout'}
                    <blockquote class="md-callout">
                      <Lightbulb size={16} class="callout-icon" />
                      <div>{@render inlineContent(block.content)}</div>
                    </blockquote>
                  {:else}
                    <p class="md-p">{@render inlineContent(block.content)}</p>
                  {/if}
                {/each}
              </div>
            </article>
          {:else}
            <div class="empty-reader-state">
              <BookOpen size={40} class="empty-icon" />
              <p class="empty-title">Selecione um artigo na lateral para ler.</p>
            </div>
          {/if}
        </main>
      </div>
    {/if}

  <!-- VIEW 4: GLOSSÁRIO TÉCNICO -->
  {:else if activeSection === 'glossario'}
    <div class="glossary-filters-row">
      <select bind:value={selectedWorkId} class="hub-select" aria-label="Filtrar glossário por obra">
        <option value="ALL">Todas as Obras ({works.length})</option>
        {#each works as work (work.id)}
          <option value={work.id}>{work.title}</option>
        {/each}
      </select>

      <select bind:value={glossaryCategoryFilter} class="hub-select" aria-label="Filtrar glossário por categoria">
        <option value="ALL">Todas as Categorias</option>
        {#each GLOSSARY_CATEGORIES as cat (cat)}
          <option value={cat}>{cat}</option>
        {/each}
      </select>
    </div>

    {#if filteredGlossary.length === 0}
      <div class="empty-hub-card">
        <BookA size={36} class="empty-icon" />
        <h3>Nenhum termo cadastrado</h3>
        <p>Crie termos no glossário para que a equipe mantenha nomes próprios e técnicas padronizadas por obra.</p>
        {#if canManageGlossary}
          <button type="button" class="btn-primary-hub" onclick={openCreateGlossary}>
            <Plus size={15} />
            <span>Adicionar Primeiro Termo</span>
          </button>
        {/if}
      </div>
    {:else}
      <div class="glossary-grid">
        {#each filteredGlossary as entry (entry.id)}
          {@const work = works.find((w: any) => w.id === entry.work_id)}
          <div class="term-card">
            <div class="term-card-top">
              <span class="cat-badge">{entry.category || 'Geral'}</span>
              {#if work}
                <span class="work-badge truncate">{work.title}</span>
              {/if}
              {#if canManageGlossary}
                <div class="term-actions">
                  <button type="button" class="btn-icon-tiny" title="Editar termo" onclick={() => openEditGlossary(entry)}>
                    <Edit3 size={13} />
                  </button>
                  <form
                    method="POST"
                    action="?/deleteGlossaryEntry"
                    use:enhance={() => async ({ update }) => { await update(); }}
                    onsubmit={(e) => {
                      if (!confirm('Excluir este termo do glossário?')) e.preventDefault();
                    }}
                  >
                    <input type="hidden" name="entry_id" value={entry.id} />
                    <button type="submit" class="btn-icon-tiny delete" title="Excluir termo">
                      <Trash2 size={13} />
                    </button>
                  </form>
                </div>
              {/if}
            </div>

            <div class="term-rows">
              <div class="term-row">
                <span class="term-lbl">Original / Raw:</span>
                <span class="term-val raw">{entry.source_term}</span>
              </div>
              <div class="term-row">
                <span class="term-lbl">Tradução Padrão:</span>
                <span class="term-val trans">{entry.preferred_translation}</span>
              </div>
            </div>

            {#if entry.notes}
              <div class="term-notes">
                <Info size={13} class="notes-icon" />
                <p>{entry.notes}</p>
              </div>
            {/if}
          </div>
        {/each}
      </div>
    {/if}
  {/if}
</div>

<!-- MODAL: CRIAR / EDITAR TUTORIAL -->
{#if showTutorialModal}
  <div class="modal-backdrop" onclick={requestCloseTutorialModal} role="presentation">
    <div class="modal-card-lg" role="dialog" aria-modal="true" onclick={(e) => e.stopPropagation()}>
      <div class="modal-header">
        <h3 class="modal-title">{editTutorialId ? 'Editar Tutorial' : 'Novo Guia de Treinamento'}</h3>
        <button type="button" class="btn-close-modal" onclick={requestCloseTutorialModal} aria-label="Fechar editor do tutorial">
          <X size={16} />
        </button>
      </div>

      <form
        method="POST"
        action="?/saveAcademyTutorial"
        use:enhance={() => {
          return async ({ update }) => {
            showTutorialModal = false;
            await update();
          };
        }}
        class="modal-form"
      >
        <input type="hidden" name="scan_id" value={scanId} />
        {#if editTutorialId}
          <input type="hidden" name="tutorialId" value={editTutorialId} />
        {/if}

        <div class="form-row-grid">
          <div class="form-group flex-2">
            <label for="kh-tut-title">Título do Guia *</label>
            <input
              id="kh-tut-title"
              type="text"
              name="title"
              required
              class="form-input"
              placeholder="ex: Padrão de Letreiramento de Balões"
              bind:value={tutorialTitle}
            />
          </div>

          <div class="form-group">
            <label for="kh-tut-cat">Categoria *</label>
            <select id="kh-tut-cat" name="category" class="form-select" bind:value={tutorialCategory}>
              {#each TUTORIAL_CATEGORIES as cat (cat)}
                <option value={cat}>{cat}</option>
              {/each}
            </select>
          </div>

          <div class="form-group">
            <label for="kh-tut-status">Status</label>
            <select id="kh-tut-status" name="status" class="form-select" bind:value={tutorialStatus}>
              <option value="PUBLISHED">Publicado</option>
              <option value="DRAFT">Rascunho</option>
              <option value="ARCHIVED">Arquivado</option>
            </select>
          </div>
        </div>

        {#if positions.length > 0}
          <div class="form-group">
            <label for="kh-tut-pos">Cargo Recomendado (Opcional)</label>
            <select id="kh-tut-pos" name="target_position_id" class="form-select" bind:value={tutorialPositionId}>
              <option value="">Geral (Todos os membros)</option>
              {#each positions as p (p.id)}
                <option value={p.id}>{p.name}</option>
              {/each}
            </select>
          </div>
        {/if}

        <div class="editor-toolbar-row">
          <button type="button" class="btn-tool-icon" title="Negrito" onclick={() => insertFormat('**', '**', 'negrito')}><Bold size={14} /></button>
          <button type="button" class="btn-tool-icon" title="Itálico" onclick={() => insertFormat('*', '*', 'itálico')}><Italic size={14} /></button>
          <button type="button" class="btn-tool-icon" title="Título H2" onclick={() => insertFormat('\n## ', '\n', 'Título da Seção')}><Heading size={14} /></button>
          <button type="button" class="btn-tool-icon" title="Lista" onclick={() => insertFormat('\n- ', '\n', 'Item da lista')}><List size={14} /></button>
          <button type="button" class="btn-tool-icon" title="Checklist" onclick={() => insertFormat('\n- [ ] ', '\n', 'Item de verificação')}><CheckSquare size={14} /></button>
          <button type="button" class="btn-tool-icon" title="Aviso / Callout" onclick={() => insertFormat('\n> 💡 ', '\n', 'Dica importante')}><Lightbulb size={14} /></button>
          <button type="button" class="btn-tool-icon" title="Link" onclick={() => insertFormat('[', '](https://...)', 'Nome do link')}><Link size={14} /></button>
          <button type="button" class="btn-tool-icon" title="Divisor" onclick={() => insertFormat('\n---\n', '')}><Minus size={14} /></button>
        </div>

        <div class="form-group">
          <label for="kh-tut-content">Conteúdo do Guia (Markdown) *</label>
          <textarea
            id="kh-tut-content"
            bind:this={tutorialEditorTextarea}
            name="content"
            rows={10}
            required
            class="form-textarea"
            bind:value={tutorialContent}
          ></textarea>
        </div>

        {#if showTutorialDiscardConfirm}
          <div class="warning-alert-box" role="alert">
            <AlertTriangle size={18} />
            <div style="flex:1">
              <strong>Alterações não salvas</strong>
              <p style="margin:0.2rem 0 0">Deseja descartar as alterações deste tutorial?</p>
            </div>
            <div style="display:flex;gap:0.5rem;flex-wrap:wrap">
              <button type="button" class="btn-ctrl" onclick={() => (showTutorialDiscardConfirm = false)}>Continuar</button>
              <button type="button" class="btn-ctrl danger" onclick={confirmDiscardTutorialDraft}>Descartar</button>
            </div>
          </div>
        {/if}

        <div class="modal-actions">
          <button type="button" class="btn-cancel" onclick={requestCloseTutorialModal}>Cancelar</button>
          <button type="submit" class="btn-submit" disabled={!tutorialTitle.trim() || !tutorialContent.trim()}>
            {editTutorialId ? 'Salvar Alterações' : 'Publicar Guia'}
          </button>
        </div>
      </form>
    </div>
  </div>
{/if}

<!-- MODAL: EXCLUIR TUTORIAL -->
{#if deleteTutorialModal}
  <div class="modal-backdrop" onclick={() => (deleteTutorialModal = null)} role="presentation">
    <div class="modal-card-sm" role="dialog" aria-modal="true" onclick={(e) => e.stopPropagation()}>
      <div class="modal-header">
        <h3 class="modal-title text-rose-400">Excluir Tutorial</h3>
        <button type="button" class="btn-close-modal" onclick={() => (deleteTutorialModal = null)}><X size={16} /></button>
      </div>
      <form
        method="POST"
        action="?/deleteAcademyTutorial"
        use:enhance={() => async ({ update }) => {
          deleteTutorialModal = null;
          await update();
        }}
        class="modal-form"
      >
        <input type="hidden" name="tutorial_id" value={deleteTutorialModal.id} />
        <input type="hidden" name="scan_id" value={scanId} />
        <div class="warning-alert-box">
          <AlertTriangle size={18} />
          <p>Excluir <strong>{deleteTutorialModal.title}</strong> e todos os seus anexos permanentemente?</p>
        </div>
        <div class="modal-actions">
          <button type="button" class="btn-cancel" onclick={() => (deleteTutorialModal = null)}>Cancelar</button>
          <button type="submit" class="btn-danger-submit">Excluir Definitivamente</button>
        </div>
      </form>
    </div>
  </div>
{/if}

<!-- MODAL: CRIAR / EDITAR ARTIGO WIKI -->
{#if showWikiModal}
  <div class="modal-backdrop" onclick={() => (showWikiModal = false)} role="presentation">
    <div class="modal-card-lg" role="dialog" aria-modal="true" onclick={(e) => e.stopPropagation()}>
      <div class="modal-header">
        <h3 class="modal-title">{editingWikiPage ? 'Editar Artigo da Wiki' : 'Novo Artigo da Wiki'}</h3>
        <button type="button" class="btn-close-modal" onclick={() => (showWikiModal = false)}><X size={16} /></button>
      </div>
      <form
        method="POST"
        action={editingWikiPage ? '?/updateWikiPage' : '?/createWikiPage'}
        use:enhance={() => async ({ result, update }) => {
          await update();
          if (result.type === 'success') showWikiModal = false;
        }}
        class="modal-form"
      >
        <input type="hidden" name="scan_id" value={scanId} />
        {#if editingWikiPage}
          <input type="hidden" name="page_id" value={editingWikiPage.id} />
        {/if}

        <div class="form-row-grid">
          <div class="form-group flex-2">
            <label for="kh-wiki-title">Título do Artigo *</label>
            <input id="kh-wiki-title" name="title" type="text" required bind:value={wikiTitle} placeholder="Ex: Padrão de Letreiramento" class="form-input" />
          </div>
          <div class="form-group">
            <label for="kh-wiki-cat">Categoria</label>
            <input id="kh-wiki-cat" name="category" type="text" bind:value={wikiCategory} placeholder="Ex: Guias, Edição..." class="form-input" />
          </div>
        </div>

        <div class="form-group">
          <label for="kh-wiki-content">Conteúdo do Artigo (Markdown) *</label>
          <textarea id="kh-wiki-content" name="content" rows={10} required bind:value={wikiContent} class="form-textarea"></textarea>
        </div>

        <label class="checkbox-label">
          <input type="checkbox" name="is_pinned" value="true" bind:checked={wikiPinned} />
          <span>Fixar no topo da Wiki para leitura prioritária</span>
        </label>

        <div class="modal-actions">
          <button type="button" class="btn-cancel" onclick={() => (showWikiModal = false)}>Cancelar</button>
          <button type="submit" class="btn-submit">{editingWikiPage ? 'Salvar Alterações' : 'Publicar Artigo'}</button>
        </div>
      </form>
    </div>
  </div>
{/if}

<!-- MODAL: CRIAR / EDITAR TERMO GLOSSÁRIO -->
{#if showGlossaryModal}
  <div class="modal-backdrop" onclick={() => (showGlossaryModal = false)} role="presentation">
    <div class="modal-card-sm" role="dialog" aria-modal="true" onclick={(e) => e.stopPropagation()}>
      <div class="modal-header">
        <h3 class="modal-title">{editingGlossaryEntry ? 'Editar Termo' : 'Novo Termo no Glossário'}</h3>
        <button type="button" class="btn-close-modal" onclick={() => (showGlossaryModal = false)}><X size={16} /></button>
      </div>
      <form
        method="POST"
        action="?/saveGlossaryEntry"
        use:enhance={() => async ({ result, update }) => {
          await update();
          if (result.type === 'success') {
            showGlossaryModal = false;
            editingGlossaryEntry = null;
          }
        }}
        class="modal-form"
      >
        <input type="hidden" name="scan_id" value={scanId} />
        {#if editingGlossaryEntry}
          <input type="hidden" name="entry_id" value={editingGlossaryEntry.id} />
        {/if}

        <div class="form-group">
          <label for="kh-g-work">Obra Relacionada *</label>
          <select id="kh-g-work" name="work_id" bind:value={formWorkId} required class="form-select">
            {#each works as w (w.id)}
              <option value={w.id}>{w.title}</option>
            {/each}
          </select>
        </div>

        <div class="form-row-grid">
          <div class="form-group flex-2">
            <label for="kh-g-raw">Termo Original *</label>
            <input id="kh-g-raw" type="text" name="source_term" bind:value={formSourceTerm} required class="form-input" placeholder="Ex: Kang Dae-geun" />
          </div>
          <div class="form-group">
            <label for="kh-g-cat">Categoria</label>
            <select id="kh-g-cat" name="category" bind:value={formGlossaryCategory} class="form-select">
              {#each GLOSSARY_CATEGORIES as cat (cat)}
                <option value={cat}>{cat}</option>
              {/each}
            </select>
          </div>
        </div>

        <div class="form-group">
          <label for="kh-g-trans">Tradução Padronizada PT-BR *</label>
          <input id="kh-g-trans" type="text" name="preferred_translation" bind:value={formPreferredTranslation} required class="form-input" />
        </div>

        <div class="form-group">
          <label for="kh-g-notes">Observações e Contexto</label>
          <textarea id="kh-g-notes" name="notes" bind:value={formGlossaryNotes} rows={3} class="form-textarea"></textarea>
        </div>

        <div class="modal-actions">
          <button type="button" class="btn-cancel" onclick={() => (showGlossaryModal = false)}>Cancelar</button>
          <button type="submit" class="btn-submit">{editingGlossaryEntry ? 'Salvar Alterações' : 'Cadastrar Termo'}</button>
        </div>
      </form>
    </div>
  </div>
{/if}

<style>
  .knowledge-hub-root {
    display: flex;
    flex-direction: column;
    gap: 16px;
    max-width: 100%;
    min-width: 0;
  }

  .hub-header-bar {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    flex-wrap: wrap;
    gap: 12px 16px;
    padding-bottom: 14px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.06);
  }

  .hub-title-group {
    min-width: 0;
    flex: 1 1 320px;
  }

  .hub-badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    font-weight: 800;
    letter-spacing: 0.06em;
    color: #fbbf24;
    background: rgba(245, 158, 11, 0.12);
    border: 1px solid rgba(245, 158, 11, 0.28);
    padding: 3px 9px;
    border-radius: 6px;
    margin-bottom: 8px;
  }

  .hub-title {
    margin: 0;
    font-size: 1.25rem;
    font-weight: 800;
    color: #f8fafc;
    overflow-wrap: anywhere;
  }

  .hub-subtitle {
    margin: 4px 0 0;
    font-size: 0.85rem;
    color: #94a3b8;
    line-height: 1.45;
  }

  .hub-create-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
  }

  .btn-primary-hub,
  .btn-secondary-hub {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 8px 13px;
    border-radius: 8px;
    font-size: 0.8rem;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
    border: 1px solid transparent;
  }

  .btn-primary-hub {
    background: #8b5cf6;
    color: #fff;
  }

  .btn-primary-hub:hover {
    background: #7c3aed;
  }

  .btn-secondary-hub {
    background: rgba(255, 255, 255, 0.04);
    border-color: rgba(255, 255, 255, 0.12);
    color: #e2e8f0;
  }

  .btn-secondary-hub:hover {
    background: rgba(255, 255, 255, 0.08);
  }

  .hub-toolbar {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .hub-search-box {
    position: relative;
    display: flex;
    align-items: center;
    width: 100%;
    min-width: 0;
  }

  .hub-search-box :global(.search-icon) {
    position: absolute;
    left: 12px;
    color: #94a3b8;
    pointer-events: none;
  }

  .hub-search-input {
    width: 100%;
    box-sizing: border-box;
    padding: 9px 34px 9px 36px;
    background: rgba(15, 23, 42, 0.72);
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 10px;
    color: #f8fafc;
    font-size: 0.875rem;
    outline: none;
  }

  .hub-search-input:focus {
    border-color: #8b5cf6;
  }

  .btn-clear-search {
    position: absolute;
    right: 10px;
    background: transparent;
    border: none;
    color: #94a3b8;
    cursor: pointer;
    display: flex;
    align-items: center;
    padding: 4px;
  }

  .hub-section-tabs {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
  }

  .section-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 7px 13px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.09);
    background: rgba(255, 255, 255, 0.03);
    color: #94a3b8;
    font-size: 0.8rem;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.14s;
  }

  .section-pill:hover {
    background: rgba(255, 255, 255, 0.07);
    color: #f1f5f9;
  }

  .section-pill.active {
    background: rgba(139, 92, 246, 0.2);
    border-color: rgba(139, 92, 246, 0.45);
    color: #ddd6fe;
  }

  /* Overview Grid */
  .hub-overview-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(280px, 100%), 1fr));
    gap: 14px;
  }

  .overview-panel {
    background: #0d0f18;
    border: 1px solid rgba(255, 255, 255, 0.07);
    border-radius: 12px;
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
  }

  .overview-panel-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }

  .panel-title-wrap {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }

  .panel-title-wrap h3 {
    margin: 0;
    font-size: 0.95rem;
    font-weight: 700;
    color: #f1f5f9;
  }

  .panel-count {
    font-size: 0.72rem;
    font-weight: 700;
    padding: 2px 7px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.06);
    color: #cbd5e1;
  }

  .btn-view-all {
    background: transparent;
    border: 1px solid rgba(139, 92, 246, 0.3);
    color: #c4b5fd;
    font-size: 0.74rem;
    font-weight: 600;
    padding: 4px 10px;
    border-radius: 6px;
    cursor: pointer;
    white-space: nowrap;
    flex-shrink: 0;
  }

  .btn-view-all:hover {
    background: rgba(139, 92, 246, 0.14);
  }

  .overview-items-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .overview-item-btn {
    text-align: left;
    background: rgba(255, 255, 255, 0.025);
    border: 1px solid rgba(255, 255, 255, 0.06);
    border-radius: 8px;
    padding: 10px 12px;
    cursor: pointer;
    display: flex;
    flex-direction: column;
    gap: 5px;
    min-width: 0;
  }

  .overview-item-btn:hover {
    background: rgba(255, 255, 255, 0.05);
    border-color: rgba(139, 92, 246, 0.3);
  }

  .overview-item-top {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    min-width: 0;
  }

  .overview-item-title {
    font-size: 0.84rem;
    color: #f8fafc;
    font-weight: 600;
    overflow-wrap: anywhere;
  }

  .mini-tag {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 0.68rem;
    font-weight: 700;
    padding: 2px 7px;
    border-radius: 4px;
  }

  .mini-tag.gold { background: rgba(245, 158, 11, 0.14); color: #fbbf24; }
  .mini-tag.indigo { background: rgba(99, 102, 241, 0.15); color: #a5b4fc; }
  .mini-tag.emerald { background: rgba(16, 185, 129, 0.14); color: #34d399; }
  .mini-tag.muted { background: rgba(255, 255, 255, 0.06); color: #94a3b8; max-width: 160px; }

  .overview-empty {
    font-size: 0.82rem;
    color: #94a3b8;
    margin: 6px 0;
  }

  /* Category Pills */
  .category-pills-bar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
  }

  .cat-pill {
    padding: 5px 11px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.08);
    background: rgba(255, 255, 255, 0.03);
    color: #94a3b8;
    font-size: 0.76rem;
    font-weight: 600;
    cursor: pointer;
  }

  .cat-pill.active {
    background: rgba(139, 92, 246, 0.2);
    border-color: rgba(139, 92, 246, 0.45);
    color: #ddd6fe;
  }

  /* Split Reader (Tutorials & Wiki) */
  .split-reader-grid {
    display: grid;
    grid-template-columns: 290px 1fr;
    gap: 16px;
    align-items: flex-start;
    min-width: 0;
  }

  .nav-list-card {
    background: #0d0f18;
    border: 1px solid rgba(255, 255, 255, 0.07);
    border-radius: 12px;
    padding: 10px;
    min-width: 0;
  }

  .nav-list-scroll {
    display: flex;
    flex-direction: column;
    gap: 6px;
    max-height: 68vh;
    overflow-y: auto;
  }

  .list-nav-item,
  .wiki-nav-btn {
    width: 100%;
    text-align: left;
    background: rgba(255, 255, 255, 0.02);
    border: 1px solid rgba(255, 255, 255, 0.05);
    border-radius: 8px;
    padding: 10px;
    cursor: pointer;
    color: #e2e8f0;
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
  }

  .wiki-nav-btn {
    flex-direction: row;
    align-items: center;
    gap: 8px;
  }

  .wiki-nav-title {
    flex: 1;
    min-width: 0;
    font-size: 0.82rem;
    font-weight: 600;
  }

  .list-nav-item:hover,
  .wiki-nav-btn:hover {
    background: rgba(255, 255, 255, 0.05);
  }

  .list-nav-item.active,
  .wiki-nav-btn.active {
    background: rgba(139, 92, 246, 0.14);
    border-color: rgba(139, 92, 246, 0.45);
  }

  .item-meta-row {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  .item-tiny-actions {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: 4px;
  }

  .btn-icon-tiny {
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.08);
    color: #94a3b8;
    border-radius: 5px;
    padding: 4px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
  }

  .btn-icon-tiny:hover { color: #f8fafc; }
  .btn-icon-tiny.delete:hover { color: #f87171; border-color: rgba(239, 68, 68, 0.4); }

  .item-nav-title {
    margin: 0;
    font-size: 0.84rem;
    font-weight: 600;
    color: #f8fafc;
    overflow-wrap: anywhere;
  }

  .cat-badge,
  .cat-badge-lg {
    font-size: 0.68rem;
    font-weight: 700;
    padding: 2px 7px;
    border-radius: 5px;
    background: rgba(139, 92, 246, 0.16);
    color: #c4b5fd;
    white-space: nowrap;
  }

  .status-badge,
  .status-badge-lg {
    font-size: 0.68rem;
    font-weight: 700;
    padding: 2px 7px;
    border-radius: 5px;
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }

  .status-badge.draft, .status-badge-lg.draft { background: rgba(245, 158, 11, 0.16); color: #fbbf24; }
  .status-badge.archived, .status-badge-lg.archived { background: rgba(148, 163, 184, 0.16); color: #94a3b8; }
  .status-badge-lg.published { background: rgba(16, 185, 129, 0.16); color: #34d399; }

  .reader-pane-card {
    background: #0d0f18;
    border: 1px solid rgba(255, 255, 255, 0.07);
    border-radius: 12px;
    padding: 20px;
    min-width: 0;
  }

  .btn-mobile-back {
    display: none;
    align-items: center;
    gap: 6px;
    padding: 7px 12px;
    margin-bottom: 14px;
    background: rgba(139, 92, 246, 0.14);
    border: 1px solid rgba(139, 92, 246, 0.3);
    border-radius: 8px;
    color: #ddd6fe;
    font-size: 0.8rem;
    font-weight: 600;
    cursor: pointer;
  }

  .reader-article-header {
    padding-bottom: 14px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.07);
    margin-bottom: 16px;
  }

  .reader-header-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 10px;
    margin-bottom: 10px;
  }

  .reader-tags,
  .reader-right-meta,
  .reader-ctrl-btns {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
  }

  .reader-date {
    font-size: 0.76rem;
    color: #94a3b8;
  }

  .reader-heading {
    margin: 0;
    font-size: 1.35rem;
    font-weight: 800;
    color: #f8fafc;
    overflow-wrap: anywhere;
  }

  .btn-ctrl {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 5px 10px;
    border-radius: 7px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(255, 255, 255, 0.04);
    color: #e2e8f0;
    font-size: 0.76rem;
    font-weight: 600;
    cursor: pointer;
  }

  .btn-ctrl.danger {
    border-color: rgba(239, 68, 68, 0.3);
    color: #fca5a5;
  }

  .markdown-body {
    display: flex;
    flex-direction: column;
    gap: 12px;
    color: #cbd5e1;
    font-size: 0.9rem;
    line-height: 1.65;
    overflow-wrap: anywhere;
  }

  .md-h2 { margin: 8px 0 2px; font-size: 1.1rem; font-weight: 700; color: #f8fafc; }
  .md-h3 { margin: 6px 0 2px; font-size: 0.98rem; font-weight: 700; color: #e2e8f0; }
  .md-p { margin: 0; white-space: pre-wrap; }
  .md-ul, .md-checklist { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 6px; }
  .md-checklist { list-style: none; padding-left: 0; }
  .md-check-item { display: flex; align-items: flex-start; gap: 8px; }
  .md-check-box {
    width: 16px; height: 16px; border-radius: 4px;
    border: 1px solid rgba(139, 92, 246, 0.45);
    display: inline-flex; align-items: center; justify-content: center;
    font-size: 11px; flex-shrink: 0; margin-top: 3px;
  }
  .md-check-item.is-checked .md-check-box { background: rgba(16, 185, 129, 0.2); border-color: #34d399; color: #34d399; }
  .md-callout {
    margin: 0;
    padding: 10px 14px;
    border-left: 3px solid #f59e0b;
    background: rgba(245, 158, 11, 0.08);
    border-radius: 0 8px 8px 0;
    display: flex;
    align-items: flex-start;
    gap: 10px;
  }
  .doc-link { color: #a78bfa; text-decoration: underline; }

  /* Tutorial Attachments */
  .tutorial-resources-section {
    margin-top: 22px;
    padding-top: 16px;
    border-top: 1px solid rgba(255, 255, 255, 0.07);
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .resources-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }

  .resources-title-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .resources-title-row h4 {
    margin: 0;
    font-size: 0.92rem;
    color: #f1f5f9;
  }

  .resources-count {
    font-size: 0.72rem;
    font-weight: 700;
    padding: 2px 8px;
    border-radius: 999px;
    background: rgba(99, 102, 241, 0.15);
    color: #a5b4fc;
  }

  .attachment-dropzone {
    border: 1.5px dashed rgba(255, 255, 255, 0.14);
    border-radius: 10px;
    padding: 14px;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    background: rgba(255, 255, 255, 0.02);
  }

  .attachment-dropzone.dragging {
    border-color: #8b5cf6;
    background: rgba(139, 92, 246, 0.08);
  }

  .dropzone-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    flex: 1 1 200px;
  }

  .dropzone-title { font-size: 0.8rem; font-weight: 600; color: #e2e8f0; }
  .dropzone-sub { font-size: 0.72rem; color: #94a3b8; }
  .hidden-file-input { display: none; }
  .upload-err-msg { font-size: 0.78rem; color: #fca5a5; }

  .resources-files-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(240px, 100%), 1fr));
    gap: 10px;
  }

  .resource-file-card {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.07);
    min-width: 0;
  }

  .file-icon-box {
    width: 32px;
    height: 32px;
    border-radius: 6px;
    background: rgba(139, 92, 246, 0.14);
    color: #c4b5fd;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }

  .file-info {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }

  .file-name { font-size: 0.78rem; font-weight: 600; color: #f1f5f9; }
  .file-size { font-size: 0.7rem; color: #94a3b8; }

  .btn-download-sm {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 5px 9px;
    border-radius: 6px;
    background: rgba(255, 255, 255, 0.06);
    color: #e2e8f0;
    font-size: 0.72rem;
    font-weight: 600;
    text-decoration: none;
    flex-shrink: 0;
  }

  .btn-download-sm:hover {
    background: #8b5cf6;
    color: #fff;
  }

  .empty-attachments-box {
    grid-column: 1 / -1;
    display: flex;
    align-items: center;
    gap: 10px;
    color: #94a3b8;
    font-size: 0.8rem;
    padding: 10px;
  }

  /* Glossary */
  .glossary-filters-row {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
  }

  .hub-select {
    padding: 8px 12px;
    background: #10121b;
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 8px;
    color: #e2e8f0;
    font-size: 0.84rem;
    outline: none;
    max-width: 100%;
  }

  .glossary-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(300px, 100%), 1fr));
    gap: 12px;
  }

  .term-card {
    background: #0d0f18;
    border: 1px solid rgba(255, 255, 255, 0.07);
    border-radius: 12px;
    padding: 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
  }

  .term-card-top {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  .work-badge {
    font-size: 0.7rem;
    font-weight: 600;
    padding: 2px 7px;
    border-radius: 5px;
    background: rgba(56, 189, 248, 0.14);
    color: #7dd3fc;
    max-width: 180px;
  }

  .term-actions {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: 4px;
  }

  .term-rows {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .term-row {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .term-lbl { font-size: 0.7rem; color: #94a3b8; }
  .term-val { font-size: 0.88rem; font-weight: 700; overflow-wrap: anywhere; }
  .term-val.raw { color: #cbd5e1; }
  .term-val.trans { color: #a78bfa; }

  .term-notes {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    font-size: 0.78rem;
    color: #94a3b8;
    background: rgba(255, 255, 255, 0.025);
    padding: 8px 10px;
    border-radius: 8px;
  }

  .term-notes p { margin: 0; overflow-wrap: anywhere; }

  /* Empty States */
  .empty-hub-card,
  .empty-reader-state {
    background: #0d0f18;
    border: 1px dashed rgba(255, 255, 255, 0.12);
    border-radius: 12px;
    padding: 36px 20px;
    text-align: center;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
    color: #94a3b8;
  }

  .empty-hub-card h3,
  .empty-title {
    margin: 0;
    color: #f8fafc;
    font-size: 1rem;
    font-weight: 700;
  }

  .empty-hub-card p,
  .empty-sub,
  .empty-nav-txt {
    margin: 0;
    font-size: 0.84rem;
    color: #94a3b8;
  }

  /* Modals */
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

  .modal-card-lg,
  .modal-card-sm {
    background: #0e101a;
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 14px;
    width: 100%;
    max-height: 90dvh;
    overflow-y: auto;
    box-shadow: 0 24px 50px rgba(0, 0, 0, 0.65);
  }

  .modal-card-lg { max-width: 720px; }
  .modal-card-sm { max-width: 520px; }

  .modal-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 14px 18px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.07);
  }

  .modal-title { margin: 0; font-size: 1rem; font-weight: 700; color: #f8fafc; }
  .btn-close-modal { background: transparent; border: none; color: #94a3b8; cursor: pointer; padding: 4px; }

  .modal-form {
    padding: 18px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .form-row-grid {
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
  }

  .form-group {
    display: flex;
    flex-direction: column;
    gap: 6px;
    flex: 1 1 150px;
    min-width: 0;
  }

  .form-group.flex-2 { flex: 2 1 240px; }
  .form-group label { font-size: 0.78rem; font-weight: 600; color: #cbd5e1; }

  .form-input,
  .form-select,
  .form-textarea {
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

  .form-input:focus,
  .form-select:focus,
  .form-textarea:focus {
    border-color: #8b5cf6;
  }

  .editor-toolbar-row {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    padding: 6px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 8px;
  }

  .btn-tool-icon {
    background: transparent;
    border: none;
    color: #cbd5e1;
    padding: 5px 7px;
    border-radius: 5px;
    cursor: pointer;
  }

  .btn-tool-icon:hover { background: rgba(255, 255, 255, 0.08); }

  .checkbox-label {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 0.82rem;
    color: #cbd5e1;
    cursor: pointer;
  }

  .warning-alert-box {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 12px;
    border-radius: 8px;
    background: rgba(245, 158, 11, 0.12);
    border: 1px solid rgba(245, 158, 11, 0.35);
    color: #fde68a;
    font-size: 0.8rem;
  }

  .modal-actions {
    display: flex;
    justify-content: flex-end;
    gap: 10px;
    flex-wrap: wrap;
  }

  .btn-cancel {
    background: transparent;
    border: 1px solid rgba(255, 255, 255, 0.12);
    color: #94a3b8;
    padding: 8px 14px;
    border-radius: 8px;
    cursor: pointer;
    font-size: 0.82rem;
  }

  .btn-submit,
  .btn-danger-submit {
    border: none;
    color: #fff;
    padding: 8px 16px;
    border-radius: 8px;
    font-size: 0.82rem;
    font-weight: 600;
    cursor: pointer;
  }

  .btn-submit { background: #8b5cf6; }
  .btn-submit:disabled { opacity: 0.5; cursor: not-allowed; }
  .btn-danger-submit { background: #dc2626; }

  @media (max-width: 860px) {
    .split-reader-grid {
      grid-template-columns: 1fr;
    }

    .split-reader-grid:not(.mobile-reader-open) .reader-pane-card {
      display: none;
    }

    .split-reader-grid.mobile-reader-open .nav-list-card {
      display: none;
    }

    .btn-mobile-back {
      display: inline-flex;
    }
  }
</style>
