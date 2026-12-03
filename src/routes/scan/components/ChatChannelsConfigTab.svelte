<script lang="ts">
  import { invalidateAll } from '$app/navigation';
  import { SvelteMap, SvelteSet } from 'svelte/reactivity';
  import {
    Hash,
    Lock,
    Megaphone,
    Plus,
    Edit3,
    ArrowUp,
    ArrowDown,
    Archive,
    RotateCcw,
    FolderEdit,
    FolderPlus,
    Trash2,
    MessageSquare,
    Shield,
    CheckCircle2,
    AlertCircle,
    X,
    Users
  } from '@lucide/svelte';

  let {
    currentScan,
    channels = [],
    categories = [],
    positions = [],
    loading = false,
    onRefresh = async () => {},
    onOpenChat
  }: {
    currentScan: any;
    channels?: any[];
    categories?: any[];
    positions?: any[];
    loading?: boolean;
    onRefresh?: () => Promise<void>;
    onOpenChat?: (channelId?: string) => void;
  } = $props();

  const ROLE_OPTIONS = [
    { id: 'OWNER', label: 'Dono' },
    { id: 'ADMIN', label: 'Gerente' },
    { id: 'UPLOADER', label: 'Uploader' },
    { id: 'MEMBER', label: 'Membro' }
  ];

  let statusFilter = $state<'ACTIVE' | 'ARCHIVED'>('ACTIVE');
  let selectedCategoryFilter = $state<string>('ALL');
  let busy = $state(false);
  let feedback = $state<{ type: 'success' | 'error'; text: string } | null>(null);

  // Create / Edit channel modal state
  let modalOpen = $state(false);
  let editingChannel = $state<any | null>(null);
  let formName = $state('');
  let formCategory = $state('NONE');
  let formCustomCategory = $state('');
  let formType = $state<'CHAT' | 'ANNOUNCEMENT'>('CHAT');
  let formDescription = $state('');
  let formIsPrivate = $state(false);
  let formAllowedRoles = $state<string[]>(['OWNER', 'ADMIN', 'MANAGER', 'UPLOADER', 'MEMBER']);
  let formAllowedPositions = $state<string[]>([]);

  // Category CRUD modals & inline state
  let categoryModalOpen = $state(false);
  let newCategoryName = $state('');
  let renamingCategoryId = $state<string | null>(null);
  let renameCategoryValue = $state('');
  let deletingCategory = $state<any | null>(null);
  let deleteCategoryStrategy = $state<'uncategorized' | 'move'>('uncategorized');
  let deleteCategoryTargetId = $state<string>('');

  // Channel Delete modal state
  let deletingChannel = $state<any | null>(null);
  let deleteChannelMsgCount = $state<number>(0);
  let deleteChannelNeedsForce = $state(false);

  let sortedChannels = $derived(
    [...(channels || [])].sort(
      (a: any, b: any) =>
        (a.display_order ?? 0) - (b.display_order ?? 0) ||
        String(a.name || '').localeCompare(String(b.name || ''), 'pt-BR')
    )
  );

  let orderedCategories = $derived.by(() => {
    const list: Array<{ id: string; name: string; display_order: number; persisted: boolean }> = [];
    const seenIds = new SvelteSet<string>();
    const sortedCats = [...(categories || [])].sort(
      (a: any, b: any) =>
        (a.display_order ?? 0) - (b.display_order ?? 0) ||
        String(a.name || '').localeCompare(String(b.name || ''), 'pt-BR')
    );
    for (const c of sortedCats) {
      const id = String(c.id || '');
      const name = String(c.name || '').trim();
      if (!id || !name || seenIds.has(id)) continue;
      seenIds.add(id);
      list.push({ id, name, display_order: Number(c.display_order ?? 0), persisted: true });
    }
    return list;
  });

  let activeCount = $derived(sortedChannels.filter((c: any) => !c.is_archived).length);
  let archivedCount = $derived(sortedChannels.filter((c: any) => Boolean(c.is_archived)).length);

  function resolveChannelCategoryKey(ch: any): string {
    if (ch?.category_id && orderedCategories.some((c) => c.id === String(ch.category_id))) {
      return String(ch.category_id);
    }
    const rawName = String(ch?.category || '').trim();
    if (!rawName || rawName.toLowerCase() === 'sem categoria') return 'NONE';
    const match = orderedCategories.find((c) => c.name.toLowerCase() === rawName.toLowerCase());
    if (match) return match.id;
    return `LEGACY:${rawName}`;
  }

  let visibleChannels = $derived.by(() => {
    return sortedChannels.filter((c: any) => {
      const archived = Boolean(c.is_archived);
      if (statusFilter === 'ACTIVE' && archived) return false;
      if (statusFilter === 'ARCHIVED' && !archived) return false;
      if (selectedCategoryFilter !== 'ALL') {
        if (resolveChannelCategoryKey(c) !== selectedCategoryFilter) return false;
      }
      return true;
    });
  });

  let groupedCategories = $derived.by(() => {
    const channelsByKey = new SvelteMap<string, any[]>();
    for (const ch of visibleChannels) {
      const key = resolveChannelCategoryKey(ch);
      if (!channelsByKey.has(key)) channelsByKey.set(key, []);
      channelsByKey.get(key)!.push(ch);
    }

    const result: Array<{ id: string; name: string; persisted: boolean; channels: any[] }> = [];
    for (const cat of orderedCategories) {
      if (selectedCategoryFilter !== 'ALL' && selectedCategoryFilter !== cat.id) continue;
      const list = channelsByKey.get(cat.id) || [];
      if (statusFilter === 'ACTIVE' || list.length > 0) {
        result.push({ id: cat.id, name: cat.name, persisted: true, channels: list });
      }
      channelsByKey.delete(cat.id);
    }

    for (const [key, list] of channelsByKey.entries()) {
      if (key === 'NONE') {
        result.push({ id: 'NONE', name: 'Sem categoria', persisted: false, channels: list });
      } else {
        result.push({
          id: key,
          name: key.startsWith('LEGACY:') ? key.slice(7) : String(list[0]?.category || 'Sem categoria'),
          persisted: false,
          channels: list
        });
      }
    }

    return result;
  });

  function positionName(posId: string): string {
    return positions.find((p: any) => p.id === posId)?.name || 'Cargo';
  }

  function roleLabel(role: string): string {
    if (role === 'MANAGER') return 'Gerente';
    return ROLE_OPTIONS.find((r) => r.id === role)?.label || role;
  }

  function openCreateModal(presetCategoryId?: string) {
    editingChannel = null;
    formName = '';
    if (presetCategoryId && (presetCategoryId === 'NONE' || orderedCategories.some((c) => c.id === presetCategoryId))) {
      formCategory = presetCategoryId;
      formCustomCategory = '';
    } else if (orderedCategories.length > 0) {
      formCategory = orderedCategories[0].id;
      formCustomCategory = '';
    } else {
      formCategory = 'NONE';
      formCustomCategory = '';
    }
    formType = 'CHAT';
    formDescription = '';
    formIsPrivate = false;
    formAllowedRoles = ['OWNER', 'ADMIN', 'MANAGER', 'UPLOADER', 'MEMBER'];
    formAllowedPositions = [];
    feedback = null;
    modalOpen = true;
  }

  function openEditModal(ch: any) {
    editingChannel = ch;
    const key = resolveChannelCategoryKey(ch);
    formName = ch.name || '';
    if (key === 'NONE' || orderedCategories.some((c) => c.id === key)) {
      formCategory = key;
      formCustomCategory = '';
    } else {
      formCategory = 'CUSTOM';
      formCustomCategory = String(ch.category || '').trim();
    }
    formType = ch.type === 'ANNOUNCEMENT' || ch.type === 'ANNOUNCEMENTS' ? 'ANNOUNCEMENT' : 'CHAT';
    formDescription = ch.description || '';
    formIsPrivate = Boolean(ch.is_private);
    formAllowedRoles = Array.isArray(ch.allowed_roles) && ch.allowed_roles.length > 0
      ? [...ch.allowed_roles]
      : ['OWNER', 'ADMIN', 'MANAGER'];
    formAllowedPositions = Array.isArray(ch.allowed_position_ids)
      ? [...ch.allowed_position_ids]
      : [];
    feedback = null;
    modalOpen = true;
  }

  function toggleRole(roleId: string) {
    if (formAllowedRoles.includes(roleId)) {
      if (roleId === 'OWNER' && formAllowedRoles.length === 1) return;
      const next = formAllowedRoles.filter((r) => r !== roleId && !(roleId === 'ADMIN' && r === 'MANAGER'));
      formAllowedRoles = next;
    } else {
      const next = new SvelteSet([...formAllowedRoles, roleId]);
      if (roleId === 'ADMIN') next.add('MANAGER');
      formAllowedRoles = Array.from(next);
    }
  }

  function togglePosition(posId: string) {
    if (formAllowedPositions.includes(posId)) {
      formAllowedPositions = formAllowedPositions.filter((id) => id !== posId);
    } else {
      formAllowedPositions = [...formAllowedPositions, posId];
    }
  }

  async function postAction(
    actionName: string,
    fd: FormData
  ): Promise<{ ok: boolean; status?: number; message?: string; data?: any }> {
    const res = await fetch(`?/${actionName}`, { method: 'POST', body: fd });
    let data: any = null;
    try {
      data = await res.json();
    } catch {
      /* ignore parse fallback */
    }
    const payload = data?.data ?? data;
    if (!res.ok || data?.type === 'failure' || data?.type === 'error') {
      const msg = payload?.message || data?.message || 'Não foi possível concluir a operação.';
      return { ok: false, status: res.status, message: String(msg), data: payload };
    }
    return { ok: true, status: res.status, data: payload };
  }

  async function handleCreateCategory(e: SubmitEvent) {
    e.preventDefault();
    const trimmed = newCategoryName.trim();
    if (!trimmed || !currentScan?.id || busy) {
      feedback = { type: 'error', text: 'Informe um nome válido para a categoria.' };
      return;
    }
    busy = true;
    feedback = null;
    try {
      const fd = new FormData();
      fd.set('scan_id', currentScan.id);
      fd.set('name', trimmed);
      const res = await postAction('createCategory', fd);
      if (!res.ok) {
        feedback = { type: 'error', text: res.message || 'Falha ao criar categoria.' };
        return;
      }
      categoryModalOpen = false;
      newCategoryName = '';
      feedback = { type: 'success', text: `Categoria "${trimmed}" criada.` };
      await onRefresh();
      await invalidateAll();
    } finally {
      busy = false;
    }
  }

  async function handleSaveChannel(e: SubmitEvent) {
    e.preventDefault();
    const trimmedName = formName.trim();
    const customCat = formCustomCategory.trim();
    if (!trimmedName || !currentScan?.id) {
      feedback = { type: 'error', text: 'Informe um nome válido para o canal.' };
      return;
    }
    if (formCategory === 'CUSTOM' && !customCat) {
      feedback = { type: 'error', text: 'Informe o nome da nova categoria.' };
      return;
    }

    busy = true;
    feedback = null;
    try {
      const fd = new FormData();
      fd.set('scan_id', currentScan.id);
      if (editingChannel) {
        fd.set('channel_id', editingChannel.id);
      }
      fd.set('name', trimmedName);
      if (formCategory === 'CUSTOM') {
        fd.set('category', customCat);
      } else if (formCategory === 'NONE') {
        fd.set('category_id', 'NONE');
        fd.set('category', 'Sem categoria');
      } else {
        fd.set('category_id', formCategory);
      }
      fd.set('type', formType);
      fd.set('description', formDescription.trim());
      fd.set('is_private', formIsPrivate ? 'true' : 'false');

      const rolesToSend = formIsPrivate
        ? (formAllowedRoles.length > 0 ? formAllowedRoles : ['OWNER', 'ADMIN', 'MANAGER'])
        : ['OWNER', 'ADMIN', 'MANAGER', 'UPLOADER', 'MEMBER'];
      for (const r of rolesToSend) {
        fd.append('allowed_roles', r);
      }
      if (formIsPrivate && formAllowedPositions.length > 0) {
        for (const p of formAllowedPositions) {
          fd.append('allowed_position_ids', p);
        }
      } else if (editingChannel) {
        fd.set('clear_positions', '1');
      }

      const result = await postAction(editingChannel ? 'updateChannel' : 'createChannel', fd);
      if (!result.ok) {
        feedback = { type: 'error', text: result.message || 'Falha ao salvar canal.' };
        return;
      }

      modalOpen = false;
      feedback = {
        type: 'success',
        text: editingChannel ? `Canal #${trimmedName} atualizado.` : `Canal #${trimmedName} criado.`
      };
      await onRefresh();
      await invalidateAll();
    } finally {
      busy = false;
    }
  }

  async function handleToggleArchive(ch: any) {
    if (!currentScan?.id || busy) return;
    busy = true;
    feedback = null;
    try {
      const nextArchived = !ch.is_archived;
      const fd = new FormData();
      fd.set('scan_id', currentScan.id);
      fd.set('channel_id', ch.id);
      fd.set('archived', nextArchived ? 'true' : 'false');
      const res = await postAction('archiveChannel', fd);
      if (!res.ok) {
        feedback = { type: 'error', text: res.message || 'Erro ao alterar estado do canal.' };
        return;
      }
      feedback = {
        type: 'success',
        text: nextArchived ? `Canal #${ch.name} arquivado.` : `Canal #${ch.name} restaurado.`
      };
      await onRefresh();
      await invalidateAll();
    } finally {
      busy = false;
    }
  }

  async function handleConfirmDeleteChannel(forceWithMessages = false) {
    if (!deletingChannel || !currentScan?.id || busy) return;
    busy = true;
    feedback = null;
    try {
      const fd = new FormData();
      fd.set('scan_id', currentScan.id);
      fd.set('channel_id', deletingChannel.id);
      fd.set('confirm_delete', 'true');
      if (forceWithMessages) fd.set('confirm_with_messages', 'true');
      const res = await postAction('deleteChannel', fd);
      if (!res.ok) {
        if (res.status === 409 && res.data?.hasMessages) {
          deleteChannelNeedsForce = true;
          deleteChannelMsgCount = Number(res.data?.messageCount || 1);
          return;
        }
        feedback = { type: 'error', text: res.message || 'Erro ao excluir canal.' };
        deletingChannel = null;
        return;
      }
      const deletedName = deletingChannel.name;
      deletingChannel = null;
      deleteChannelNeedsForce = false;
      feedback = { type: 'success', text: `Canal #${deletedName} excluído.` };
      await onRefresh();
      await invalidateAll();
    } finally {
      busy = false;
    }
  }

  async function handleMoveChannel(categoryKey: string, categoryChannels: any[], idx: number, dir: -1 | 1) {
    if (!currentScan?.id || busy) return;
    const swapIdx = idx + dir;
    if (swapIdx < 0 || swapIdx >= categoryChannels.length) return;

    const reorderedGroup = [...categoryChannels];
    const [item] = reorderedGroup.splice(idx, 1);
    reorderedGroup.splice(swapIdx, 0, item);

    const allIdsInOrder: string[] = [];
    for (const grp of groupedCategories) {
      const source = grp.id === categoryKey ? reorderedGroup : grp.channels;
      for (const ch of source) allIdsInOrder.push(ch.id);
    }
    for (const ch of sortedChannels) {
      if (!allIdsInOrder.includes(ch.id)) allIdsInOrder.push(ch.id);
    }

    const orders = allIdsInOrder.map((id, i) => ({ id, display_order: i }));
    busy = true;
    feedback = null;
    try {
      const fd = new FormData();
      fd.set('scan_id', currentScan.id);
      fd.set('orders', JSON.stringify(orders));
      const res = await postAction('reorderChannels', fd);
      if (!res.ok) {
        feedback = { type: 'error', text: res.message || 'Erro ao reordenar canais.' };
        return;
      }
      await onRefresh();
      await invalidateAll();
    } finally {
      busy = false;
    }
  }

  async function handleMoveCategory(catId: string, dir: -1 | 1) {
    if (!currentScan?.id || busy) return;
    const idx = orderedCategories.findIndex((c) => c.id === catId);
    const swapIdx = idx + dir;
    if (idx < 0 || swapIdx < 0 || swapIdx >= orderedCategories.length) return;

    const next = [...orderedCategories];
    const [item] = next.splice(idx, 1);
    next.splice(swapIdx, 0, item);

    busy = true;
    feedback = null;
    try {
      const fd = new FormData();
      fd.set('scan_id', currentScan.id);
      fd.set('orders', JSON.stringify(next.map((c, i) => ({ id: c.id, display_order: (i + 1) * 10 }))));
      const res = await postAction('reorderCategories', fd);
      if (!res.ok) {
        feedback = { type: 'error', text: res.message || 'Erro ao reordenar categorias.' };
        return;
      }
      await onRefresh();
      await invalidateAll();
    } finally {
      busy = false;
    }
  }

  async function handleRenameCategory(cat: { id: string; name: string; persisted: boolean }) {
    const newName = renameCategoryValue.trim();
    if (!newName || newName === cat.name || !currentScan?.id) {
      renamingCategoryId = null;
      return;
    }
    busy = true;
    feedback = null;
    try {
      const fd = new FormData();
      fd.set('scan_id', currentScan.id);
      if (cat.persisted) {
        fd.set('category_id', cat.id);
      } else {
        fd.set('old_category', cat.name);
      }
      fd.set('new_name', newName);
      const res = await postAction('renameCategory', fd);
      if (!res.ok) {
        feedback = { type: 'error', text: res.message || 'Erro ao renomear categoria.' };
        return;
      }
      renamingCategoryId = null;
      feedback = { type: 'success', text: `Categoria renomeada para "${newName}".` };
      await onRefresh();
      await invalidateAll();
    } finally {
      busy = false;
    }
  }

  function openDeleteCategoryModal(cat: any) {
    deletingCategory = cat;
    const others = orderedCategories.filter((c) => c.id !== cat.id);
    deleteCategoryStrategy = others.length > 0 && cat.channels.length > 0 ? 'move' : 'uncategorized';
    deleteCategoryTargetId = others[0]?.id || '';
    feedback = null;
  }

  async function handleConfirmDeleteCategory() {
    if (!deletingCategory || !currentScan?.id || busy) return;
    busy = true;
    feedback = null;
    try {
      const fd = new FormData();
      fd.set('scan_id', currentScan.id);
      fd.set('category_id', deletingCategory.id);
      fd.set('confirm_delete', 'true');
      fd.set('channel_strategy', deleteCategoryStrategy);
      if (deleteCategoryStrategy === 'move' && deleteCategoryTargetId) {
        fd.set('target_category_id', deleteCategoryTargetId);
      }
      const res = await postAction('deleteCategory', fd);
      if (!res.ok) {
        feedback = { type: 'error', text: res.message || 'Erro ao excluir categoria.' };
        return;
      }
      const removedName = deletingCategory.name;
      deletingCategory = null;
      feedback = { type: 'success', text: `Categoria "${removedName}" removida sem apagar mensagens.` };
      await onRefresh();
      await invalidateAll();
    } finally {
      busy = false;
    }
  }
</script>

<div class="channels-admin-root">
  <header class="channels-header">
    <div class="channels-header-copy">
      <div class="channels-icon-badge">
        <Hash size={20} />
      </div>
      <div>
        <h2>Canais de Chat da Scan</h2>
        <p>Gerencie categorias, ordem de exibição, acesso privado por cargo/função e arquivamento.</p>
      </div>
    </div>

    <div class="channels-header-actions">
      {#if onOpenChat}
        <button type="button" class="btn-secondary-nav" onclick={() => onOpenChat?.()}>
          <MessageSquare size={15} />
          <span>Abrir Chat</span>
        </button>
      {/if}
      <button
        type="button"
        class="btn-secondary-nav"
        data-testid="config-btn-new-category"
        onclick={() => {
          newCategoryName = '';
          feedback = null;
          categoryModalOpen = true;
        }}
      >
        <FolderPlus size={15} />
        <span>Nova Categoria</span>
      </button>
      <button type="button" class="btn-primary-create" onclick={() => openCreateModal()}>
        <Plus size={16} />
        <span>Novo Canal</span>
      </button>
    </div>
  </header>

  {#if feedback}
    <div class="feedback-banner" class:error={feedback.type === 'error'}>
      {#if feedback.type === 'success'}
        <CheckCircle2 size={16} />
      {:else}
        <AlertCircle size={16} />
      {/if}
      <span>{feedback.text}</span>
    </div>
  {/if}

  <div class="channels-toolbar">
    <div class="filter-pills">
      <button
        type="button"
        class="filter-pill"
        class:active={statusFilter === 'ACTIVE'}
        onclick={() => (statusFilter = 'ACTIVE')}
      >
        Ativos ({activeCount})
      </button>
      <button
        type="button"
        class="filter-pill"
        class:active={statusFilter === 'ARCHIVED'}
        onclick={() => (statusFilter = 'ARCHIVED')}
      >
        Arquivados ({archivedCount})
      </button>
    </div>

    <div class="category-filter-wrap">
      <select class="category-select" bind:value={selectedCategoryFilter} aria-label="Filtrar por categoria">
        <option value="ALL">Todas as Categorias</option>
        {#each orderedCategories as cat (cat.id)}
          <option value={cat.id}>{cat.name}</option>
        {/each}
        <option value="NONE">Sem categoria</option>
      </select>
    </div>
  </div>

  {#if loading && sortedChannels.length === 0}
    <div class="empty-channels-card">
      <p>Carregando canais da Scan...</p>
    </div>
  {:else if groupedCategories.length === 0}
    <div class="empty-channels-card">
      <Hash size={32} />
      <h3>{statusFilter === 'ARCHIVED' ? 'Nenhum canal arquivado' : 'Nenhum canal ativo encontrado'}</h3>
      <p>
        {statusFilter === 'ARCHIVED'
          ? 'Canais arquivados preservam o histórico de mensagens e podem ser restaurados a qualquer momento.'
          : 'Crie categorias e canais dedicados para produção, avisos e alinhamento da equipe.'}
      </p>
      {#if statusFilter === 'ACTIVE'}
        <button type="button" class="btn-primary-create" onclick={() => openCreateModal()}>
          <Plus size={16} />
          <span>Criar Primeiro Canal</span>
        </button>
      {/if}
    </div>
  {:else}
    <div class="categories-stack">
      {#each groupedCategories as cat (cat.id)}
        {@const catPos = cat.persisted ? orderedCategories.findIndex((c) => c.id === cat.id) : -1}
        <section class="category-group-card" data-category-id={cat.id}>
          <div class="category-group-header">
            {#if renamingCategoryId === cat.id}
              <div class="rename-inline-row">
                <input
                  type="text"
                  class="rename-input"
                  bind:value={renameCategoryValue}
                  maxlength="60"
                  placeholder="Nome da categoria"
                />
                <button type="button" class="btn-mini primary" disabled={busy} onclick={() => handleRenameCategory(cat)}>
                  Salvar
                </button>
                <button type="button" class="btn-mini" onclick={() => (renamingCategoryId = null)}>
                  Cancelar
                </button>
              </div>
            {:else}
              <div class="category-title-cluster">
                <span class="category-pill-name">{cat.name}</span>
                <span class="category-count">{cat.channels.length} {cat.channels.length === 1 ? 'canal' : 'canais'}</span>
              </div>
              <div class="category-header-actions">
                {#if cat.persisted}
                  <button
                    type="button"
                    class="icon-action-btn"
                    title="Subir categoria"
                    aria-label="Subir categoria"
                    disabled={busy || catPos <= 0}
                    onclick={() => handleMoveCategory(cat.id, -1)}
                  >
                    <ArrowUp size={14} />
                  </button>
                  <button
                    type="button"
                    class="icon-action-btn"
                    title="Descer categoria"
                    aria-label="Descer categoria"
                    disabled={busy || catPos < 0 || catPos >= orderedCategories.length - 1}
                    onclick={() => handleMoveCategory(cat.id, 1)}
                  >
                    <ArrowDown size={14} />
                  </button>
                {/if}
                {#if cat.id !== 'NONE'}
                  <button
                    type="button"
                    class="btn-ghost-sm"
                    onclick={() => {
                      renamingCategoryId = cat.id;
                      renameCategoryValue = cat.name;
                    }}
                  >
                    <FolderEdit size={14} />
                    <span>Renomear Categoria</span>
                  </button>
                {/if}
                <button type="button" class="btn-ghost-sm" onclick={() => openCreateModal(cat.id === 'NONE' ? 'NONE' : cat.id)}>
                  <Plus size={14} />
                  <span>Adicionar Canal</span>
                </button>
                {#if cat.persisted}
                  <button
                    type="button"
                    class="btn-ghost-sm danger"
                    onclick={() => openDeleteCategoryModal(cat)}
                  >
                    <Trash2 size={14} />
                    <span>Excluir Categoria</span>
                  </button>
                {/if}
              </div>
            {/if}
          </div>

          {#if cat.channels.length === 0}
            <div class="empty-category-inline">Nenhum canal nesta categoria ainda.</div>
          {:else}
            <div class="channels-list">
              {#each cat.channels as ch, idx (ch.id)}
                <div class="channel-admin-row" class:is-archived={ch.is_archived}>
                  <div class="channel-row-main">
                    <div class="channel-symbol" class:private={ch.is_private}>
                      {#if ch.is_private}
                        <Lock size={15} />
                      {:else if ch.type === 'ANNOUNCEMENT' || ch.type === 'ANNOUNCEMENTS'}
                        <Megaphone size={15} />
                      {:else}
                        <Hash size={15} />
                      {/if}
                    </div>

                    <div class="channel-info">
                      <div class="channel-title-line">
                        <span class="channel-name">{ch.name}</span>
                        {#if ch.type === 'ANNOUNCEMENT' || ch.type === 'ANNOUNCEMENTS'}
                          <span class="badge-type announcements">Anúncios</span>
                        {/if}
                        {#if ch.is_private}
                          <span class="badge-type private">
                            <Shield size={11} />
                            Privado
                          </span>
                        {:else}
                          <span class="badge-type public">
                            <Users size={11} />
                            Equipe Toda
                          </span>
                        {/if}
                        {#if typeof ch.message_count === 'number'}
                          <span class="badge-msgs">{ch.message_count} msgs</span>
                        {/if}
                      </div>

                      {#if ch.description}
                        <p class="channel-desc">{ch.description}</p>
                      {/if}

                      {#if ch.is_private}
                        <div class="permissions-preview">
                          {#each ch.allowed_roles || [] as role (role)}
                            <span class="perm-chip role">{roleLabel(role)}</span>
                          {/each}
                          {#each ch.allowed_position_ids || [] as pid (pid)}
                            <span class="perm-chip pos">{positionName(pid)}</span>
                          {/each}
                        </div>
                      {/if}
                    </div>
                  </div>

                  <div class="channel-row-actions">
                    {#if !ch.is_archived}
                      <button
                        type="button"
                        class="icon-action-btn"
                        title="Mover para cima"
                        aria-label="Mover canal para cima"
                        disabled={busy || idx === 0}
                        onclick={() => handleMoveChannel(cat.id, cat.channels, idx, -1)}
                      >
                        <ArrowUp size={15} />
                      </button>
                      <button
                        type="button"
                        class="icon-action-btn"
                        title="Mover para baixo"
                        aria-label="Mover canal para baixo"
                        disabled={busy || idx === cat.channels.length - 1}
                        onclick={() => handleMoveChannel(cat.id, cat.channels, idx, 1)}
                      >
                        <ArrowDown size={15} />
                      </button>
                    {/if}

                    <button
                      type="button"
                      class="row-action-btn"
                      disabled={busy}
                      onclick={() => openEditModal(ch)}
                    >
                      <Edit3 size={14} />
                      <span>Editar</span>
                    </button>

                    <button
                      type="button"
                      class="row-action-btn"
                      disabled={busy}
                      onclick={() => handleToggleArchive(ch)}
                    >
                      {#if ch.is_archived}
                        <RotateCcw size={14} />
                        <span>Restaurar</span>
                      {:else}
                        <Archive size={14} />
                        <span>Arquivar</span>
                      {/if}
                    </button>

                    <button
                      type="button"
                      class="row-action-btn danger"
                      disabled={busy}
                      onclick={() => {
                        deletingChannel = ch;
                        deleteChannelNeedsForce = false;
                        deleteChannelMsgCount = 0;
                      }}
                    >
                      <Trash2 size={14} />
                      <span>Excluir</span>
                    </button>
                  </div>
                </div>
              {/each}
            </div>
          {/if}
        </section>
      {/each}
    </div>
  {/if}
</div>

{#if modalOpen}
  <div class="modal-backdrop" role="presentation" onclick={() => (modalOpen = false)}>
    <div
      class="channel-modal-dialog"
      role="dialog"
      aria-modal="true"
      aria-label={editingChannel ? 'Editar Canal' : 'Novo Canal'}
      tabindex="-1"
      onclick={(e) => e.stopPropagation()}
      onkeydown={(e) => {
        if (e.key === 'Escape') modalOpen = false;
      }}
    >
      <div class="modal-head">
        <h3>{editingChannel ? `Editar #${editingChannel.name}` : 'Criar Novo Canal'}</h3>
        <button type="button" class="modal-close-btn" aria-label="Fechar" onclick={() => (modalOpen = false)}>
          <X size={18} />
        </button>
      </div>

      <form class="channel-modal-form" onsubmit={handleSaveChannel}>
        <div class="field-row-2">
          <div class="field">
            <label for="cfg-ch-name">Nome do Canal</label>
            <input
              id="cfg-ch-name"
              type="text"
              bind:value={formName}
              maxlength="48"
              required
              placeholder="ex: avisos-typers"
            />
          </div>

          <div class="field">
            <label for="cfg-ch-type">Tipo</label>
            <select id="cfg-ch-type" bind:value={formType}>
              <option value="CHAT">Chat Normal</option>
              <option value="ANNOUNCEMENT">Anúncios</option>
            </select>
          </div>
        </div>

        <div class="field-row-2">
          <div class="field">
            <label for="cfg-ch-cat">Categoria</label>
            <select id="cfg-ch-cat" bind:value={formCategory}>
              {#each orderedCategories as cat (cat.id)}
                <option value={cat.id}>{cat.name}</option>
              {/each}
              <option value="NONE">Sem categoria</option>
              <option value="CUSTOM">+ Nova Categoria...</option>
            </select>
          </div>

          {#if formCategory === 'CUSTOM'}
            <div class="field">
              <label for="cfg-ch-custom-cat">Nome da Nova Categoria</label>
              <input
                id="cfg-ch-custom-cat"
                type="text"
                bind:value={formCustomCategory}
                maxlength="60"
                required
                placeholder="ex: Equipe de Tradução"
              />
            </div>
          {/if}
        </div>

        <div class="field">
          <label for="cfg-ch-desc">Descrição / Tópico</label>
          <textarea
            id="cfg-ch-desc"
            rows="2"
            maxlength="240"
            bind:value={formDescription}
            placeholder="Explique para que serve este canal..."
          ></textarea>
        </div>

        <label class="private-toggle-card">
          <input type="checkbox" bind:checked={formIsPrivate} />
          <div>
            <strong>Canal Privado</strong>
            <span>Restringe visualização e envio apenas para papéis ou funções selecionadas abaixo.</span>
          </div>
        </label>

        {#if formIsPrivate}
          <div class="permissions-box">
            <div class="perm-group">
              <span class="perm-label">Papéis Administrativos Permitidos</span>
              <div class="perm-checks">
                {#each ROLE_OPTIONS as r (r.id)}
                  <label class="check-chip" class:checked={formAllowedRoles.includes(r.id)}>
                    <input
                      type="checkbox"
                      checked={formAllowedRoles.includes(r.id)}
                      onchange={() => toggleRole(r.id)}
                    />
                    <span>{r.label}</span>
                  </label>
                {/each}
              </div>
            </div>

            {#if positions.length > 0}
              <div class="perm-group">
                <span class="perm-label">Cargos Editoriais Permitidos</span>
                <div class="perm-checks">
                  {#each positions as pos (pos.id)}
                    <label class="check-chip" class:checked={formAllowedPositions.includes(pos.id)}>
                      <input
                        type="checkbox"
                        checked={formAllowedPositions.includes(pos.id)}
                        onchange={() => togglePosition(pos.id)}
                      />
                      <span>{pos.name}</span>
                    </label>
                  {/each}
                </div>
              </div>
            {/if}
          </div>
        {/if}

        <div class="modal-foot">
          <button type="button" class="btn-secondary-nav" onclick={() => (modalOpen = false)}>
            Cancelar
          </button>
          <button type="submit" class="btn-primary-create" disabled={busy}>
            {busy ? 'Salvando...' : editingChannel ? 'Salvar Canal' : 'Criar Canal'}
          </button>
        </div>
      </form>
    </div>
  </div>
{/if}

{#if categoryModalOpen}
  <div class="modal-backdrop" role="presentation" onclick={() => (categoryModalOpen = false)}>
    <div
      class="channel-modal-dialog"
      role="dialog"
      aria-modal="true"
      aria-label="Criar Nova Categoria"
      tabindex="-1"
      onclick={(e) => e.stopPropagation()}
      onkeydown={(e) => {
        if (e.key === 'Escape') categoryModalOpen = false;
      }}
    >
      <div class="modal-head">
        <h3>Criar Categoria Livre</h3>
        <button type="button" class="modal-close-btn" aria-label="Fechar" onclick={() => (categoryModalOpen = false)}>
          <X size={18} />
        </button>
      </div>
      <form class="channel-modal-form" onsubmit={handleCreateCategory}>
        <div class="field">
          <label for="cfg-new-category-name">Nome da Categoria</label>
          <input
            id="cfg-new-category-name"
            type="text"
            bind:value={newCategoryName}
            maxlength="60"
            required
            placeholder="ex: Equipe de Tradução, Projetos Especiais..."
          />
        </div>
        <div class="modal-foot">
          <button type="button" class="btn-secondary-nav" onclick={() => (categoryModalOpen = false)}>
            Cancelar
          </button>
          <button type="submit" class="btn-primary-create" disabled={busy}>
            {busy ? 'Criando...' : 'Criar Categoria'}
          </button>
        </div>
      </form>
    </div>
  </div>
{/if}

{#if deletingCategory}
  <div class="modal-backdrop" role="presentation" onclick={() => (deletingCategory = null)}>
    <div
      class="channel-modal-dialog"
      role="dialog"
      aria-modal="true"
      aria-label="Excluir Categoria"
      tabindex="-1"
      onclick={(e) => e.stopPropagation()}
      onkeydown={(e) => {
        if (e.key === 'Escape') deletingCategory = null;
      }}
    >
      <div class="modal-head">
        <h3>Excluir Categoria "{deletingCategory.name}"</h3>
        <button type="button" class="modal-close-btn" aria-label="Fechar" onclick={() => (deletingCategory = null)}>
          <X size={18} />
        </button>
      </div>
      <div class="channel-modal-form">
        <p class="category-delete-note">
          As mensagens existentes jamais são apagadas automaticamente ao remover uma categoria.
        </p>
        {#if deletingCategory.channels.length > 0}
          {@const otherCats = orderedCategories.filter((c) => c.id !== deletingCategory.id)}
          <div class="field">
            <label for="cfg-del-cat-strategy">O que fazer com os {deletingCategory.channels.length} canal(is)?</label>
            <select id="cfg-del-cat-strategy" bind:value={deleteCategoryStrategy}>
              {#if otherCats.length > 0}
                <option value="move">Mover canais para outra categoria</option>
              {/if}
              <option value="uncategorized">Deixar em "Sem categoria"</option>
            </select>
          </div>
          {#if deleteCategoryStrategy === 'move' && otherCats.length > 0}
            <div class="field">
              <label for="cfg-del-cat-target">Categoria de Destino</label>
              <select id="cfg-del-cat-target" bind:value={deleteCategoryTargetId}>
                {#each otherCats as oc (oc.id)}
                  <option value={oc.id}>{oc.name}</option>
                {/each}
              </select>
            </div>
          {/if}
        {/if}
        <div class="modal-foot">
          <button type="button" class="btn-secondary-nav" onclick={() => (deletingCategory = null)}>
            Cancelar
          </button>
          <button type="button" class="btn-danger-solid" disabled={busy} onclick={handleConfirmDeleteCategory}>
            {busy ? 'Excluindo...' : 'Confirmar Exclusão'}
          </button>
        </div>
      </div>
    </div>
  </div>
{/if}

{#if deletingChannel}
  <div class="modal-backdrop" role="presentation" onclick={() => (deletingChannel = null)}>
    <div
      class="channel-modal-dialog"
      role="dialog"
      aria-modal="true"
      aria-label="Excluir Canal"
      tabindex="-1"
      onclick={(e) => e.stopPropagation()}
      onkeydown={(e) => {
        if (e.key === 'Escape') deletingChannel = null;
      }}
    >
      <div class="modal-head">
        <h3>Excluir Canal #{deletingChannel.name}</h3>
        <button type="button" class="modal-close-btn" aria-label="Fechar" onclick={() => (deletingChannel = null)}>
          <X size={18} />
        </button>
      </div>
      <div class="channel-modal-form">
        {#if deleteChannelNeedsForce}
          <p class="category-delete-note warn">
            Este canal possui {deleteChannelMsgCount} mensagem(ns). Você pode arquivá-lo para manter o histórico ou confirmar a exclusão definitiva.
          </p>
        {:else}
          <p class="category-delete-note">
            Deseja realmente excluir o canal #{deletingChannel.name}?
          </p>
        {/if}
        <div class="modal-foot">
          <button type="button" class="btn-secondary-nav" onclick={() => (deletingChannel = null)}>
            Cancelar
          </button>
          {#if deleteChannelNeedsForce}
            <button
              type="button"
              class="btn-secondary-nav"
              disabled={busy}
              onclick={async () => {
                const target = deletingChannel;
                deletingChannel = null;
                await handleToggleArchive(target);
              }}
            >
              Arquivar Canal
            </button>
            <button type="button" class="btn-danger-solid" disabled={busy} onclick={() => handleConfirmDeleteChannel(true)}>
              {busy ? 'Excluindo...' : 'Excluir Definitivamente'}
            </button>
          {:else}
            <button type="button" class="btn-danger-solid" disabled={busy} onclick={() => handleConfirmDeleteChannel(false)}>
              {busy ? 'Excluindo...' : 'Excluir Canal'}
            </button>
          {/if}
        </div>
      </div>
    </div>
  </div>
{/if}

<style>
  .channels-admin-root {
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
    max-width: 1120px;
  }

  .channels-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 1rem;
    padding-bottom: 1rem;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  }

  .channels-header-copy {
    display: flex;
    align-items: center;
    gap: 0.9rem;
    min-width: 0;
  }

  .channels-icon-badge {
    width: 44px;
    height: 44px;
    border-radius: 12px;
    background: rgba(139, 92, 246, 0.16);
    border: 1px solid rgba(139, 92, 246, 0.35);
    color: #c4b5fd;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }

  .channels-header-copy h2 {
    margin: 0;
    font-size: 1.25rem;
    font-weight: 700;
    color: #f8fafc;
    letter-spacing: -0.01em;
    word-spacing: 0.03em;
  }

  .channels-header-copy p {
    margin: 0.25rem 0 0;
    font-size: 0.85rem;
    color: #94a3b8;
  }

  .channels-header-actions {
    display: flex;
    align-items: center;
    gap: 0.65rem;
    flex-wrap: wrap;
  }

  .btn-primary-create,
  .btn-secondary-nav {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.45rem;
    min-height: 40px;
    padding: 0.55rem 1rem;
    border-radius: 9px;
    font-size: 0.85rem;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
    transition: all 0.15s ease;
  }

  .btn-primary-create {
    background: #7c3aed;
    border: 1px solid rgba(167, 139, 250, 0.45);
    color: #ffffff;
  }

  .btn-primary-create:hover:not(:disabled) {
    background: #6d28d9;
  }

  .btn-secondary-nav {
    background: #171a27;
    border: 1px solid rgba(255, 255, 255, 0.1);
    color: #e2e8f0;
  }

  .btn-secondary-nav:hover:not(:disabled) {
    background: #1f2436;
  }

  .feedback-banner {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.75rem 1rem;
    border-radius: 10px;
    font-size: 0.85rem;
    font-weight: 500;
    background: rgba(34, 197, 94, 0.12);
    border: 1px solid rgba(34, 197, 94, 0.35);
    color: #86efac;
  }

  .feedback-banner.error {
    background: rgba(239, 68, 68, 0.12);
    border-color: rgba(239, 68, 68, 0.35);
    color: #fca5a5;
  }

  .channels-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 0.75rem;
  }

  .filter-pills {
    display: flex;
    gap: 0.5rem;
    flex-wrap: wrap;
  }

  .filter-pill {
    min-height: 36px;
    padding: 0.4rem 0.85rem;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.09);
    background: #10121b;
    color: #94a3b8;
    font-size: 0.82rem;
    font-weight: 600;
    cursor: pointer;
  }

  .filter-pill.active {
    background: rgba(139, 92, 246, 0.18);
    border-color: rgba(139, 92, 246, 0.5);
    color: #ddd6fe;
  }

  .category-select {
    min-height: 38px;
    padding: 0.4rem 0.85rem;
    border-radius: 9px;
    background: #10121b;
    border: 1px solid rgba(255, 255, 255, 0.12);
    color: #e2e8f0;
    font-size: 0.84rem;
  }

  .categories-stack {
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }

  .category-group-card {
    background: #10121b;
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 12px;
    overflow: hidden;
  }

  .category-group-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 0.75rem;
    padding: 0.85rem 1rem;
    background: #151825;
    border-bottom: 1px solid rgba(255, 255, 255, 0.07);
  }

  .category-title-cluster {
    display: flex;
    align-items: center;
    gap: 0.65rem;
  }

  .category-pill-name {
    font-size: 0.78rem;
    font-weight: 700;
    letter-spacing: 0.06em;
    color: #e2e8f0;
    text-transform: uppercase;
  }

  .category-count {
    font-size: 0.75rem;
    color: #94a3b8;
  }

  .category-header-actions {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
  }

  .btn-ghost-sm {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    min-height: 32px;
    padding: 0.3rem 0.65rem;
    border-radius: 7px;
    border: 1px solid rgba(255, 255, 255, 0.08);
    background: rgba(255, 255, 255, 0.03);
    color: #cbd5e1;
    font-size: 0.78rem;
    font-weight: 500;
    cursor: pointer;
    white-space: nowrap;
  }

  .btn-ghost-sm:hover {
    background: rgba(255, 255, 255, 0.08);
    color: #ffffff;
  }

  .rename-inline-row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
    width: 100%;
  }

  .rename-input {
    min-height: 34px;
    padding: 0.35rem 0.65rem;
    border-radius: 7px;
    background: #08090f;
    border: 1px solid rgba(139, 92, 246, 0.45);
    color: #f8fafc;
    font-size: 0.85rem;
    flex: 1;
    min-width: 180px;
  }

  .btn-mini {
    min-height: 34px;
    padding: 0.3rem 0.75rem;
    border-radius: 7px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: #171a27;
    color: #e2e8f0;
    font-size: 0.8rem;
    font-weight: 600;
    cursor: pointer;
  }

  .btn-mini.primary {
    background: #7c3aed;
    border-color: rgba(167, 139, 250, 0.45);
    color: #ffffff;
  }

  .channels-list {
    display: flex;
    flex-direction: column;
  }

  .channel-admin-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    padding: 0.9rem 1rem;
    border-top: 1px solid rgba(255, 255, 255, 0.05);
  }

  .channel-admin-row:first-child {
    border-top: none;
  }

  .channel-admin-row.is-archived {
    opacity: 0.72;
  }

  .channel-row-main {
    display: flex;
    align-items: flex-start;
    gap: 0.8rem;
    min-width: 0;
    flex: 1;
  }

  .channel-symbol {
    width: 34px;
    height: 34px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.05);
    color: #94a3b8;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    margin-top: 2px;
  }

  .channel-symbol.private {
    background: rgba(245, 158, 11, 0.14);
    color: #fbbf24;
  }

  .channel-info {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
    min-width: 0;
  }

  .channel-title-line {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.45rem;
  }

  .channel-name {
    font-size: 0.95rem;
    font-weight: 700;
    color: #f8fafc;
  }

  .badge-type {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0.14rem 0.45rem;
    border-radius: 999px;
    font-size: 0.68rem;
    font-weight: 600;
  }

  .badge-type.public {
    background: rgba(34, 197, 94, 0.12);
    color: #86efac;
  }

  .badge-type.private {
    background: rgba(245, 158, 11, 0.14);
    color: #fcd34d;
  }

  .badge-type.announcements {
    background: rgba(139, 92, 246, 0.16);
    color: #c4b5fd;
  }

  .badge-msgs {
    font-size: 0.72rem;
    color: #94a3b8;
  }

  .channel-desc {
    margin: 0;
    font-size: 0.82rem;
    color: #94a3b8;
    line-height: 1.4;
  }

  .permissions-preview {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
    margin-top: 0.15rem;
  }

  .perm-chip {
    padding: 0.1rem 0.45rem;
    border-radius: 5px;
    font-size: 0.7rem;
    font-weight: 600;
  }

  .perm-chip.role {
    background: rgba(139, 92, 246, 0.14);
    color: #ddd6fe;
  }

  .perm-chip.pos {
    background: rgba(56, 189, 248, 0.14);
    color: #bae6fd;
  }

  .channel-row-actions {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    flex-shrink: 0;
  }

  .icon-action-btn,
  .row-action-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.35rem;
    min-height: 36px;
    border-radius: 8px;
    border: 1px solid rgba(255, 255, 255, 0.09);
    background: #171a27;
    color: #cbd5e1;
    font-size: 0.8rem;
    font-weight: 600;
    cursor: pointer;
  }

  .icon-action-btn {
    width: 36px;
    padding: 0;
  }

  .row-action-btn {
    padding: 0.35rem 0.7rem;
    white-space: nowrap;
  }

  .row-action-btn:hover:not(:disabled),
  .icon-action-btn:hover:not(:disabled) {
    background: #212538;
    color: #ffffff;
  }

  .row-action-btn.danger:hover:not(:disabled) {
    border-color: rgba(248, 113, 113, 0.45);
    color: #fca5a5;
  }

  .icon-action-btn:disabled,
  .row-action-btn:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }

  .empty-channels-card {
    background: #10121b;
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 12px;
    padding: 2.5rem 1.25rem;
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    gap: 0.65rem;
    color: #94a3b8;
  }

  .empty-channels-card h3 {
    margin: 0;
    color: #f8fafc;
    font-size: 1.05rem;
  }

  .empty-channels-card p {
    margin: 0;
    max-width: 440px;
    font-size: 0.86rem;
  }

  /* Modal */
  .modal-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(2, 6, 23, 0.78);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 1rem;
    z-index: 90;
  }

  .channel-modal-dialog {
    width: 100%;
    max-width: 560px;
    max-height: 90dvh;
    overflow-y: auto;
    background: #10121b;
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 14px;
    padding: 1.25rem;
    box-shadow: 0 24px 60px rgba(0, 0, 0, 0.65);
  }

  .modal-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 1rem;
  }

  .modal-head h3 {
    margin: 0;
    font-size: 1.1rem;
    color: #f8fafc;
  }

  .modal-close-btn {
    width: 36px;
    height: 36px;
    border-radius: 8px;
    border: 1px solid rgba(255, 255, 255, 0.1);
    background: #171a27;
    color: #cbd5e1;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
  }

  .channel-modal-form {
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
  }

  .field-row-2 {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.75rem;
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }

  .field label {
    font-size: 0.8rem;
    font-weight: 600;
    color: #cbd5e1;
  }

  .field input,
  .field select,
  .field textarea {
    padding: 0.6rem 0.75rem;
    border-radius: 8px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: #08090f;
    color: #f8fafc;
    font-size: 0.875rem;
    width: 100%;
  }

  .private-toggle-card {
    display: flex;
    align-items: flex-start;
    gap: 0.65rem;
    padding: 0.75rem;
    border-radius: 10px;
    background: #151825;
    border: 1px solid rgba(255, 255, 255, 0.08);
    cursor: pointer;
  }

  .private-toggle-card strong {
    display: block;
    color: #f8fafc;
    font-size: 0.875rem;
  }

  .private-toggle-card span {
    font-size: 0.78rem;
    color: #94a3b8;
  }

  .permissions-box {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    padding: 0.85rem;
    border-radius: 10px;
    background: #0b0d14;
    border: 1px solid rgba(255, 255, 255, 0.08);
  }

  .perm-group {
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
  }

  .perm-label {
    font-size: 0.76rem;
    font-weight: 700;
    color: #94a3b8;
    text-transform: uppercase;
  }

  .perm-checks {
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem;
  }

  .check-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.35rem 0.65rem;
    border-radius: 999px;
    background: #171a27;
    border: 1px solid rgba(255, 255, 255, 0.1);
    color: #cbd5e1;
    font-size: 0.78rem;
    cursor: pointer;
  }

  .check-chip.checked {
    background: rgba(139, 92, 246, 0.2);
    border-color: rgba(139, 92, 246, 0.55);
    color: #ede9fe;
  }

  .modal-foot {
    display: flex;
    justify-content: flex-end;
    gap: 0.65rem;
    padding-top: 0.5rem;
  }

  .empty-category-inline {
    padding: 0.9rem 1rem;
    font-size: 0.84rem;
    color: #94a3b8;
    border-top: 1px dashed rgba(255, 255, 255, 0.08);
  }

  .btn-ghost-sm.danger {
    color: #fca5a5;
    border-color: rgba(239, 68, 68, 0.28);
  }

  .category-delete-note {
    margin: 0;
    font-size: 0.88rem;
    color: #cbd5e1;
    line-height: 1.5;
  }

  .category-delete-note.warn {
    padding: 0.75rem 0.9rem;
    border-radius: 10px;
    background: rgba(245, 158, 11, 0.12);
    border: 1px solid rgba(245, 158, 11, 0.35);
    color: #fde68a;
  }

  .btn-danger-solid {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.45rem;
    padding: 0.55rem 1rem;
    border-radius: 9px;
    border: 1px solid rgba(239, 68, 68, 0.55);
    background: rgba(220, 38, 38, 0.88);
    color: #fff;
    font-size: 0.86rem;
    font-weight: 700;
    cursor: pointer;
  }

  @media (max-width: 720px) {
    .channels-header-actions {
      width: 100%;
    }

    .channels-header-actions > button {
      flex: 1;
    }

    .channel-admin-row {
      flex-direction: column;
      align-items: stretch;
    }

    .channel-row-actions {
      justify-content: flex-end;
      flex-wrap: wrap;
    }

    .field-row-2 {
      grid-template-columns: 1fr;
    }
  }
</style>
