<script lang="ts">
  import { SvelteMap, SvelteSet } from 'svelte/reactivity';
  import { Activity, AlertCircle, BookOpen, ArrowUpRight, Search } from '@lucide/svelte';
  import UserAvatar from '$lib/components/UserAvatar.svelte';
  import { isStageDueOverdue } from '$lib/scan-deadlines';

  let {
    team = [],
    tasks = [],
    chapterStages = [],
    productionChapters = [],
    works = [],
    memberPositions = [],
    currentUserId = '',
    isOwnerOrAdmin = false,
    onOpenChapter = null
  }: {
    team?: any[];
    tasks?: any[];
    chapterStages?: any[];
    productionChapters?: any[];
    works?: any[];
    memberPositions?: any[];
    currentUserId?: string;
    isOwnerOrAdmin?: boolean;
    onOpenChapter?: ((ch: any) => void) | null;
  } = $props();

  $effect(() => {
    void currentUserId;
    void isOwnerOrAdmin;
  });

  const AVAILABILITY_META: Record<string, { label: string; shortLabel: string; color: string; bg: string; border: string }> = {
    ACTIVE: { label: 'Disponível / Ativo', shortLabel: 'Disponível', color: '#4ade80', bg: 'rgba(34, 197, 94, 0.12)', border: 'rgba(34, 197, 94, 0.32)' },
    BUSY: { label: 'Ocupado', shortLabel: 'Ocupado', color: '#fbbf24', bg: 'rgba(245, 158, 11, 0.14)', border: 'rgba(245, 158, 11, 0.35)' },
    AWAY: { label: 'Ausente', shortLabel: 'Ausente', color: '#cbd5e1', bg: 'rgba(148, 163, 184, 0.14)', border: 'rgba(148, 163, 184, 0.3)' },
    HIATUS: { label: 'Em Hiato', shortLabel: 'Hiato', color: '#fca5a5', bg: 'rgba(239, 68, 68, 0.14)', border: 'rgba(239, 68, 68, 0.35)' }
  };

  const ROLE_FILTERS = [
    { key: 'ALL', label: 'Todos' },
    { key: 'raw', label: 'Raw' },
    { key: 'trad', label: 'Tradução' },
    { key: 'clean', label: 'Clean/Redraw' },
    { key: 'type', label: 'Typeset' },
    { key: 'qc', label: 'Revisor QC' }
  ];

  let roleFilter = $state('ALL');
  let searchQuery = $state('');

  let chapterById = $derived.by(() => {
    const map = new SvelteMap<string, any>();
    for (const ch of productionChapters || []) {
      if (ch?.id) map.set(ch.id, ch);
    }
    return map;
  });

  let workById = $derived.by(() => {
    const map = new SvelteMap<string, any>();
    for (const w of works || []) {
      if (w?.id) map.set(w.id, w);
    }
    return map;
  });

  function formatMemberRole(role: string): string {
    if (role === 'OWNER') return 'Dono';
    if (role === 'ADMIN') return 'Gerente';
    return 'Staff';
  }

  let memberWorkload = $derived.by(() => {
    return (team || []).map((m: any, idx: number) => {
      const u = m.members || m.member || m;
      const uid = m.user_id || u?.id || m.id || `member-${idx}`;

      const mTasks = (tasks || []).filter((t: any) => t.assigned_to === uid || t.assignee_id === uid);
      const activeTasks = mTasks.filter((t: any) => ['TODO', 'IN_PROGRESS', 'BLOCKED'].includes(t.status));
      const urgentTasks = activeTasks.filter((t: any) => t.priority === 'URGENT' || t.priority === 'HIGH');
      const completedTasks = mTasks.filter((t: any) => t.status === 'DONE');

      // Active editorial pipeline assignments for this member (IN_PROGRESS or REWORK)
      const activePipelineAssignments = (chapterStages || [])
        .filter((cs: any) => {
          const ch = chapterById.get(cs.production_chapter_id || cs.chapter_id);
          if (!ch || ['PUBLISHED', 'CANCELLED', 'ARCHIVED', 'INACTIVE'].includes(ch.status)) return false;
          return ['IN_PROGRESS', 'REWORK'].includes(cs.status) && (cs.assigned_to === uid || cs.qc_assignee_id === uid);
        })
        .map((cs: any) => {
          const ch = chapterById.get(cs.production_chapter_id || cs.chapter_id);
          const work = ch ? workById.get(ch.work_id) : null;
          return {
            stageId: cs.id,
            stageName: cs.stage?.name || cs.stage?.slug || 'Etapa',
            chapter: ch,
            workId: work?.id || ch?.work_id || null,
            workTitle: work?.title || ch?.work_title || 'Obra',
            chapterNumber: ch?.chapter_number ?? ch?.number ?? '?',
            priority: ch?.priority || 'NORMAL',
            isOverdue: cs.status === 'IN_PROGRESS' && isStageDueOverdue(cs.due_at),
            isRework: cs.status === 'REWORK'
          };
        });

      const completedPipelineStages = (chapterStages || []).filter(
        (cs: any) => cs.status === 'DONE' && (cs.completed_by === uid || cs.assigned_to === uid)
      );
      const overduePipelineCount = activePipelineAssignments.filter((a: any) => a.isOverdue).length;
      const overdueTasksCount = activeTasks.filter((t: any) => {
        const d = t.due_date || t.due_at;
        return d && !Number.isNaN(new Date(d).getTime()) && new Date(d).getTime() < Date.now();
      }).length;
      const overdueCount = overduePipelineCount + overdueTasksCount;
      const urgentPipelineCount = activePipelineAssignments.filter(
        (a: any) => a.priority === 'URGENT' || a.priority === 'HIGH'
      ).length;
      const distinctWorkIds = new SvelteSet<string>();
      for (const a of activePipelineAssignments) {
        if (a.workId) distinctWorkIds.add(String(a.workId));
        else if (a.workTitle) distinctWorkIds.add(String(a.workTitle));
      }
      for (const t of activeTasks) {
        if (t.work_id) distinctWorkIds.add(String(t.work_id));
      }

      const mappedPositions = (memberPositions || [])
        .filter((mp: any) => mp.user_id === uid || mp.user_id === m.user_id)
        .map((mp: any) => mp.positions?.name || mp.scan_positions?.name)
        .filter(Boolean);
      const directPositions = Array.isArray(m.positions)
        ? m.positions.map((p: any) => p?.name || p?.position_name || (typeof p === 'string' ? p : '')).filter(Boolean)
        : [];
      const mPositions: string[] = Array.from(
        new Set(mappedPositions.length > 0 ? mappedPositions : directPositions)
      );

      const avail = m.availability_status || 'ACTIVE';
      const activeCount = activeTasks.length + activePipelineAssignments.length;
      const completedTotal = completedTasks.length + completedPipelineStages.length;
      const operationalLoadLabel =
        overdueCount > 0
          ? 'Com pendência atrasada'
          : activeCount >= 5
            ? 'Sobrecarregado'
            : activeCount >= 3
              ? 'Carga alta'
              : activeCount >= 1
                ? 'Em produção'
                : 'Livre';

      return {
        id: uid,
        displayName: m.display_name || m.username || u?.display_name || u?.username || 'Membro',
        username: m.username || u?.username || '',
        avatarId: m.avatar_id || u?.avatar_id || null,
        avatarCrop: m.avatar_crop || u?.avatar_crop || null,
        avatarFrameId: m.avatar_frame_id || u?.avatar_frame_id || null,
        role: m.role,
        positions: mPositions,
        availability: avail,
        availabilityMsg: m.availability_message,
        operationalLoadLabel,
        activeTasksCount: activeCount,
        distinctWorksCount: distinctWorkIds.size,
        overdueCount,
        urgentTasksCount: urgentTasks.length + urgentPipelineCount,
        completedTasksCount: completedTotal,
        activeAssignments: activePipelineAssignments,
        isOverloaded: activeCount >= 5,
        capacityPct: Math.min(100, Math.round((activeCount / 5) * 100))
      };
    });
  });

  function matchesRoleFilter(positions: string[], filterKey: string): boolean {
    if (filterKey === 'ALL') return true;
    const joined = positions.join(' ').toLowerCase();
    if (filterKey === 'raw') return /\braw\b/.test(joined);
    if (filterKey === 'trad') return joined.includes('trad') || joined.includes('trans');
    if (filterKey === 'clean') return joined.includes('clean') || joined.includes('redraw');
    if (filterKey === 'type') return joined.includes('type') || joined.includes('letr');
    if (filterKey === 'qc') return joined.includes('qc') || joined.includes('revis');
    return true;
  }

  let filteredMembers = $derived.by(() => {
    const q = searchQuery.trim().toLowerCase();
    return memberWorkload.filter((m: any) => {
      if (!matchesRoleFilter(m.positions, roleFilter)) return false;
      if (!q) return true;
      return (
        m.displayName.toLowerCase().includes(q) ||
        m.username.toLowerCase().includes(q) ||
        m.positions.some((p: string) => p.toLowerCase().includes(q))
      );
    });
  });

  let totalMembers = $derived(memberWorkload.length);
  let totalAvailable = $derived(memberWorkload.filter((m: any) => m.availability === 'ACTIVE').length);
  let totalActiveWork = $derived(memberWorkload.reduce((acc: number, m: any) => acc + m.activeTasksCount, 0));
  let totalOverloaded = $derived(memberWorkload.filter((m: any) => m.isOverloaded).length);
</script>

<div class="workload-module-root">
  <!-- Unified Header + KPI Summary Strip -->
  <header class="workload-header-bar">
    <div class="workload-title-cluster">
      <div class="workload-icon-wrap">
        <Activity size={20} />
      </div>
      <div class="workload-heading-copy">
        <h2 class="workload-main-title">Carga da Equipe & Disponibilidade</h2>
        <p class="workload-subtitle">
          Distribuição real de capítulos, tarefas e disponibilidade para equilibrar entregas da equipe.
        </p>
      </div>
    </div>

    <div class="workload-stats-cluster">
      <div class="stat-pill">
        <span class="stat-num">{totalAvailable}/{totalMembers}</span>
        <span class="stat-lbl">Disponíveis</span>
      </div>
      <div class="stat-pill accent">
        <span class="stat-num">{totalActiveWork}</span>
        <span class="stat-lbl">{totalActiveWork === 1 ? 'Em Andamento' : 'Em Andamento'}</span>
      </div>
      {#if totalOverloaded > 0}
        <div class="stat-pill danger">
          <span class="stat-num">{totalOverloaded}</span>
          <span class="stat-lbl">Sobrecarregados</span>
        </div>
      {/if}
    </div>
  </header>

  <!-- Role Filter & Search Toolbar -->
  <div class="workload-toolbar">
    <div class="role-filter-pills" role="tablist" aria-label="Filtrar por cargo editorial">
      {#each ROLE_FILTERS as rf (rf.key)}
        <button
          type="button"
          class="role-filter-btn"
          class:active={roleFilter === rf.key}
          onclick={() => (roleFilter = rf.key)}
        >
          {rf.label}
        </button>
      {/each}
    </div>

    <div class="search-wrap">
      <Search size={15} class="search-ico" />
      <input
        type="search"
        bind:value={searchQuery}
        placeholder="Buscar membro ou função..."
        aria-label="Buscar membro ou função"
      />
    </div>
  </div>

  <!-- Balanced Responsive Members Grid -->
  {#if filteredMembers.length === 0}
    <div class="workload-empty-box">
      <p>Nenhum membro encontrado para os filtros aplicados.</p>
    </div>
  {:else}
    <div class="workload-members-grid" class:three-up={filteredMembers.length >= 5 || filteredMembers.length === 3}>
      {#each filteredMembers as member (member.id)}
        {@const meta = AVAILABILITY_META[member.availability] || AVAILABILITY_META.ACTIVE}
        {@const visiblePositions = member.positions.slice(0, 3)}
        {@const extraPositionsCount = Math.max(0, member.positions.length - 3)}

        <article
          class="workload-card"
          class:overloaded={member.isOverloaded}
          class:hiatus={member.availability === 'HIATUS'}
        >
          <!-- Card Header: Avatar + Identity + Status Pill -->
          <div class="card-header-cluster">
            <div class="avatar-wrap">
              <UserAvatar
                displayName={member.displayName}
                avatarId={member.avatarId}
                crop={member.avatarCrop}
                frameId={member.avatarFrameId}
                size={44}
                loading="eager"
              />
              <span class="avail-dot" style="background: {meta.color}" title={meta.label}></span>
            </div>

            <div class="member-info-col">
              <div class="name-role-row">
                {#if member.username}
                  <a href="/u/{member.username}" class="member-profile-link">
                    <h3 class="member-display-name">{member.displayName}</h3>
                  </a>
                {:else}
                  <h3 class="member-display-name">{member.displayName}</h3>
                {/if}
                <span class="role-badge" class:owner={member.role === 'OWNER'} class:admin={member.role === 'ADMIN'}>
                  {formatMemberRole(member.role)}
                </span>
              </div>
              {#if member.username}
                <a href="/u/{member.username}" class="member-handle member-handle-link">@{member.username}</a>
              {/if}
            </div>

            <div class="status-split-stack">
              <span
                class="status-pill-compact"
                style="background: {meta.bg}; color: {meta.color}; border-color: {meta.border};"
                title={member.availabilityMsg || meta.label}
              >
                <span class="status-dot-mini" style="background: {meta.color};"></span>
                <span>Disp.: {meta.shortLabel}</span>
              </span>
              <span
                class="load-honest-badge"
                class:is-overdue={member.overdueCount > 0}
                class:is-busy={member.activeTasksCount >= 3}
              >
                Carga: {member.operationalLoadLabel}
              </span>
            </div>
          </div>

          <!-- Editorial Functions Strip -->
          <div class="member-positions-tags">
            {#if visiblePositions.length > 0}
              {#each visiblePositions as pos (pos)}
                <span class="pos-tag">{pos}</span>
              {/each}
              {#if extraPositionsCount > 0}
                <span class="pos-tag extra" title={member.positions.slice(3).join(', ')}>
                  +{extraPositionsCount}
                </span>
              {/if}
            {:else}
              <span class="pos-tag muted">Sem cargo editorial</span>
            {/if}
          </div>

          <!-- Capacity Progress Bar -->
          <div class="capacity-section">
            <div class="capacity-head">
              <span>Capacidade Atual</span>
              <strong>{member.activeTasksCount} / 5 demandas</strong>
            </div>
            <div class="capacity-track">
              <div
                class="capacity-fill"
                class:warn={member.activeTasksCount >= 3 && !member.isOverloaded}
                class:danger={member.isOverloaded}
                style="width: {member.capacityPct}%;"
              ></div>
            </div>
          </div>

          <!-- Active Assignment Preview -->
          <div class="active-work-preview">
            {#if member.activeAssignments.length > 0}
              <div class="assignments-chip-stack">
                {#each member.activeAssignments.slice(0, 3) as assign (assign.stageId)}
                  <div class="assignment-pill" class:is-overdue={assign.isOverdue}>
                    <BookOpen size={13} />
                    <span class="assignment-label">
                      {assign.workTitle} · Cap. #{assign.chapterNumber}
                      <small>({assign.stageName}{assign.isOverdue ? ' · Atrasada' : ''})</small>
                    </span>
                    {#if onOpenChapter && assign.chapter}
                      <button
                        type="button"
                        class="assignment-open-btn"
                        title="Abrir capítulo"
                        onclick={() => onOpenChapter?.(assign.chapter)}
                      >
                        <ArrowUpRight size={14} />
                      </button>
                    {/if}
                  </div>
                {/each}
                {#if member.activeAssignments.length > 3}
                  <span class="extra-assigns-note">+{member.activeAssignments.length - 3} etapa(s) em andamento</span>
                {/if}
              </div>
            {:else if member.availabilityMsg}
              <p class="availability-note">“{member.availabilityMsg}”</p>
            {:else}
              <p class="idle-note">Livre para assumir novas etapas na fila.</p>
            {/if}
          </div>

          {#if member.isOverloaded}
            <div class="overload-warning-banner">
              <AlertCircle size={13} />
              <span>Alta demanda atribuída ({member.activeTasksCount} itens em {member.distinctWorksCount} {member.distinctWorksCount === 1 ? 'obra' : 'obras'}).</span>
            </div>
          {/if}

          <!-- Aligned Footer Metrics (Real Operational Counters) -->
          <footer class="task-metrics-row">
            <div class="metric-col">
              <span class="metric-val" class:high-load={member.isOverloaded}>{member.activeTasksCount}</span>
              <span class="metric-desc">Em andamento</span>
            </div>
            <div class="metric-col">
              <span class="metric-val">{member.distinctWorksCount}</span>
              <span class="metric-desc">Obras</span>
            </div>
            <div class="metric-col">
              <span class="metric-val done">{member.completedTasksCount}</span>
              <span class="metric-desc">Concluídas</span>
            </div>
            <div class="metric-col">
              <span class="metric-val" class:urgent={member.overdueCount > 0}>{member.overdueCount}</span>
              <span class="metric-desc">Atrasadas</span>
            </div>
          </footer>
        </article>
      {/each}
    </div>
  {/if}
</div>

<style>
  .member-profile-link,
  .member-handle-link {
    text-decoration: none;
    color: inherit;
  }

  .member-profile-link {
    display: inline-flex;
    min-width: 0;
    max-width: 100%;
    overflow: hidden;
  }

  .member-profile-link:hover .member-display-name,
  .member-handle-link:hover {
    color: #c4b5fd;
    text-decoration: underline;
  }

  .status-split-stack {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 4px;
    flex-shrink: 0;
  }

  .load-honest-badge {
    font-size: 0.68rem;
    font-weight: 700;
    padding: 2px 7px;
    border-radius: 999px;
    background: rgba(148, 163, 184, 0.14);
    border: 1px solid rgba(148, 163, 184, 0.25);
    color: #cbd5e1;
    white-space: nowrap;
  }

  .load-honest-badge.is-busy {
    background: rgba(245, 158, 11, 0.14);
    border-color: rgba(245, 158, 11, 0.35);
    color: #fcd34d;
  }

  .load-honest-badge.is-overdue {
    background: rgba(239, 68, 68, 0.16);
    border-color: rgba(239, 68, 68, 0.38);
    color: #fecaca;
  }

  .assignments-chip-stack {
    display: flex;
    flex-direction: column;
    gap: 6px;
    width: 100%;
    min-width: 0;
    max-width: 100%;
  }

  .assignment-pill.is-overdue {
    border-color: rgba(239, 68, 68, 0.35);
    background: rgba(239, 68, 68, 0.08);
  }

  .extra-assigns-note {
    font-size: 0.72rem;
    color: #94a3b8;
  }
  .workload-module-root {
    display: flex;
    flex-direction: column;
    gap: 1.15rem;
  }

  .workload-header-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 1rem;
    padding-bottom: 1rem;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  }

  .workload-title-cluster {
    display: flex;
    align-items: flex-start;
    gap: 0.875rem;
    min-width: 0;
    flex: 1 1 320px;
  }

  .workload-icon-wrap {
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

  .workload-heading-copy {
    min-width: 0;
  }

  .workload-main-title {
    margin: 0;
    font-size: 1.25rem;
    font-weight: 700;
    color: #f8fafc;
    letter-spacing: -0.01em;
    word-spacing: 0.03em;
  }

  .workload-subtitle {
    font-size: 0.84rem;
    color: #94a3b8;
    margin: 0.25rem 0 0;
    line-height: 1.4;
  }

  .workload-stats-cluster {
    display: flex;
    align-items: center;
    gap: 0.65rem;
    flex-wrap: wrap;
  }

  .stat-pill {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    padding: 0.45rem 0.85rem;
    background: #10121b;
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 10px;
    min-width: 96px;
  }

  .stat-pill.accent {
    border-color: rgba(139, 92, 246, 0.35);
  }

  .stat-pill.danger {
    border-color: rgba(239, 68, 68, 0.35);
  }

  .stat-num {
    font-size: 1.05rem;
    font-weight: 700;
    color: #f8fafc;
    line-height: 1.2;
  }

  .stat-lbl {
    font-size: 0.68rem;
    color: #94a3b8;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    margin-top: 0.15rem;
  }

  .workload-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 0.75rem;
  }

  .role-filter-pills {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.4rem;
  }

  .role-filter-btn {
    min-height: 34px;
    padding: 0.35rem 0.78rem;
    border-radius: 999px;
    background: #10121b;
    border: 1px solid rgba(255, 255, 255, 0.09);
    color: #94a3b8;
    font-size: 0.8rem;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
    transition: all 0.15s ease;
  }

  .role-filter-btn:hover {
    color: #f8fafc;
    border-color: rgba(255, 255, 255, 0.2);
  }

  .role-filter-btn.active {
    background: rgba(139, 92, 246, 0.18);
    border-color: rgba(139, 92, 246, 0.5);
    color: #ede9fe;
  }

  .search-wrap {
    position: relative;
    display: flex;
    align-items: center;
    gap: 0.45rem;
    min-width: 220px;
    flex: 0 1 280px;
    padding: 0 0.75rem;
    height: 38px;
    border-radius: 9px;
    background: #10121b;
    border: 1px solid rgba(255, 255, 255, 0.1);
  }

  .search-wrap :global(.search-ico) {
    position: static;
    left: auto;
    top: auto;
    transform: none;
    color: #94a3b8;
    flex-shrink: 0;
  }

  .search-wrap input {
    background: transparent;
    border: none;
    outline: none;
    color: #f8fafc;
    font-size: 0.84rem;
    width: 100%;
    min-width: 0;
  }

  /* 2-col balanced grid on default desktop (eliminates 3+1 orphan void) */
  .workload-members-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 1rem;
    align-items: stretch;
  }

  @media (min-width: 1500px) {
    .workload-members-grid.three-up {
      grid-template-columns: repeat(3, minmax(0, 1fr));
    }
  }

  @media (max-width: 860px) {
    .workload-members-grid {
      grid-template-columns: 1fr;
    }

    .search-wrap {
      flex: 1 1 100%;
    }
  }

  .workload-card {
    background: #10121b;
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 14px;
    padding: 1.15rem;
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
    height: 100%;
    transition: border-color 0.16s ease, background-color 0.16s ease;
  }

  .workload-card:hover {
    border-color: rgba(139, 92, 246, 0.35);
    background: #141724;
  }

  .workload-card.overloaded {
    border-color: rgba(239, 68, 68, 0.4);
  }

  .workload-card.hiatus {
    opacity: 0.82;
  }

  .card-header-cluster {
    display: flex;
    align-items: center;
    gap: 0.8rem;
    min-width: 0;
  }

  .avatar-wrap {
    position: relative;
    flex-shrink: 0;
  }

  .avail-dot {
    position: absolute;
    bottom: 0;
    right: 0;
    width: 11px;
    height: 11px;
    border-radius: 50%;
    border: 2px solid #10121b;
  }

  .member-info-col {
    flex: 1;
    min-width: 0;
  }

  .name-role-row {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    flex-wrap: wrap;
    min-width: 0;
    max-width: 100%;
  }

  .member-display-name {
    font-size: 0.98rem;
    font-weight: 700;
    color: #f8fafc;
    margin: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 100%;
  }

  .member-handle {
    display: block;
    font-size: 0.75rem;
    color: #94a3b8;
    margin-top: 0.1rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .role-badge {
    font-size: 0.64rem;
    font-weight: 700;
    text-transform: uppercase;
    padding: 0.12rem 0.42rem;
    border-radius: 5px;
    background: rgba(148, 163, 184, 0.14);
    color: #cbd5e1;
    white-space: nowrap;
  }

  .role-badge.owner {
    background: rgba(234, 179, 8, 0.18);
    color: #fde047;
  }

  .role-badge.admin {
    background: rgba(139, 92, 246, 0.22);
    color: #ddd6fe;
  }

  .status-pill-compact {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.24rem 0.6rem;
    border-radius: 999px;
    border: 1px solid;
    font-size: 0.72rem;
    font-weight: 600;
    white-space: nowrap;
    flex-shrink: 0;
  }

  .status-dot-mini {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    flex-shrink: 0;
  }

  .member-positions-tags {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.35rem;
    min-height: 28px;
  }

  .pos-tag {
    font-size: 0.72rem;
    font-weight: 600;
    background: #171a27;
    border: 1px solid rgba(255, 255, 255, 0.08);
    color: #c4b5fd;
    padding: 0.16rem 0.5rem;
    border-radius: 6px;
    white-space: nowrap;
  }

  .pos-tag.extra {
    background: rgba(139, 92, 246, 0.16);
    border-color: rgba(139, 92, 246, 0.32);
    color: #ede9fe;
  }

  .pos-tag.muted {
    color: #64748b;
    font-style: italic;
  }

  .capacity-section {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }

  .capacity-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 0.74rem;
    color: #94a3b8;
  }

  .capacity-head strong {
    color: #e2e8f0;
    font-weight: 600;
  }

  .capacity-track {
    width: 100%;
    height: 6px;
    border-radius: 999px;
    background: #171a27;
    overflow: hidden;
  }

  .capacity-fill {
    height: 100%;
    border-radius: 999px;
    background: linear-gradient(90deg, #7c3aed, #a78bfa);
    transition: width 0.25s ease;
  }

  .capacity-fill.warn {
    background: linear-gradient(90deg, #d97706, #fbbf24);
  }

  .capacity-fill.danger {
    background: linear-gradient(90deg, #dc2626, #f87171);
  }

  .active-work-preview {
    min-height: 38px;
    display: flex;
    align-items: center;
    width: 100%;
    min-width: 0;
  }

  .assignment-pill {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    width: 100%;
    max-width: 100%;
    box-sizing: border-box;
    overflow: hidden;
    padding: 0.42rem 0.65rem;
    border-radius: 8px;
    background: #171a27;
    border: 1px solid rgba(255, 255, 255, 0.06);
    color: #e2e8f0;
    font-size: 0.78rem;
    min-width: 0;
  }

  .assignment-label {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .assignment-label small {
    color: #94a3b8;
  }

  .assignment-open-btn {
    width: 26px;
    height: 26px;
    border-radius: 6px;
    border: 1px solid rgba(255, 255, 255, 0.1);
    background: rgba(139, 92, 246, 0.14);
    color: #ddd6fe;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    flex-shrink: 0;
  }

  .availability-note,
  .idle-note {
    margin: 0;
    font-size: 0.78rem;
    color: #94a3b8;
    font-style: italic;
  }

  .overload-warning-banner {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    background: rgba(239, 68, 68, 0.12);
    border: 1px solid rgba(239, 68, 68, 0.25);
    color: #fca5a5;
    padding: 0.42rem 0.65rem;
    border-radius: 8px;
    font-size: 0.74rem;
    font-weight: 500;
  }

  .task-metrics-row {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 0.55rem;
    align-items: stretch;
    padding-top: 0.85rem;
    margin-top: auto;
    border-top: 1px solid rgba(255, 255, 255, 0.08);
  }

  .metric-col {
    min-width: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
    padding: 0.25rem 0.4rem;
    position: relative;
  }

  .metric-col + .metric-col::before {
    content: '';
    position: absolute;
    left: -0.28rem;
    top: 15%;
    height: 70%;
    width: 1px;
    background: rgba(255, 255, 255, 0.08);
  }

  .metric-val {
    font-size: 1.08rem;
    font-weight: 700;
    color: #f8fafc;
    line-height: 1.2;
  }

  .metric-val.high-load {
    color: #f87171;
  }

  .metric-val.urgent {
    color: #fbbf24;
  }

  .metric-val.done {
    color: #4ade80;
  }

  .metric-desc {
    font-size: 0.69rem;
    color: #94a3b8;
    margin-top: 0.15rem;
    line-height: 1.25;
    white-space: nowrap;
  }

  .workload-empty-box {
    background: #10121b;
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 12px;
    padding: 2rem;
    text-align: center;
    color: #94a3b8;
    font-size: 0.88rem;
  }

  @media (max-width: 520px) {
    .card-header-cluster {
      flex-wrap: wrap;
      align-items: flex-start;
    }

    .member-info-col {
      flex: 1 1 calc(100% - 60px);
      min-width: 0;
    }

    .status-split-stack {
      width: 100%;
      flex-direction: row;
      flex-wrap: wrap;
      align-items: center;
      justify-content: flex-start;
      gap: 0.4rem;
      margin-top: 0.25rem;
    }

    .task-metrics-row {
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.6rem;
    }

    .metric-col {
      background: rgba(255, 255, 255, 0.03);
      border: 1px solid rgba(255, 255, 255, 0.06);
      border-radius: 8px;
      padding: 0.5rem 0.45rem;
    }

    .metric-col + .metric-col::before {
      display: none;
    }
  }
</style>
