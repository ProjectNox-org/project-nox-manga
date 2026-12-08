<script lang="ts">
  import {
    Search,
    BookOpen,
    FileText,
    CheckSquare,
    GraduationCap,
    Users,
    Hash,
    Layers,
    Link2,
    BookA,
    X,
    CornerDownLeft
  } from '@lucide/svelte';

  let {
    isOpen = false,
    works = [],
    chapters = [],
    tasks = [],
    tutorials = [],
    wikiPages = [],
    glossary = [],
    references = [],
    channels = [],
    team = [],
    onSelect = (_type: string, _id: string) => {},
    onClose = () => {}
  }: {
    isOpen?: boolean;
    works?: any[];
    chapters?: any[];
    tasks?: any[];
    tutorials?: any[];
    wikiPages?: any[];
    glossary?: any[];
    references?: any[];
    channels?: any[];
    team?: any[];
    onSelect?: (type: string, id: string) => void;
    onClose?: () => void;
  } = $props();

  let query = $state('');
  let selectedIndex = $state(0);

  let searchResults = $derived(() => {
    if (!query.trim()) {
      return [
        { type: 'action', id: 'tab-inbox', label: 'Abrir Inbox da Scan', icon: CheckSquare, cat: 'Navegação Rápida' },
        { type: 'action', id: 'tab-chat', label: 'Ir para Canais de Chat', icon: Hash, cat: 'Navegação Rápida' },
        { type: 'action', id: 'tab-pipeline', label: 'Ver Pipeline Editorial', icon: Layers, cat: 'Navegação Rápida' },
        { type: 'action', id: 'tab-conhecimento', label: 'Abrir Central de Conhecimento', icon: GraduationCap, cat: 'Navegação Rápida' },
        { type: 'action', id: 'tab-fontes', label: 'Abrir Fontes e Referências', icon: Link2, cat: 'Navegação Rápida' }
      ];
    }

    const q = query.toLowerCase();
    const results: Array<{ type: string; id: string; label: string; icon: any; cat: string }> = [];

    // Works
    for (const w of works) {
      if (w.title.toLowerCase().includes(q)) {
        results.push({ type: 'work', id: w.id, label: w.title, icon: BookOpen, cat: 'Obras da Scan' });
      }
    }

    // Chapters
    for (const c of chapters) {
      if (String(c.number).includes(q) || (c.title || '').toLowerCase().includes(q)) {
        results.push({ type: 'chapter', id: c.id, label: `Capítulo #${c.number} ${c.title ? `— ${c.title}` : ''}`, icon: FileText, cat: 'Capítulos' });
      }
    }

    // Tasks
    for (const t of tasks) {
      if (t.title.toLowerCase().includes(q)) {
        results.push({ type: 'task', id: t.id, label: t.title, icon: CheckSquare, cat: 'Tarefas' });
      }
    }

    // Tutorials (Central de Conhecimento)
    for (const tut of tutorials) {
      if ((tut.title || '').toLowerCase().includes(q) || (tut.category || '').toLowerCase().includes(q)) {
        results.push({ type: 'tutorial', id: tut.id, label: tut.title, icon: GraduationCap, cat: 'Central de Conhecimento' });
      }
    }

    // Wiki Pages (Central de Conhecimento)
    for (const wp of wikiPages) {
      if ((wp.title || '').toLowerCase().includes(q) || (wp.category || '').toLowerCase().includes(q)) {
        results.push({ type: 'wiki', id: wp.id, label: wp.title, icon: FileText, cat: 'Central de Conhecimento' });
      }
    }

    // Glossary (Central de Conhecimento)
    for (const gl of glossary) {
      if ((gl.source_term || '').toLowerCase().includes(q) || (gl.preferred_translation || '').toLowerCase().includes(q)) {
        results.push({ type: 'glossary', id: gl.id, label: `${gl.source_term} → ${gl.preferred_translation}`, icon: BookA, cat: 'Glossário' });
      }
    }

    // Sources / References (Fontes)
    for (const rf of references) {
      if ((rf.title || '').toLowerCase().includes(q) || (rf.content || '').toLowerCase().includes(q)) {
        results.push({ type: 'reference', id: rf.id, label: rf.title, icon: Link2, cat: 'Fontes' });
      }
    }

    // Channels
    for (const ch of channels) {
      if (ch.name.toLowerCase().includes(q)) {
        results.push({ type: 'channel', id: ch.id, label: `#${ch.name}`, icon: Hash, cat: 'Canais' });
      }
    }

    // Team
    for (const m of team) {
      const name = m.display_name || m.username || m.member?.display_name || m.member?.username || '';
      if (name.toLowerCase().includes(q)) {
        results.push({ type: 'member', id: m.user_id, label: name, icon: Users, cat: 'Equipe' });
      }
    }

    return results.slice(0, 8);
  });

  function handleKeyDown(e: KeyboardEvent) {
    const list = searchResults();
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!list.length) return;
      selectedIndex = (selectedIndex + 1) % list.length;
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!list.length) return;
      selectedIndex = (selectedIndex - 1 + list.length) % list.length;
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (list[selectedIndex]) {
        onSelect(list[selectedIndex].type, list[selectedIndex].id);
        onClose();
      }
    } else if (e.key === 'Escape') {
      onClose();
    }
  }
</script>

<svelte:window onkeydown={(e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (isOpen) onClose();
    else {
      query = '';
      selectedIndex = 0;
      onSelect('OPEN_PALETTE', '');
    }
  }
}} />

{#if isOpen}
  <div class="palette-backdrop" onclick={onClose}>
    <div class="palette-modal-card" onclick={(e) => e.stopPropagation()}>
      <div class="palette-input-bar">
        <Search size={18} class="palette-search-icon" />
        <input
          type="text"
          class="palette-input"
          placeholder="Buscar obras, capítulos, tarefas, canais ou membros... (Esc para fechar)"
          bind:value={query}
          onkeydown={handleKeyDown}
          autofocus
        />
        <button type="button" class="btn-palette-close" onclick={onClose}>
          <X size={16} />
        </button>
      </div>

      <div class="palette-results-list">
        {#if searchResults().length === 0}
          <p class="palette-empty-txt">Nenhum resultado encontrado para "{query}".</p>
        {:else}
          {#each searchResults() as res, idx (`${res.type}:${res.id}:${idx}`)}
            {@const IconComponent = res.icon}
            <button
              type="button"
              class="palette-item"
              class:selected={idx === selectedIndex}
              onclick={() => {
                onSelect(res.type, res.id);
                onClose();
              }}
            >
              <div class="item-left">
                <IconComponent size={16} class="item-icon" />
                <span class="item-title">{res.label}</span>
              </div>
              <div class="item-right">
                <span class="item-cat">{res.cat}</span>
                <CornerDownLeft size={12} class="enter-icon" />
              </div>
            </button>
          {/each}
        {/if}
      </div>

      <div class="palette-footer">
        <div class="kbd-shortcuts-tip">
          <span class="kbd-chip">↑</span>
          <span class="kbd-chip">↓</span>
          <span>para navegar</span>
          <span class="kbd-chip">Enter</span>
          <span>para selecionar</span>
          <span class="kbd-chip">Esc</span>
          <span>para fechar</span>
        </div>
      </div>
    </div>
  </div>
{/if}

<style>
  .palette-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.75);
    display: flex;
    align-items: flex-start;
    justify-content: center;
    padding-top: 15vh;
    z-index: 200;
    backdrop-filter: blur(4px);
  }

  .palette-modal-card {
    background: #111115;
    border: 1px solid #27272a;
    border-radius: 12px;
    width: 100%;
    max-width: 580px;
    overflow: hidden;
    box-shadow: 0 25px 50px rgba(0, 0, 0, 0.6);
  }

  .palette-input-bar {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.875rem 1.25rem;
    border-bottom: 1px solid #27272a;
    background: #09090b;
  }

  .palette-search-icon {
    color: #818cf8;
  }

  .palette-input {
    flex: 1;
    background: transparent;
    border: none;
    color: var(--scan-text-primary, #f4f4f5);
    font-size: 0.9375rem;
  }

  .btn-palette-close {
    background: transparent;
    border: none;
    color: var(--scan-text-muted, #94a3b8);
    cursor: pointer;
    min-width: 36px;
    min-height: 36px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 6px;
  }

  .btn-palette-close:hover {
    color: var(--scan-text-primary, #f8fafc);
    background: rgba(148, 163, 184, 0.12);
  }

  .palette-results-list {
    max-height: 340px;
    overflow-y: auto;
    padding: 0.5rem;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .palette-empty-txt {
    padding: 2rem;
    text-align: center;
    color: var(--scan-text-muted, #94a3b8);
    font-size: 0.875rem;
  }

  .palette-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    width: 100%;
    padding: 0.6rem 0.75rem;
    background: transparent;
    border: none;
    border-radius: 6px;
    cursor: pointer;
    text-align: left;
    transition: background 0.1s ease;
  }

  .palette-item:hover,
  .palette-item.selected {
    background: #27272a;
  }

  .item-left {
    display: flex;
    align-items: center;
    gap: 0.65rem;
  }

  .item-icon {
    color: #a1a1aa;
  }

  .palette-item.selected .item-icon {
    color: #818cf8;
  }

  .item-title {
    font-size: 0.875rem;
    font-weight: 500;
    color: #f4f4f5;
  }

  .item-right {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .item-cat {
    font-size: 0.6875rem;
    color: var(--scan-text-muted, #94a3b8);
    text-transform: uppercase;
    font-weight: 600;
  }

  .enter-icon {
    color: var(--scan-text-muted, #94a3b8);
    opacity: 0;
  }

  .palette-item.selected .enter-icon {
    opacity: 1;
    color: var(--scan-text-secondary, #cbd5e1);
  }

  .palette-footer {
    padding: 0.5rem 1.25rem;
    background: #09090b;
    border-top: 1px solid #1f1f23;
  }

  .kbd-shortcuts-tip {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    font-size: 0.6875rem;
    color: var(--scan-text-muted, #94a3b8);
  }

  .kbd-chip {
    background: #18181b;
    border: 1px solid #27272a;
    color: #a1a1aa;
    padding: 0.1rem 0.35rem;
    border-radius: 4px;
    font-family: monospace;
    font-size: 0.625rem;
  }
</style>
