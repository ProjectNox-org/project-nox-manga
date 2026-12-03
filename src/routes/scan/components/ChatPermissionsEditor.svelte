<script lang="ts">
  import { SvelteMap, SvelteSet } from 'svelte/reactivity';
  import { Lock, Users, ShieldAlert, PenTool } from '@lucide/svelte';
  import type { GranularPermissionState } from '$lib/scan-chat-permissions-form';

  let {
    value = $bindable(),
    positions = [],
    members = [],
    subjectLabel = 'canal',
    idPrefix = 'perm'
  }: {
    value: GranularPermissionState;
    positions?: any[];
    members?: any[];
    subjectLabel?: 'canal' | 'categoria';
    idPrefix?: string;
  } = $props();

  const ROLE_OPTIONS = [
    { id: 'OWNER', label: 'Dono' },
    { id: 'ADMIN', label: 'Gerente' },
    { id: 'UPLOADER', label: 'Uploader' },
    { id: 'MEMBER', label: 'Membro' }
  ];

  let memberFilter = $state('');

  let normalizedMembers = $derived.by(() => {
    const byId = new SvelteMap<string, { id: string; username: string; displayName: string; role: string }>();
    for (const m of members || []) {
      const uid = String(m?.user_id || m?.id || m?.members?.id || '');
      if (!uid || byId.has(uid)) continue;
      const username = String(m?.username || m?.members?.username || m?.member?.username || '').trim();
      const displayName = String(m?.display_name || m?.members?.display_name || m?.member?.display_name || username || 'Membro').trim();
      const role = String(m?.role || 'MEMBER').toUpperCase();
      byId.set(uid, { id: uid, username, displayName, role });
    }
    return Array.from(byId.values()).sort((a, b) => a.displayName.localeCompare(b.displayName, 'pt-BR'));
  });

  let nonLeaderMembers = $derived(
    normalizedMembers.filter((m) => !['OWNER', 'ADMIN', 'MANAGER'].includes(m.role))
  );

  let filteredMembers = $derived.by(() => {
    const q = memberFilter.trim().toLowerCase();
    if (!q) return nonLeaderMembers;
    return nonLeaderMembers.filter(
      (m) => m.displayName.toLowerCase().includes(q) || m.username.toLowerCase().includes(q)
    );
  });

  function toggleRole(listKey: 'allowed_roles' | 'write_roles', roleId: string) {
    const cur = value[listKey];
    if (cur.includes(roleId)) {
      if (roleId === 'OWNER' && cur.length === 1) return;
      value[listKey] = cur.filter((r) => r !== roleId && !(roleId === 'ADMIN' && r === 'MANAGER'));
    } else {
      const next = new SvelteSet([...cur, roleId]);
      if (roleId === 'ADMIN') next.add('MANAGER');
      value[listKey] = Array.from(next);
    }
  }

  function toggleUuid(
    listKey:
      | 'allowed_position_ids'
      | 'allowed_user_ids'
      | 'denied_user_ids'
      | 'write_position_ids'
      | 'write_user_ids'
      | 'denied_write_user_ids',
    id: string
  ) {
    const cur = value[listKey];
    if (cur.includes(id)) {
      value[listKey] = cur.filter((v) => v !== id);
    } else {
      value[listKey] = [...cur, id];
    }
  }
</script>

<div class="perm-editor-root">
  <!-- 1. Visualização -->
  <div class="perm-card">
    <div class="perm-card-head">
      {#if value.is_private}
        <Lock size={14} />
      {:else}
        <Users size={14} />
      {/if}
      <strong>Quem pode visualizar {subjectLabel === 'categoria' ? 'esta categoria' : 'este canal'}</strong>
    </div>

    <div class="mode-pills-row">
      <button
        type="button"
        class="mode-pill"
        class:active={!value.is_private}
        onclick={() => (value.is_private = false)}
      >
        Todos os membros
      </button>
      <button
        type="button"
        class="mode-pill"
        class:active={value.is_private}
        onclick={() => (value.is_private = true)}
      >
        Privado (cargos / usuários específicos)
      </button>
    </div>

    {#if value.is_private}
      <div class="perm-subbox">
        <div class="perm-group">
          <span class="perm-label">Papéis Permitidos</span>
          <div class="perm-checks">
            {#each ROLE_OPTIONS as r (r.id)}
              <label class="check-chip" class:checked={value.allowed_roles.includes(r.id)}>
                <input
                  type="checkbox"
                  checked={value.allowed_roles.includes(r.id)}
                  onchange={() => toggleRole('allowed_roles', r.id)}
                />
                <span>{r.label}</span>
              </label>
            {/each}
          </div>
        </div>

        {#if positions.length > 0}
          <div class="perm-group">
            <span class="perm-label">Cargos Editoriais (ex: Typeset, Tradução)</span>
            <div class="perm-checks">
              {#each positions as pos (pos.id)}
                <label class="check-chip" class:checked={value.allowed_position_ids.includes(pos.id)}>
                  <input
                    type="checkbox"
                    checked={value.allowed_position_ids.includes(pos.id)}
                    onchange={() => toggleUuid('allowed_position_ids', pos.id)}
                  />
                  <span>{pos.name}</span>
                </label>
              {/each}
            </div>
          </div>
        {/if}

        {#if nonLeaderMembers.length > 0}
          <div class="perm-group">
            <span class="perm-label">Exceções: Usuários Liberados Individualmente</span>
            <input
              id="{idPrefix}-member-filter"
              type="text"
              class="member-search-input"
              bind:value={memberFilter}
              placeholder="Filtrar membro por nome ou @usuario..."
            />
            <div class="perm-checks scrollable-chips">
              {#each filteredMembers as m (m.id)}
                <label class="check-chip" class:checked={value.allowed_user_ids.includes(m.id)}>
                  <input
                    type="checkbox"
                    checked={value.allowed_user_ids.includes(m.id)}
                    onchange={() => toggleUuid('allowed_user_ids', m.id)}
                  />
                  <span>{m.displayName}{m.username ? ` (@${m.username})` : ''}</span>
                </label>
              {/each}
            </div>
          </div>
        {/if}
      </div>
    {/if}

    {#if nonLeaderMembers.length > 0}
      <details class="perm-advanced-block" open={value.denied_user_ids.length > 0}>
        <summary>
          <ShieldAlert size={13} />
          <span>Bloquear visualização de usuários específicos ({value.denied_user_ids.length})</span>
        </summary>
        <div class="perm-checks scrollable-chips">
          {#each nonLeaderMembers as m (m.id)}
            <label class="check-chip danger" class:checked={value.denied_user_ids.includes(m.id)}>
              <input
                type="checkbox"
                checked={value.denied_user_ids.includes(m.id)}
                onchange={() => toggleUuid('denied_user_ids', m.id)}
              />
              <span>{m.displayName}{m.username ? ` (@${m.username})` : ''}</span>
            </label>
          {/each}
        </div>
      </details>
    {/if}
  </div>

  <!-- 2. Escrita -->
  <div class="perm-card">
    <div class="perm-card-head">
      <PenTool size={14} />
      <strong>Quem pode enviar mensagens</strong>
    </div>

    <div class="mode-pills-row">
      <button
        type="button"
        class="mode-pill"
        class:active={value.write_mode === 'ALL'}
        onclick={() => (value.write_mode = 'ALL')}
      >
        Todos que visualizam
      </button>
      <button
        type="button"
        class="mode-pill"
        class:active={value.write_mode === 'READ_ONLY'}
        onclick={() => (value.write_mode = 'READ_ONLY')}
      >
        Somente leitura
      </button>
      <button
        type="button"
        class="mode-pill"
        class:active={value.write_mode === 'CUSTOM'}
        onclick={() => (value.write_mode = 'CUSTOM')}
      >
        Personalizado
      </button>
    </div>

    {#if value.write_mode === 'CUSTOM'}
      <div class="perm-subbox">
        <div class="perm-group">
          <span class="perm-label">Papéis que podem enviar</span>
          <div class="perm-checks">
            {#each ROLE_OPTIONS as r (r.id)}
              <label class="check-chip" class:checked={value.write_roles.includes(r.id)}>
                <input
                  type="checkbox"
                  checked={value.write_roles.includes(r.id)}
                  onchange={() => toggleRole('write_roles', r.id)}
                />
                <span>{r.label}</span>
              </label>
            {/each}
          </div>
        </div>

        {#if positions.length > 0}
          <div class="perm-group">
            <span class="perm-label">Cargos Editoriais que podem enviar</span>
            <div class="perm-checks">
              {#each positions as pos (pos.id)}
                <label class="check-chip" class:checked={value.write_position_ids.includes(pos.id)}>
                  <input
                    type="checkbox"
                    checked={value.write_position_ids.includes(pos.id)}
                    onchange={() => toggleUuid('write_position_ids', pos.id)}
                  />
                  <span>{pos.name}</span>
                </label>
              {/each}
            </div>
          </div>
        {/if}
      </div>
    {/if}

    {#if nonLeaderMembers.length > 0}
      <details class="perm-advanced-block" open={value.write_user_ids.length > 0 || value.denied_write_user_ids.length > 0}>
        <summary>
          <span>Exceções individuais de escrita (+{value.write_user_ids.length} / -{value.denied_write_user_ids.length})</span>
        </summary>
        {#if value.write_mode !== 'ALL'}
          <div class="perm-group">
            <span class="perm-label">Liberar envio para usuários específicos (exceção)</span>
            <div class="perm-checks scrollable-chips">
              {#each nonLeaderMembers as m (m.id)}
                <label class="check-chip" class:checked={value.write_user_ids.includes(m.id)}>
                  <input
                    type="checkbox"
                    checked={value.write_user_ids.includes(m.id)}
                    onchange={() => toggleUuid('write_user_ids', m.id)}
                  />
                  <span>{m.displayName}{m.username ? ` (@${m.username})` : ''}</span>
                </label>
              {/each}
            </div>
          </div>
        {/if}
        <div class="perm-group">
          <span class="perm-label">Bloquear envio de usuários específicos (somente leitura individual)</span>
          <div class="perm-checks scrollable-chips">
            {#each nonLeaderMembers as m (m.id)}
              <label class="check-chip danger" class:checked={value.denied_write_user_ids.includes(m.id)}>
                <input
                  type="checkbox"
                  checked={value.denied_write_user_ids.includes(m.id)}
                  onchange={() => toggleUuid('denied_write_user_ids', m.id)}
                />
                <span>{m.displayName}{m.username ? ` (@${m.username})` : ''}</span>
              </label>
            {/each}
          </div>
        </div>
      </details>
    {/if}
  </div>
</div>

<style>
  .perm-editor-root {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .perm-card {
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
    padding: 0.75rem;
    border-radius: 10px;
    background: #0b0d14;
    border: 1px solid rgba(255, 255, 255, 0.08);
  }

  .perm-card-head {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    color: #e2e8f0;
    font-size: 0.82rem;
  }

  .mode-pills-row {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
  }

  .mode-pill {
    padding: 0.35rem 0.65rem;
    border-radius: 8px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: #141724;
    color: #cbd5e1;
    font-size: 0.76rem;
    font-weight: 600;
    cursor: pointer;
  }

  .mode-pill.active {
    background: rgba(139, 92, 246, 0.24);
    border-color: rgba(139, 92, 246, 0.65);
    color: #f5f3ff;
  }

  .perm-subbox {
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
    padding-top: 0.35rem;
    border-top: 1px solid rgba(255, 255, 255, 0.06);
  }

  .perm-group {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }

  .perm-label {
    font-size: 0.71rem;
    font-weight: 700;
    color: #94a3b8;
    text-transform: uppercase;
  }

  .perm-checks {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
  }

  .scrollable-chips {
    max-height: 112px;
    overflow-y: auto;
    padding-right: 0.25rem;
  }

  .member-search-input {
    width: 100%;
    padding: 0.35rem 0.6rem;
    border-radius: 7px;
    border: 1px solid rgba(255, 255, 255, 0.1);
    background: #141724;
    color: #e2e8f0;
    font-size: 0.78rem;
  }

  .check-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.3rem 0.55rem;
    border-radius: 999px;
    background: #171a27;
    border: 1px solid rgba(255, 255, 255, 0.1);
    color: #cbd5e1;
    font-size: 0.75rem;
    cursor: pointer;
  }

  .check-chip.checked {
    background: rgba(139, 92, 246, 0.22);
    border-color: rgba(139, 92, 246, 0.6);
    color: #ede9fe;
  }

  .check-chip.danger.checked {
    background: rgba(239, 68, 68, 0.22);
    border-color: rgba(239, 68, 68, 0.6);
    color: #fecaca;
  }

  .perm-advanced-block {
    font-size: 0.76rem;
    color: #94a3b8;
  }

  .perm-advanced-block summary {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    cursor: pointer;
    user-select: none;
    padding: 0.2rem 0;
    color: #cbd5e1;
  }
</style>
