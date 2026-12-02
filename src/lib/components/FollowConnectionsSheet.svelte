<script lang="ts">
  import { onDestroy } from 'svelte';
  import { X, Search, UserPlus, UserCheck, Users, Loader2, AlertCircle } from '@lucide/svelte';
  import UserAvatar from '$lib/components/UserAvatar.svelte';
  import { getNameColorInfo } from '$lib/name-colors';

  interface ConnectionEntry {
    id: string;
    username: string;
    display_name: string;
    avatar_id: string | null;
    avatar_crop: any;
    avatar_frame_id: string | null;
    name_color: string | null;
    level: number;
    followed_at: string;
    viewer_is_following: boolean;
    follows_viewer: boolean;
    is_self: boolean;
  }

  let {
    open = false,
    initialTab = 'followers',
    targetUserId,
    targetDisplayName,
    followersCount = 0,
    followingCount = 0,
    viewerAuthenticated = false,
    viewerUserId = null,
    onClose,
    onCountsChange
  }: {
    open: boolean;
    initialTab: 'followers' | 'following';
    targetUserId: string;
    targetDisplayName: string;
    followersCount: number;
    followingCount: number;
    viewerAuthenticated: boolean;
    viewerUserId?: string | null;
    onClose: () => void;
    onCountsChange?: (counts: { followersCount?: number; followingCount?: number; targetFollowed?: boolean }) => void;
  } = $props();

  let activeTab = $state<'followers' | 'following'>('followers');
  let query = $state('');
  let items = $state<ConnectionEntry[]>([]);
  let loading = $state(false);
  let loadingMore = $state(false);
  let errorMsg = $state<string | null>(null);
  let restricted = $state(false);
  let hasMore = $state(false);
  let nextOffset = $state(0);
  let busyIds = $state<Record<string, boolean>>({});
  let modalEl = $state<HTMLElement | null>(null);
  let searchTimer: ReturnType<typeof setTimeout> | null = null;
  let activeRequestSeq = 0;

  $effect(() => {
    if (open) {
      activeTab = initialTab;
      query = '';
      errorMsg = null;
      void fetchConnections(initialTab, 0, '');
      setTimeout(() => {
        modalEl?.focus();
      }, 30);
    }
  });

  onDestroy(() => {
    if (searchTimer) clearTimeout(searchTimer);
  });

  async function fetchConnections(tab: 'followers' | 'following', offset: number, q: string) {
    const seq = ++activeRequestSeq;
    const isAppend = offset > 0;
    if (isAppend) {
      loadingMore = true;
    } else {
      loading = true;
      errorMsg = null;
    }

    try {
      const trimmedQ = q.trim();
      const query = [
        `userId=${encodeURIComponent(targetUserId)}`,
        `tab=${encodeURIComponent(tab)}`,
        'limit=24',
        `offset=${encodeURIComponent(String(offset))}`,
        ...(trimmedQ ? [`q=${encodeURIComponent(trimmedQ)}`] : [])
      ].join('&');

      const res = await fetch(`/api/social/connections?${query}`);
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        throw new Error(errBody?.message || 'Não foi possível carregar a lista.');
      }
      const data = await res.json();
      if (seq !== activeRequestSeq) return;

      restricted = Boolean(data.restricted);
      hasMore = Boolean(data.hasMore);
      nextOffset = Number(data.nextOffset ?? 0);
      items = isAppend ? [...items, ...(data.items || [])] : (data.items || []);

      onCountsChange?.({
        followersCount: Number(data.followersCount ?? followersCount),
        followingCount: Number(data.followingCount ?? followingCount)
      });
    } catch (err: any) {
      if (seq !== activeRequestSeq) return;
      errorMsg = err?.message || 'Falha de conexão ao buscar usuários.';
      if (!isAppend) items = [];
    } finally {
      if (seq === activeRequestSeq) {
        loading = false;
        loadingMore = false;
      }
    }
  }

  function switchListTab(tab: 'followers' | 'following') {
    if (tab === activeTab && !errorMsg) return;
    activeTab = tab;
    query = '';
    void fetchConnections(tab, 0, '');
  }

  function handleSearchInput(val: string) {
    query = val;
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      void fetchConnections(activeTab, 0, val);
    }, 220);
  }

  async function toggleConnectionFollow(entry: ConnectionEntry) {
    if (!viewerAuthenticated) {
      window.location.href = '/entrar';
      return;
    }
    if (entry.is_self || busyIds[entry.id]) return;

    const nextFollow = !entry.viewer_is_following;
    busyIds = { ...busyIds, [entry.id]: true };

    // Optimistic state update
    items = items.map((it) =>
      it.id === entry.id ? { ...it, viewer_is_following: nextFollow } : it
    );

    try {
      const res = await fetch('/api/social/follow', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetUserId: entry.id,
          action: nextFollow ? 'follow' : 'unfollow'
        })
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        throw new Error(errBody?.message || 'Erro ao atualizar relacionamento.');
      }
      const result = await res.json();

      // Update profile counters when mutating target profile or viewing own following list
      const updatedCounts: { followersCount?: number; followingCount?: number; targetFollowed?: boolean } = {};
      if (entry.id === targetUserId) {
        updatedCounts.followersCount = Number(result.followersCount ?? followersCount);
        updatedCounts.targetFollowed = Boolean(result.following);
      }
      if (viewerUserId && viewerUserId === targetUserId) {
        updatedCounts.followingCount = Math.max(0, followingCount + (result.following ? 1 : -1));
      }
      if (Object.keys(updatedCounts).length > 0) {
        onCountsChange?.(updatedCounts);
      }

      if (result.following && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('nox:achievement-check'));
      }
    } catch (err: any) {
      // Revert on failure
      items = items.map((it) =>
        it.id === entry.id ? { ...it, viewer_is_following: !nextFollow } : it
      );
      errorMsg = err?.message || 'Não foi possível concluir a ação.';
    } finally {
      const copy = { ...busyIds };
      delete copy[entry.id];
      busyIds = copy;
    }
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape' && open) {
      e.stopPropagation();
      onClose();
    }
  }

  let vvHeight = $state<number | null>(null);
  let vvOffsetTop = $state(0);

  $effect(() => {
    if (!open || typeof window === 'undefined') {
      vvHeight = null;
      vvOffsetTop = 0;
      return;
    }

    const prevOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = 'hidden';

    const syncViewport = () => {
      const vv = window.visualViewport;
      if (!vv) {
        vvHeight = null;
        vvOffsetTop = 0;
        return;
      }
      vvHeight = Math.round(vv.height);
      vvOffsetTop = Math.round(vv.offsetTop);
    };

    syncViewport();
    const vv = window.visualViewport;
    vv?.addEventListener('resize', syncViewport);
    vv?.addEventListener('scroll', syncViewport);

    return () => {
      document.documentElement.style.overflow = prevOverflow;
      vv?.removeEventListener('resize', syncViewport);
      vv?.removeEventListener('scroll', syncViewport);
    };
  });

  function portalToBody(node: HTMLElement) {
    if (typeof document === 'undefined') return {};
    document.body.appendChild(node);
    return {
      destroy() {
        node.remove();
      }
    };
  }
</script>

<svelte:window onkeydown={handleKeydown} />

{#if open}
  <div
    class="connections-backdrop"
    use:portalToBody
    style={vvHeight !== null ? `height: ${vvHeight}px; top: ${vvOffsetTop}px; bottom: auto;` : ''}
    role="presentation"
    onclick={(e) => {
      if (e.target === e.currentTarget) onClose();
    }}
  >
    <div
      bind:this={modalEl}
      class="connections-sheet"
      data-testid="follow-connections-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby="connections-dialog-title"
      tabindex="-1"
    >
      <div class="sheet-drag-handle" aria-hidden="true"><span></span></div>

      <header class="sheet-header">
        <div class="sheet-title-wrap">
          <h2 id="connections-dialog-title">{targetDisplayName}</h2>
          <span class="sheet-subtitle">Conexões na comunidade</span>
        </div>
        <button
          type="button"
          class="sheet-close-btn"
          aria-label="Fechar lista de conexões"
          onclick={onClose}
        >
          <X size={18} />
        </button>
      </header>

      <div class="sheet-tabs" role="tablist" aria-label="Tipo de conexão">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'followers'}
          class="sheet-tab-btn"
          class:active={activeTab === 'followers'}
          onclick={() => switchListTab('followers')}
        >
          <span>Seguidores</span>
          <span class="sheet-tab-count">{followersCount.toLocaleString('pt-BR')}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'following'}
          class="sheet-tab-btn"
          class:active={activeTab === 'following'}
          onclick={() => switchListTab('following')}
        >
          <span>Seguindo</span>
          <span class="sheet-tab-count">{followingCount.toLocaleString('pt-BR')}</span>
        </button>
      </div>

      <div class="sheet-search-wrap">
        <Search size={15} class="sheet-search-icon" />
        <input
          type="search"
          class="sheet-search-input"
          placeholder="Buscar por nome ou @usuário..."
          value={query}
          aria-label="Filtrar conexões"
          oninput={(e) => handleSearchInput((e.currentTarget as HTMLInputElement).value)}
        />
      </div>

      <div class="sheet-body">
        {#if errorMsg}
          <div class="sheet-error-banner" role="alert">
            <AlertCircle size={15} />
            <span>{errorMsg}</span>
            <button type="button" class="sheet-retry-btn" onclick={() => fetchConnections(activeTab, 0, query)}>
              Tentar novamente
            </button>
          </div>
        {/if}

        {#if loading}
          <div class="sheet-skeleton-list" aria-busy="true" aria-label="Carregando conexões">
            {#each [1, 2, 3, 4] as idx (idx)}
              <div class="sheet-skeleton-row">
                <div class="sk-avatar"></div>
                <div class="sk-lines">
                  <div class="sk-line wide"></div>
                  <div class="sk-line short"></div>
                </div>
                <div class="sk-btn"></div>
              </div>
            {/each}
          </div>
        {:else if restricted}
          <div class="sheet-empty">
            <Users size={30} class="sheet-empty-icon" />
            <p>Conexões indisponíveis</p>
            <span>Não é possível visualizar esta lista devido a restrições entre contas.</span>
          </div>
        {:else if items.length === 0}
          <div class="sheet-empty">
            <Users size={30} class="sheet-empty-icon" />
            <p>
              {#if query.trim()}
                Nenhum resultado para "{query.trim()}"
              {:else if activeTab === 'followers'}
                Ainda sem seguidores
              {:else}
                Ainda não segue ninguém
              {/if}
            </p>
            <span>
              {#if query.trim()}
                Tente buscar outro nome ou @usuário.
              {:else if activeTab === 'followers'}
                Leitores que seguirem este perfil aparecerão aqui.
              {:else}
                As contas acompanhadas por este leitor aparecerão aqui.
              {/if}
            </span>
          </div>
        {:else}
          <ul class="connections-list">
            {#each items as entry (entry.id)}
              {@const colorInfo = getNameColorInfo(entry.name_color)}
              <li class="connection-row" data-testid="connection-row">
                <a
                  href="/u/{entry.username}"
                  class="connection-identity"
                  onclick={onClose}
                >
                  <UserAvatar
                    avatarId={entry.avatar_id}
                    crop={entry.avatar_crop}
                    frameId={entry.avatar_frame_id}
                    displayName={entry.display_name}
                    size={42}
                  />
                  <div class="connection-meta">
                    <div class="connection-name-line">
                      <span class="connection-display {colorInfo.className}" style={colorInfo.style}>
                        {entry.display_name}
                      </span>
                      {#if entry.follows_viewer && !entry.is_self}
                        <span class="mutual-tag">Segue você</span>
                      {/if}
                    </div>
                    <div class="connection-sub-line">
                      <span>@{entry.username}</span>
                      <span class="sub-dot">·</span>
                      <span>Nv. {entry.level}</span>
                    </div>
                  </div>
                </a>

                <div class="connection-action">
                  {#if entry.is_self}
                    <span class="self-chip">Você</span>
                  {:else if !viewerAuthenticated}
                    <a href="/entrar" class="conn-btn follow-cta" onclick={onClose}>
                      <UserPlus size={14} />
                      <span>Seguir</span>
                    </a>
                  {:else}
                    <button
                      type="button"
                      class="conn-btn"
                      class:following={entry.viewer_is_following}
                      class:follow-back={!entry.viewer_is_following && entry.follows_viewer}
                      class:follow-cta={!entry.viewer_is_following && !entry.follows_viewer}
                      disabled={Boolean(busyIds[entry.id])}
                      onclick={() => toggleConnectionFollow(entry)}
                    >
                      {#if busyIds[entry.id]}
                        <Loader2 size={14} class="spin-loader" />
                      {:else if entry.viewer_is_following}
                        <UserCheck size={14} />
                        <span>Seguindo</span>
                      {:else if entry.follows_viewer}
                        <UserPlus size={14} />
                        <span>Seguir de volta</span>
                      {:else}
                        <UserPlus size={14} />
                        <span>Seguir</span>
                      {/if}
                    </button>
                  {/if}
                </div>
              </li>
            {/each}
          </ul>

          {#if hasMore}
            <div class="load-more-wrap">
              <button
                type="button"
                class="load-more-btn"
                disabled={loadingMore}
                onclick={() => fetchConnections(activeTab, nextOffset, query)}
              >
                {#if loadingMore}
                  <Loader2 size={15} class="spin-loader" />
                  <span>Carregando...</span>
                {:else}
                  <span>Carregar mais</span>
                {/if}
              </button>
            </div>
          {/if}
        {/if}
      </div>
    </div>
  </div>
{/if}

<style>
  .connections-backdrop {
    position: fixed;
    inset: 0;
    z-index: 240;
    background: rgba(4, 5, 11, 0.85);
    backdrop-filter: blur(10px);
    -webkit-backdrop-filter: blur(10px);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 1rem;
    animation: fadeBackdrop 0.16s ease-out;
  }

  @keyframes fadeBackdrop {
    from { opacity: 0; }
    to { opacity: 1; }
  }

  .connections-sheet {
    width: min(490px, 100%);
    max-height: min(640px, 84vh);
    background: linear-gradient(180deg, #131629 0%, #0b0e19 100%);
    background-color: #0d101d;
    border: 1px solid rgba(167, 139, 250, 0.28);
    border-radius: 20px;
    box-shadow: 0 28px 70px rgba(0, 0, 0, 0.86), 0 0 36px rgba(139, 92, 246, 0.16);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    outline: none;
    animation: popModal 0.18s cubic-bezier(0.16, 1, 0.3, 1);
  }

  @keyframes popModal {
    from { opacity: 0; transform: translateY(10px) scale(0.98); }
    to { opacity: 1; transform: translateY(0) scale(1); }
  }

  .sheet-drag-handle {
    display: none;
  }

  .sheet-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 1rem 1.25rem 0.75rem;
    border-bottom: 1px solid rgba(255, 255, 255, 0.06);
  }

  .sheet-title-wrap {
    min-width: 0;
  }

  .sheet-title-wrap h2 {
    margin: 0;
    font-size: 1.05rem;
    font-weight: 800;
    color: #f8fafc;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .sheet-subtitle {
    display: block;
    font-size: 0.74rem;
    color: #94a3b8;
    margin-top: 0.1rem;
  }

  .sheet-close-btn {
    width: 36px;
    height: 36px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.1);
    background: rgba(255, 255, 255, 0.05);
    color: #cbd5e1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    flex-shrink: 0;
    transition: background 0.15s ease, color 0.15s ease;
  }

  .sheet-close-btn:hover {
    background: rgba(255, 255, 255, 0.12);
    color: #fff;
  }

  .sheet-tabs {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.4rem;
    padding: 0.65rem 1rem 0;
  }

  .sheet-tab-btn {
    min-height: 42px;
    border: 1px solid transparent;
    border-bottom: 2px solid transparent;
    border-radius: 10px 10px 0 0;
    background: transparent;
    color: #94a3b8;
    font-size: 0.86rem;
    font-weight: 700;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.45rem;
    cursor: pointer;
    transition: color 0.15s ease, border-color 0.15s ease, background 0.15s ease;
  }

  .sheet-tab-btn.active {
    color: #fff;
    background: rgba(139, 92, 246, 0.1);
    border-bottom-color: #a78bfa;
  }

  .sheet-tab-count {
    font-size: 0.74rem;
    padding: 0.12rem 0.45rem;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.08);
    color: #e2e8f0;
  }

  .sheet-search-wrap {
    position: relative;
    padding: 0.65rem 1rem;
    border-bottom: 1px solid rgba(255, 255, 255, 0.06);
  }

  :global(.sheet-search-icon) {
    position: absolute;
    left: 1.75rem;
    top: 50%;
    transform: translateY(-50%);
    color: #64748b;
    pointer-events: none;
  }

  .sheet-search-input {
    width: 100%;
    min-height: 40px;
    padding: 0.5rem 0.85rem 0.5rem 2.25rem;
    border-radius: 10px;
    border: 1px solid rgba(255, 255, 255, 0.1);
    background: rgba(7, 9, 18, 0.75);
    color: #f8fafc;
    font-size: 0.86rem;
    outline: none;
  }

  .sheet-search-input:focus {
    border-color: rgba(167, 139, 250, 0.55);
  }

  .sheet-body {
    flex: 1 1 auto;
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 0.5rem 0.9rem 1rem;
  }

  .connections-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }

  .connection-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.65rem;
    padding: 0.5rem 0.55rem;
    border-radius: 12px;
    transition: background 0.15s ease;
  }

  .connection-row:hover {
    background: rgba(255, 255, 255, 0.04);
  }

  .connection-identity {
    display: flex;
    align-items: center;
    gap: 0.7rem;
    min-width: 0;
    flex: 1 1 auto;
    text-decoration: none;
    color: inherit;
  }

  .connection-meta {
    min-width: 0;
    flex: 1 1 auto;
  }

  .connection-name-line {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    flex-wrap: wrap;
  }

  .connection-display {
    font-size: 0.9rem;
    font-weight: 700;
    color: #f8fafc;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 100%;
  }

  .mutual-tag {
    font-size: 0.65rem;
    font-weight: 700;
    padding: 0.1rem 0.42rem;
    border-radius: 999px;
    background: rgba(139, 92, 246, 0.16);
    border: 1px solid rgba(167, 139, 250, 0.32);
    color: #ddd6fe;
    white-space: nowrap;
  }

  .connection-sub-line {
    display: flex;
    align-items: center;
    gap: 0.3rem;
    font-size: 0.76rem;
    color: #94a3b8;
    margin-top: 0.12rem;
  }

  .sub-dot { opacity: 0.55; }

  .connection-action {
    flex-shrink: 0;
  }

  .self-chip {
    display: inline-flex;
    align-items: center;
    padding: 0.3rem 0.65rem;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.06);
    color: #94a3b8;
    font-size: 0.74rem;
    font-weight: 700;
  }

  .conn-btn {
    min-height: 36px;
    padding: 0.38rem 0.78rem;
    border-radius: 999px;
    font-size: 0.78rem;
    font-weight: 700;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.35rem;
    cursor: pointer;
    text-decoration: none;
    white-space: nowrap;
    border: 1px solid transparent;
    transition: transform 0.12s ease, background 0.15s ease, border-color 0.15s ease;
  }

  .conn-btn.follow-cta {
    background: linear-gradient(135deg, #7c3aed, #6d28d9);
    color: #fff;
  }

  .conn-btn.follow-back {
    background: linear-gradient(135deg, rgba(223, 194, 141, 0.24), rgba(139, 92, 246, 0.35));
    border-color: rgba(223, 194, 141, 0.55);
    color: #fef3c7;
  }

  .conn-btn.following {
    background: rgba(255, 255, 255, 0.07);
    border-color: rgba(255, 255, 255, 0.16);
    color: #cbd5e1;
  }

  .conn-btn.following:hover {
    background: rgba(239, 68, 68, 0.14);
    border-color: rgba(239, 68, 68, 0.38);
    color: #fca5a5;
  }

  .conn-btn:disabled {
    opacity: 0.6;
    cursor: wait;
  }

  .sheet-error-banner {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.5rem;
    padding: 0.6rem 0.75rem;
    margin-bottom: 0.6rem;
    border-radius: 10px;
    background: rgba(239, 68, 68, 0.12);
    border: 1px solid rgba(239, 68, 68, 0.3);
    color: #fca5a5;
    font-size: 0.8rem;
  }

  .sheet-retry-btn {
    margin-left: auto;
    background: rgba(255, 255, 255, 0.1);
    border: 0;
    color: #fff;
    padding: 0.25rem 0.6rem;
    border-radius: 6px;
    font-size: 0.74rem;
    font-weight: 700;
    cursor: pointer;
  }

  .sheet-empty {
    padding: 2.2rem 1rem;
    text-align: center;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.35rem;
  }

  :global(.sheet-empty-icon) {
    color: #64748b;
    margin-bottom: 0.25rem;
  }

  .sheet-empty p {
    margin: 0;
    font-size: 0.94rem;
    font-weight: 700;
    color: #e2e8f0;
  }

  .sheet-empty span {
    font-size: 0.8rem;
    color: #94a3b8;
    max-width: 280px;
    line-height: 1.4;
  }

  .sheet-skeleton-list {
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
    padding: 0.4rem;
  }

  .sheet-skeleton-row {
    display: flex;
    align-items: center;
    gap: 0.75rem;
  }

  .sk-avatar {
    width: 42px;
    height: 42px;
    border-radius: 50%;
    background: rgba(255, 255, 255, 0.08);
  }

  .sk-lines {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }

  .sk-line {
    height: 10px;
    border-radius: 6px;
    background: rgba(255, 255, 255, 0.08);
  }

  .sk-line.wide { width: 55%; }
  .sk-line.short { width: 32%; }

  .sk-btn {
    width: 78px;
    height: 32px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.08);
  }

  .load-more-wrap {
    display: flex;
    justify-content: center;
    padding: 0.75rem 0 0.25rem;
  }

  .load-more-btn {
    min-height: 40px;
    padding: 0.45rem 1.15rem;
    border-radius: 999px;
    border: 1px solid rgba(167, 139, 250, 0.35);
    background: rgba(139, 92, 246, 0.14);
    color: #e9d5ff;
    font-size: 0.82rem;
    font-weight: 700;
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    cursor: pointer;
  }

  :global(.spin-loader) {
    animation: spinIcon 0.8s linear infinite;
  }

  @keyframes spinIcon {
    from { transform: rotate(0deg); }
    to { transform: rotate(360deg); }
  }

  @media (max-width: 640px) {
    .connections-backdrop {
      align-items: flex-end;
      padding: 0;
    }

    .connections-sheet {
      width: 100%;
      max-height: min(82dvh, calc(100% - 8px));
      border-radius: 22px 22px 0 0;
      border-bottom: 0;
      padding-bottom: env(safe-area-inset-bottom);
      animation: slideUpSheet 0.22s cubic-bezier(0.16, 1, 0.3, 1);
    }

    @keyframes slideUpSheet {
      from { transform: translateY(100%); }
      to { transform: translateY(0); }
    }

    .sheet-drag-handle {
      display: flex;
      justify-content: center;
      padding: 0.55rem 0 0.1rem;
    }

    .sheet-drag-handle span {
      width: 38px;
      height: 4px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.22);
    }

    .sheet-close-btn {
      width: 40px;
      height: 40px;
    }

    .conn-btn {
      min-height: 40px;
      padding: 0.45rem 0.85rem;
      font-size: 0.8rem;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .connections-backdrop,
    .connections-sheet,
    :global(.spin-loader) {
      animation: none;
    }
  }
</style>
