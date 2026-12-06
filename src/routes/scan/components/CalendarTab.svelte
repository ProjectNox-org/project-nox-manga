<script lang="ts">
  import {
    Calendar,
    Clock,
    AlertTriangle,
    CheckCircle2,
    ChevronLeft,
    ChevronRight,
    Filter,
    User,
    BookOpen,
    Layers,
    ExternalLink,
    History,
    X,
    Search
  } from '@lucide/svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import {
    formatBrtDate,
    getSaoPauloDateKey,
    getStageDeadlineBounds,
    isStageDueOverdue
  } from '$lib/scan-deadlines';

  interface Props {
    tasks?: any[];
    chapters?: any[];
    productionChapters?: any[];
    chapterStages?: any[];
    stages?: any[];
    works?: any[];
    team?: any[];
    chapterTimeline?: any[];
    onOpenChapter?: ((chapter: any) => void) | null;
  }

  let {
    tasks = [],
    chapters = [],
    productionChapters = [],
    chapterStages = [],
    stages = [],
    works = [],
    team = [],
    chapterTimeline = [],
    onOpenChapter = null
  }: Props = $props();

  interface CalendarEventItem {
    id: string;
    source: 'stage' | 'task' | 'chapter';
    title: string;
    subtitle: string;
    workId: string | null;
    workTitle: string;
    chapterId: string | null;
    chapter: any | null;
    chapterNumber: string | number | null;
    stageSlug: string | null;
    stageName: string;
    status: string;
    isOverdue: boolean;
    isDone: boolean;
    dateIso: string;
    dateKey: string;
    claimedAt: string | null;
    dueAt: string | null;
    extensionCount: number;
    maxDueBr: string | null;
    assigneeId: string | null;
    assigneeName: string;
    assigneeUsername: string | null;
    rawStage: any | null;
  }

  let viewYear = $state(new Date().getFullYear());
  let viewMonth = $state(new Date().getMonth());
  let selectedDateKey = $state<string | null>(null);
  let filterWorkId = $state('ALL');
  let filterStageSlug = $state('ALL');
  let filterMemberId = $state('ALL');
  let filterStatus = $state<'ALL' | 'ACTIVE' | 'OVERDUE' | 'DONE'>('ALL');
  let searchQuery = $state('');
  let selectedEvent = $state<CalendarEventItem | null>(null);

  const monthNames = [
    'Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho',
    'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'
  ];

  let teamById = $derived.by(() => {
    const map = new SvelteMap<string, any>();
    for (const m of team || []) {
      const u = m?.members || m?.member || m;
      const uid = m?.user_id || u?.id || m?.id;
      if (uid) map.set(uid, { ...m, _user: u });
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

  let chapterById = $derived.by(() => {
    const map = new SvelteMap<string, any>();
    for (const ch of [...(productionChapters || []), ...(chapters || [])]) {
      if (ch?.id) map.set(ch.id, ch);
    }
    return map;
  });

  let stageById = $derived.by(() => {
    const map = new SvelteMap<string, any>();
    for (const st of stages || []) {
      if (st?.id) map.set(st.id, st);
    }
    return map;
  });

  function resolveMemberInfo(userId?: string | null, embedded?: any): {
    name: string;
    username: string | null;
  } {
    if (embedded?.display_name || embedded?.username) {
      return {
        name: embedded.display_name || `@${embedded.username}`,
        username: embedded.username || null
      };
    }
    if (userId) {
      const m = teamById.get(userId);
      if (m) {
        const u = m._user || m;
        return {
          name: m.display_name || u.display_name || m.username || u.username || 'Membro',
          username: m.username || u.username || null
        };
      }
    }
    return { name: 'Não atribuído', username: null };
  }

  let allEvents = $derived.by(() => {
    const list: CalendarEventItem[] = [];

    for (const cs of chapterStages || []) {
      const anchorIso = cs.due_at || cs.claimed_at;
      if (!anchorIso) continue;
      const parsed = new Date(anchorIso);
      if (Number.isNaN(parsed.getTime())) continue;

      const ch = chapterById.get(cs.production_chapter_id || cs.chapter_id) || null;
      const work = ch?.work || (ch?.work_id ? workById.get(ch.work_id) : null);
      const wfStage = cs.stage || (cs.stage_id ? stageById.get(cs.stage_id) : null);
      const stSlug = wfStage?.slug || 'etapa';
      const stName = wfStage?.name || stSlug;
      const stStatus = String(cs.status || 'PENDING').toUpperCase();
      const isDone = stStatus === 'DONE';
      const isOverdue = !isDone && stStatus === 'IN_PROGRESS' && isStageDueOverdue(cs.due_at);
      const assigneeInfo = resolveMemberInfo(cs.assigned_to || cs.completed_by, cs.assignee || cs.completer);
      const bounds = cs.due_at ? getStageDeadlineBounds(cs) : null;
      const chNum = ch?.chapter_number ?? ch?.number ?? null;

      list.push({
        id: `stage-${cs.id}`,
        source: 'stage',
        title: `${work?.title || ch?.work_title || 'Obra'} · Cap. #${chNum ?? '—'}`,
        subtitle: stName,
        workId: work?.id || ch?.work_id || null,
        workTitle: work?.title || ch?.work_title || 'Obra',
        chapterId: ch?.id || cs.production_chapter_id || null,
        chapter: ch,
        chapterNumber: chNum,
        stageSlug: stSlug,
        stageName: stName,
        status: stStatus,
        isOverdue,
        isDone,
        dateIso: anchorIso,
        dateKey: getSaoPauloDateKey(parsed),
        claimedAt: cs.claimed_at || null,
        dueAt: cs.due_at || null,
        extensionCount: Number(cs.extension_count) || 0,
        maxDueBr: bounds?.maxBr || null,
        assigneeId: cs.assigned_to || cs.completed_by || null,
        assigneeName: assigneeInfo.name,
        assigneeUsername: assigneeInfo.username,
        rawStage: cs
      });
    }

    for (const t of tasks || []) {
      const dueIso = t.due_date || t.due_at;
      if (!dueIso) continue;
      const parsed = new Date(dueIso);
      if (Number.isNaN(parsed.getTime())) continue;
      const stStatus = String(t.status || 'TODO').toUpperCase();
      const isDone = stStatus === 'DONE';
      const assigneeInfo = resolveMemberInfo(t.assigned_to || t.assignee_id);

      list.push({
        id: `task-${t.id}`,
        source: 'task',
        title: t.title || 'Tarefa editorial',
        subtitle: t.stage_name || 'Tarefa avulsa',
        workId: t.work_id || null,
        workTitle: t.work_title || 'Tarefa Geral',
        chapterId: t.chapter_id || null,
        chapter: t.chapter_id ? (chapterById.get(t.chapter_id) || null) : null,
        chapterNumber: t.chapter_number || null,
        stageSlug: t.stage_slug || 'tarefa',
        stageName: t.stage_name || 'Tarefa',
        status: stStatus,
        isOverdue: !isDone && parsed.getTime() < Date.now(),
        isDone,
        dateIso: dueIso,
        dateKey: getSaoPauloDateKey(parsed),
        claimedAt: null,
        dueAt: dueIso,
        extensionCount: 0,
        maxDueBr: null,
        assigneeId: t.assigned_to || t.assignee_id || null,
        assigneeName: assigneeInfo.name,
        assigneeUsername: assigneeInfo.username,
        rawStage: null
      });
    }

    for (const c of [...(productionChapters || []), ...(chapters || [])]) {
      const targetIso = c?.target_publish_at || c?.scheduled_for;
      if (!targetIso) continue;
      const parsed = new Date(targetIso);
      if (Number.isNaN(parsed.getTime())) continue;
      const work = c?.work || (c?.work_id ? workById.get(c.work_id) : null);
      const chNum = c?.chapter_number ?? c?.number ?? '—';
      list.push({
        id: `chap-${c.id}`,
        source: 'chapter',
        title: `${work?.title || c?.work_title || 'Obra'} · Cap. #${chNum}`,
        subtitle: 'Meta de lançamento',
        workId: work?.id || c?.work_id || null,
        workTitle: work?.title || c?.work_title || 'Obra',
        chapterId: c.id,
        chapter: c,
        chapterNumber: chNum,
        stageSlug: 'publicado',
        stageName: 'Meta de Lançamento',
        status: String(c.status || 'SCHEDULED').toUpperCase(),
        isOverdue: String(c.status || '').toUpperCase() !== 'PUBLISHED' && parsed.getTime() < Date.now(),
        isDone: String(c.status || '').toUpperCase() === 'PUBLISHED',
        dateIso: targetIso,
        dateKey: getSaoPauloDateKey(parsed),
        claimedAt: null,
        dueAt: targetIso,
        extensionCount: 0,
        maxDueBr: null,
        assigneeId: null,
        assigneeName: 'Equipe',
        assigneeUsername: null,
        rawStage: null
      });
    }

    return list.sort((a, b) => new Date(a.dateIso).getTime() - new Date(b.dateIso).getTime());
  });

  let filteredEvents = $derived.by(() => {
    const q = searchQuery.trim().toLowerCase();
    return allEvents.filter((ev) => {
      if (filterWorkId !== 'ALL' && ev.workId !== filterWorkId) return false;
      if (filterStageSlug !== 'ALL' && ev.stageSlug !== filterStageSlug) return false;
      if (filterMemberId !== 'ALL' && ev.assigneeId !== filterMemberId) return false;
      if (filterStatus === 'ACTIVE' && (ev.isDone || ev.isOverdue)) return false;
      if (filterStatus === 'OVERDUE' && !ev.isOverdue) return false;
      if (filterStatus === 'DONE' && !ev.isDone) return false;
      if (q) {
        const hay = `${ev.title} ${ev.subtitle} ${ev.assigneeName} ${ev.workTitle}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  });

  let agendaEvents = $derived.by(() => {
    if (selectedDateKey) {
      return filteredEvents.filter((ev) => ev.dateKey === selectedDateKey);
    }
    return filteredEvents.filter((ev) => !ev.isDone || ev.isOverdue).slice(0, 30);
  });

  let eventsByDateKey = $derived.by(() => {
    const map = new SvelteMap<string, CalendarEventItem[]>();
    for (const ev of filteredEvents) {
      const arr = map.get(ev.dateKey) || [];
      arr.push(ev);
      map.set(ev.dateKey, arr);
    }
    return map;
  });

  const todayKey = $derived(getSaoPauloDateKey(new Date()));

  let calendarCells = $derived.by(() => {
    const firstDay = new Date(viewYear, viewMonth, 1).getDay();
    const totalDays = new Date(viewYear, viewMonth + 1, 0).getDate();
    const cells: { day: number | null; dateKey: string | null }[] = [];
    for (let i = 0; i < firstDay; i++) cells.push({ day: null, dateKey: null });
    for (let d = 1; d <= totalDays; d++) {
      const mm = String(viewMonth + 1).padStart(2, '0');
      const dd = String(d).padStart(2, '0');
      cells.push({ day: d, dateKey: `${viewYear}-${mm}-${dd}` });
    }
    return cells;
  });

  let selectedEventTimeline = $derived.by(() => {
    if (!selectedEvent?.chapterId) return [];
    return (chapterTimeline || [])
      .filter((t: any) => (t.production_chapter_id || t.chapter_id) === selectedEvent?.chapterId)
      .sort((a: any, b: any) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
      .slice(0, 8);
  });

  let stageFilterOptions = $derived.by(() => {
    const seen = new SvelteMap<string, string>();
    for (const ev of allEvents) {
      if (ev.stageSlug && !seen.has(ev.stageSlug)) {
        seen.set(ev.stageSlug, ev.stageName);
      }
    }
    return Array.from(seen.entries()).map(([slug, name]) => ({ slug, name }));
  });

  let teamAvailability = $derived.by(() => {
    const activeByUid = new SvelteMap<string, number>();
    for (const cs of chapterStages || []) {
      if ((cs.status === 'IN_PROGRESS' || cs.status === 'REWORK') && cs.assigned_to) {
        activeByUid.set(cs.assigned_to, (activeByUid.get(cs.assigned_to) || 0) + 1);
      }
    }
    return (team || []).map((m: any) => {
      const u = m?.members || m?.member || m;
      const uid = m?.user_id || u?.id || m?.id;
      return {
        ...m,
        uid,
        name: m?.display_name || u?.display_name || m?.username || u?.username || 'Membro',
        username: m?.username || u?.username || null,
        activeCount: uid ? (activeByUid.get(uid) || 0) : 0
      };
    });
  });

  function shiftMonth(delta: number) {
    let m = viewMonth + delta;
    let y = viewYear;
    if (m < 0) {
      m = 11;
      y -= 1;
    } else if (m > 11) {
      m = 0;
      y += 1;
    }
    viewMonth = m;
    viewYear = y;
  }

  function formatStatusBadge(ev: CalendarEventItem): string {
    if (ev.isOverdue) return 'Atrasada';
    if (ev.isDone) return 'Concluída';
    if (ev.status === 'REWORK') return 'Retrabalho';
    if (ev.status === 'IN_PROGRESS') return 'Em andamento';
    if (ev.status === 'AVAILABLE') return 'Disponível';
    if (ev.status === 'TODO') return 'A fazer';
    if (ev.status === 'PENDING') return 'Pendente';
    if (ev.status === 'BLOCKED') return 'Bloqueada';
    if (ev.status === 'CANCELLED') return 'Cancelada';
    if (ev.status === 'SCHEDULED') return 'Agendada';
    return ev.status || 'Agendada';
  }

  function handleWindowKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape' && selectedEvent) {
      e.preventDefault();
      selectedEvent = null;
    }
  }
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<div class="calendar-container">
  <div class="tab-header">
    <div>
      <h2 class="title">Calendário de Produção e Prazos</h2>
      <p class="subtitle">Compromissos reais das etapas editoriais, prazos D+0..D+3 e disponibilidade da equipe.</p>
    </div>
    <div class="summary-counters">
      <span class="counter-pill">
        <Layers size={13} />
        <strong>{filteredEvents.filter((e) => !e.isDone).length}</strong> em aberto
      </span>
      <span class="counter-pill is-danger">
        <AlertTriangle size={13} />
        <strong>{filteredEvents.filter((e) => e.isOverdue).length}</strong> atrasadas
      </span>
    </div>
  </div>

  <!-- Filter Toolbar -->
  <div class="cal-filters-bar">
    <div class="cal-search-wrap">
      <Search size={14} />
      <input
        type="search"
        bind:value={searchQuery}
        placeholder="Buscar obra, capítulo ou etapa..."
        aria-label="Buscar compromissos no calendário"
      />
    </div>

    <div class="cal-select-group">
      <Filter size={13} />
      <select bind:value={filterWorkId} aria-label="Filtrar por obra">
        <option value="ALL">Todas as obras</option>
        {#each works as w (w.id)}
          <option value={w.id}>{w.title}</option>
        {/each}
      </select>

      <select bind:value={filterStageSlug} aria-label="Filtrar por etapa">
        <option value="ALL">Todas as etapas</option>
        {#each stageFilterOptions as st (st.slug)}
          <option value={st.slug}>{st.name}</option>
        {/each}
      </select>

      <select bind:value={filterMemberId} aria-label="Filtrar por responsável">
        <option value="ALL">Todos os membros</option>
        {#each teamAvailability as tm (tm.uid || tm.name)}
          {#if tm.uid}
            <option value={tm.uid}>{tm.name}</option>
          {/if}
        {/each}
      </select>

      <select bind:value={filterStatus} aria-label="Filtrar por estado">
        <option value="ALL">Todos os status</option>
        <option value="ACTIVE">Em andamento / Abertas</option>
        <option value="OVERDUE">Atrasadas</option>
        <option value="DONE">Concluídas</option>
      </select>
    </div>
  </div>

  <div class="calendar-layout">
    <!-- Left Column: Agenda / Clickable Deadlines -->
    <section class="section-card">
      <div class="card-header">
        <div class="card-header-left">
          <Clock size={18} class="header-icon warning" />
          <h3>
            {selectedDateKey
              ? `Compromissos de ${selectedDateKey.split('-').reverse().join('/')}`
              : 'Prazos e Entregas em Aberto'}
          </h3>
        </div>
        {#if selectedDateKey}
          <button type="button" class="btn-clear-day" onclick={() => (selectedDateKey = null)}>
            Ver todos em aberto
          </button>
        {/if}
      </div>

      {#if agendaEvents.length === 0}
        <div class="empty-box">
          <CheckCircle2 size={32} class="check-empty" />
          <p>
            {selectedDateKey
              ? 'Nenhum compromisso registrado nesta data com os filtros atuais.'
              : 'Nenhum prazo editorial pendente encontrado.'}
          </p>
        </div>
      {:else}
        <div class="deadline-list">
          {#each agendaEvents as ev (ev.id)}
            <button
              type="button"
              class="deadline-item"
              class:overdue={ev.isOverdue}
              class:is-done={ev.isDone}
              onclick={() => (selectedEvent = ev)}
            >
              <div class="deadline-date">
                {#if ev.isOverdue}
                  <AlertTriangle size={14} />
                {:else if ev.isDone}
                  <CheckCircle2 size={14} />
                {:else}
                  <Calendar size={14} />
                {/if}
                <span>{formatBrtDate(ev.dateIso) || ev.dateKey}</span>
              </div>

              <div class="deadline-info">
                <div class="deadline-title-row">
                  <span class="deadline-title">{ev.title}</span>
                  <span class="ev-status-badge" class:is-overdue={ev.isOverdue} class:is-done={ev.isDone}>
                    {formatStatusBadge(ev)}
                  </span>
                </div>
                <span class="deadline-meta">
                  {ev.subtitle} · Responsável: <strong>{ev.assigneeName}</strong>
                </span>
              </div>
            </button>
          {/each}
        </div>
      {/if}
    </section>

    <!-- Right Column: Monthly Calendar & Team Availability -->
    <div class="calendar-sidebar">
      <!-- Interactive Month Grid -->
      <section class="section-card">
        <div class="card-header">
          <div class="card-header-left">
            <Calendar size={18} class="header-icon cyan" />
            <h3>{monthNames[viewMonth]} {viewYear}</h3>
          </div>
          <div class="month-nav-btns">
            <button type="button" class="btn-month-nav" aria-label="Mês anterior" onclick={() => shiftMonth(-1)}>
              <ChevronLeft size={15} />
            </button>
            <button
              type="button"
              class="btn-today-nav"
              onclick={() => {
                const now = new Date();
                viewYear = now.getFullYear();
                viewMonth = now.getMonth();
                selectedDateKey = todayKey;
              }}
            >
              Hoje
            </button>
            <button type="button" class="btn-month-nav" aria-label="Próximo mês" onclick={() => shiftMonth(1)}>
              <ChevronRight size={15} />
            </button>
          </div>
        </div>

        <div class="mini-month-grid">
          <div class="weekdays-row">
            <span>Dom</span><span>Seg</span><span>Ter</span><span>Qua</span><span>Qui</span><span>Sex</span><span>Sáb</span>
          </div>
          <div class="days-grid">
            {#each calendarCells as cell, idx (`${viewYear}-${viewMonth}-${idx}`)}
              {#if cell.day === null}
                <div class="day-cell is-empty"></div>
              {:else}
                {@const dayEvents = cell.dateKey ? (eventsByDateKey.get(cell.dateKey) || []) : []}
                {@const hasOverdue = dayEvents.some((e) => e.isOverdue)}
                {@const hasStage = dayEvents.some((e) => e.source === 'stage')}
                {@const hasPub = dayEvents.some((e) => e.source === 'chapter')}
                <button
                  type="button"
                  class="day-cell"
                  class:is-today={cell.dateKey === todayKey}
                  class:is-selected={cell.dateKey === selectedDateKey}
                  class:has-event={dayEvents.length > 0}
                  class:has-overdue={hasOverdue}
                  onclick={() => {
                    selectedDateKey = selectedDateKey === cell.dateKey ? null : cell.dateKey;
                  }}
                  title={dayEvents.length > 0 ? `${dayEvents.length} compromisso(s) neste dia` : undefined}
                >
                  <span>{cell.day}</span>
                  {#if dayEvents.length > 0}
                    <div class="day-dots">
                      {#if hasOverdue}
                        <span class="dot overdue"></span>
                      {/if}
                      {#if hasStage}
                        <span class="dot due"></span>
                      {/if}
                      {#if hasPub}
                        <span class="dot pub"></span>
                      {/if}
                    </div>
                  {/if}
                </button>
              {/if}
            {/each}
          </div>
        </div>
      </section>

      <!-- Staff Availability List -->
      <section class="section-card mt">
        <div class="card-header">
          <div class="card-header-left">
            <User size={18} class="header-icon indigo" />
            <h3>Disponibilidade & Fila</h3>
          </div>
        </div>

        <div class="availability-list">
          {#each teamAvailability as m (m.uid || m.name)}
            <div class="avail-row">
              <div class="avail-user">
                <span class="status-dot {(m.availability_status || 'ACTIVE').toLowerCase()}"></span>
                {#if m.username}
                  <a href="/u/{m.username}" class="avail-link">{m.name}</a>
                {:else}
                  <span class="avail-name">{m.name}</span>
                {/if}
              </div>
              <div class="avail-right">
                <span class="avail-active-count">{m.activeCount} ativa{m.activeCount === 1 ? '' : 's'}</span>
                <span class="status-label {(m.availability_status || 'ACTIVE').toLowerCase()}">
                  {m.availability_status === 'ACTIVE'
                    ? 'Disponível'
                    : m.availability_status === 'BUSY'
                      ? 'Ocupado'
                      : m.availability_status === 'AWAY'
                        ? 'Ausente'
                        : 'Hiato'}
                </span>
              </div>
            </div>
          {/each}
        </div>
      </section>
    </div>
  </div>

  <!-- Event Detail Modal -->
  {#if selectedEvent}
    <div
      class="cal-modal-backdrop"
      role="presentation"
      onclick={(e) => {
        if (e.target === e.currentTarget) selectedEvent = null;
      }}
    >
      <div class="cal-modal-card" role="dialog" aria-modal="true" aria-labelledby="cal-event-modal-title">
        <header class="cal-modal-header">
          <div>
            <span class="ev-modal-kicker">{selectedEvent.stageName}</span>
            <h3 id="cal-event-modal-title">{selectedEvent.title}</h3>
          </div>
          <button type="button" class="btn-cal-close" aria-label="Fechar detalhes do evento" onclick={() => (selectedEvent = null)}>
            <X size={16} />
          </button>
        </header>

        <div class="cal-modal-meta-grid">
          <div class="cal-meta-box">
            <span>Responsável</span>
            {#if selectedEvent.assigneeUsername}
              <a href="/u/{selectedEvent.assigneeUsername}" class="cal-profile-link">
                {selectedEvent.assigneeName}
              </a>
            {:else}
              <strong>{selectedEvent.assigneeName}</strong>
            {/if}
          </div>
          <div class="cal-meta-box">
            <span>Status</span>
            <strong>{formatStatusBadge(selectedEvent)}</strong>
          </div>
          <div class="cal-meta-box">
            <span>Assumido em</span>
            <strong>{formatBrtDate(selectedEvent.claimedAt) || '—'}</strong>
          </div>
          <div class="cal-meta-box">
            <span>Prazo atual (BRT)</span>
            <strong>{formatBrtDate(selectedEvent.dueAt) || '—'}</strong>
          </div>
          {#if selectedEvent.maxDueBr}
            <div class="cal-meta-box">
              <span>Teto máximo (D+3)</span>
              <strong>{selectedEvent.maxDueBr}</strong>
            </div>
            <div class="cal-meta-box">
              <span>Prorrogações</span>
              <strong>{selectedEvent.extensionCount}</strong>
            </div>
          {/if}
        </div>

        {#if selectedEventTimeline.length > 0}
          <div class="cal-timeline-box">
            <h4><History size={13} /> Linha do tempo recente do capítulo</h4>
            <ul>
              {#each selectedEventTimeline as ev (ev.id)}
                <li>
                  <span class="tl-type">{ev.event_type}</span>
                  <span>{ev.user_name || 'Sistema'} · {ev.stage_slug || ''}</span>
                  <small>{formatBrtDate(ev.created_at) || ''}</small>
                </li>
              {/each}
            </ul>
          </div>
        {/if}

        <footer class="cal-modal-footer">
          <button type="button" class="btn-cal-secondary" onclick={() => (selectedEvent = null)}>
            Fechar
          </button>
          {#if onOpenChapter && selectedEvent.chapter}
            <button
              type="button"
              class="btn-cal-primary"
              onclick={() => {
                const target = selectedEvent?.chapter;
                selectedEvent = null;
                onOpenChapter?.(target);
              }}
            >
              <BookOpen size={14} />
              <span>Abrir capítulo</span>
              <ExternalLink size={12} />
            </button>
          {/if}
        </footer>
      </div>
    </div>
  {/if}
</div>

<style>
  .calendar-container {
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
  }

  .tab-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }

  .title {
    font-size: 1.25rem;
    font-weight: 700;
    color: #f8fafc;
    margin: 0;
  }

  .subtitle {
    font-size: 0.875rem;
    color: #94a3b8;
    margin: 0.25rem 0 0;
  }

  .summary-counters {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .counter-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 10px;
    border-radius: 9px;
    background: rgba(139, 92, 246, 0.14);
    border: 1px solid rgba(139, 92, 246, 0.3);
    color: #ddd6fe;
    font-size: 0.78rem;
  }

  .counter-pill.is-danger {
    background: rgba(239, 68, 68, 0.14);
    border-color: rgba(239, 68, 68, 0.3);
    color: #fecaca;
  }

  .cal-filters-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    padding: 10px 12px;
    background: #10121b;
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 12px;
  }

  .cal-search-wrap {
    flex: 1 1 220px;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 10px;
    border-radius: 8px;
    background: #090d16;
    border: 1px solid rgba(255, 255, 255, 0.1);
    color: #94a3b8;
  }

  .cal-search-wrap input {
    border: 0;
    background: transparent;
    color: #f8fafc;
    font-size: 0.82rem;
    width: 100%;
    outline: none;
  }

  .cal-select-group {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    color: #94a3b8;
  }

  .cal-select-group select {
    padding: 6px 9px;
    border-radius: 8px;
    background: #090d16;
    border: 1px solid rgba(255, 255, 255, 0.12);
    color: #e2e8f0;
    font-size: 0.78rem;
  }

  .calendar-layout {
    display: grid;
    grid-template-columns: 1fr;
    gap: 1.25rem;
  }

  @media (min-width: 900px) {
    .calendar-layout {
      grid-template-columns: 1.45fr 1fr;
      align-items: start;
    }
  }

  .section-card {
    background: #10121b;
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 14px;
    padding: 1.2rem;
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }

  .section-card.mt {
    margin-top: 1.25rem;
  }

  .card-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.6rem;
    flex-wrap: wrap;
  }

  .card-header-left {
    display: flex;
    align-items: center;
    gap: 0.55rem;
  }

  :global(.header-icon.warning) { color: #f59e0b; }
  :global(.header-icon.cyan) { color: #06b6d4; }
  :global(.header-icon.indigo) { color: #818cf8; }

  .card-header h3 {
    font-size: 1rem;
    font-weight: 600;
    color: #f1f5f9;
    margin: 0;
  }

  .btn-clear-day,
  .btn-today-nav,
  .btn-month-nav {
    padding: 4px 9px;
    border-radius: 7px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(255, 255, 255, 0.04);
    color: #cbd5e1;
    font-size: 0.74rem;
    font-weight: 600;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }

  .month-nav-btns {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }

  .empty-box {
    text-align: center;
    padding: 2.25rem 1rem;
    color: #94a3b8;
    font-size: 0.875rem;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.75rem;
  }

  :global(.check-empty) {
    color: #10b981;
  }

  .deadline-list {
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
  }

  .deadline-item {
    width: 100%;
    text-align: left;
    display: flex;
    align-items: center;
    gap: 0.9rem;
    background: rgba(255, 255, 255, 0.025);
    border: 1px solid rgba(255, 255, 255, 0.07);
    border-radius: 0.75rem;
    padding: 0.75rem 0.95rem;
    cursor: pointer;
    transition: border-color 0.15s ease, background 0.15s ease;
  }

  .deadline-item:hover {
    background: rgba(139, 92, 246, 0.1);
    border-color: rgba(167, 139, 250, 0.35);
  }

  .deadline-item.overdue {
    border-color: rgba(239, 68, 68, 0.38);
    background: rgba(239, 68, 68, 0.08);
  }

  .deadline-date {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    font-size: 0.76rem;
    font-weight: 700;
    color: #fbbf24;
    min-width: 96px;
    flex-shrink: 0;
  }

  .deadline-item.overdue .deadline-date {
    color: #fca5a5;
  }

  .deadline-info {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }

  .deadline-title-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .deadline-title {
    font-size: 0.87rem;
    font-weight: 600;
    color: #f1f5f9;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .ev-status-badge {
    font-size: 0.68rem;
    font-weight: 700;
    padding: 2px 7px;
    border-radius: 5px;
    background: rgba(139, 92, 246, 0.2);
    color: #ddd6fe;
    white-space: nowrap;
    flex-shrink: 0;
  }

  .ev-status-badge.is-overdue {
    background: rgba(239, 68, 68, 0.22);
    color: #fecaca;
  }

  .ev-status-badge.is-done {
    background: rgba(16, 185, 129, 0.2);
    color: #6ee7b7;
  }

  .deadline-meta {
    font-size: 0.75rem;
    color: #94a3b8;
  }

  .weekdays-row {
    display: grid;
    grid-template-columns: repeat(7, minmax(0, 1fr));
    text-align: center;
    font-size: 0.75rem;
    font-weight: 600;
    color: #64748b;
    margin-bottom: 0.45rem;
  }

  .days-grid {
    display: grid;
    grid-template-columns: repeat(7, minmax(0, 1fr));
    gap: 0.25rem;
  }

  .day-cell {
    aspect-ratio: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 2px;
    font-size: 0.8125rem;
    color: #94a3b8;
    border-radius: 0.45rem;
    border: 1px solid transparent;
    background: transparent;
    cursor: pointer;
  }

  .day-cell.is-empty {
    pointer-events: none;
  }

  .day-cell.has-event {
    background: rgba(139, 92, 246, 0.1);
    color: #e2e8f0;
  }

  .day-cell.is-selected {
    border-color: #a78bfa;
    background: rgba(139, 92, 246, 0.25);
    color: #ffffff;
  }

  .day-cell.is-today {
    background: #7c3aed;
    color: #ffffff;
    font-weight: 700;
  }

  .day-dots {
    display: flex;
    align-items: center;
    gap: 3px;
    line-height: 1;
  }

  .day-dots .dot {
    display: inline-block;
    width: 4px;
    height: 4px;
    border-radius: 50%;
  }

  .day-dots .dot.due { background: #fbbf24; }
  .day-dots .dot.pub { background: #38bdf8; }
  .day-dots .dot.overdue { background: #ef4444; }

  .availability-list {
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
  }

  .avail-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 0.85rem;
  }

  .avail-user,
  .avail-right {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .avail-active-count {
    font-size: 0.72rem;
    color: #94a3b8;
  }

  .avail-link {
    color: #e2e8f0;
    text-decoration: none;
    font-weight: 600;
  }

  .avail-link:hover {
    color: #c4b5fd;
    text-decoration: underline;
  }

  .status-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
  }

  .status-dot.active { background: #10b981; }
  .status-dot.busy { background: #f59e0b; }
  .status-dot.away { background: #64748b; }
  .status-dot.hiatus { background: #ef4444; }

  .avail-name {
    color: #e2e8f0;
  }

  .status-label {
    font-size: 0.75rem;
  }

  .status-label.active { color: #10b981; }
  .status-label.busy { color: #f59e0b; }
  .status-label.away { color: var(--scan-text-muted, #94a3b8); }
  .status-label.hiatus { color: #ef4444; }

  .cal-modal-backdrop {
    position: fixed;
    inset: 0;
    z-index: 120;
    background: rgba(2, 6, 23, 0.78);
    backdrop-filter: blur(6px);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
  }

  .cal-modal-card {
    width: min(520px, 100%);
    max-height: 90dvh;
    overflow-y: auto;
    background: #101522;
    border: 1px solid rgba(139, 92, 246, 0.32);
    border-radius: 16px;
    padding: 20px;
    color: #e2e8f0;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .cal-modal-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
  }

  .ev-modal-kicker {
    font-size: 0.72rem;
    font-weight: 700;
    text-transform: uppercase;
    color: #c4b5fd;
  }

  .cal-modal-header h3 {
    margin: 3px 0 0;
    font-size: 1.05rem;
    color: #f8fafc;
  }

  .btn-cal-close {
    width: 30px;
    height: 30px;
    border-radius: 8px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(255, 255, 255, 0.04);
    color: #94a3b8;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
  }

  .cal-modal-meta-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }

  .cal-meta-box {
    padding: 9px 11px;
    border-radius: 9px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.07);
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .cal-meta-box span {
    font-size: 0.68rem;
    color: #94a3b8;
    text-transform: uppercase;
  }

  .cal-meta-box strong,
  .cal-profile-link {
    font-size: 0.84rem;
    color: #f8fafc;
  }

  .cal-profile-link {
    font-weight: 700;
    color: #c4b5fd;
    text-decoration: none;
  }

  .cal-profile-link:hover {
    text-decoration: underline;
  }

  .cal-timeline-box {
    padding: 10px 12px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.025);
    border: 1px solid rgba(255, 255, 255, 0.06);
  }

  .cal-timeline-box h4 {
    margin: 0 0 8px;
    font-size: 0.78rem;
    display: flex;
    align-items: center;
    gap: 6px;
    color: #cbd5e1;
  }

  .cal-timeline-box ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .cal-timeline-box li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 0.75rem;
    color: #cbd5e1;
  }

  .tl-type {
    font-weight: 700;
    color: #a5b4fc;
  }

  .cal-modal-footer {
    display: flex;
    justify-content: flex-end;
    gap: 10px;
  }

  .btn-cal-secondary,
  .btn-cal-primary {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 8px 14px;
    border-radius: 9px;
    font-size: 0.82rem;
    font-weight: 700;
    cursor: pointer;
  }

  .btn-cal-secondary {
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: rgba(255, 255, 255, 0.05);
    color: #cbd5e1;
  }

  .btn-cal-primary {
    border: 1px solid rgba(167, 139, 250, 0.4);
    background: linear-gradient(135deg, #8b5cf6, #6d28d9);
    color: #ffffff;
  }

  @media (max-width: 768px) {
    .cal-select-group {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      width: 100%;
      gap: 6px;
    }

    .cal-select-group select {
      width: 100%;
      min-width: 0;
    }

    .deadline-item {
      flex-direction: column;
      align-items: stretch;
      gap: 0.4rem;
      padding: 0.7rem 0.8rem;
    }

    .deadline-date {
      min-width: 0;
    }

    .deadline-title {
      white-space: normal;
      line-height: 1.35;
    }
  }
</style>
