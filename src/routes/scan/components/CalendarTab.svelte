<script lang="ts">
  import { SvelteSet } from 'svelte/reactivity';
  import {
    Clock,
    CheckCircle2,
    User,
    ChevronLeft,
    ChevronRight,
    Sparkles
  } from '@lucide/svelte';

  let { tasks = [], chapters = [], team = [] } = $props();

  let today = new Date();
  let currentMonth = $state(today.getMonth());
  let currentYear = $state(today.getFullYear());

  const MONTH_NAMES = [
    'Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho',
    'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'
  ];

  function prevMonth() {
    if (currentMonth === 0) {
      currentMonth = 11;
      currentYear--;
    } else {
      currentMonth--;
    }
  }

  function nextMonth() {
    if (currentMonth === 11) {
      currentMonth = 0;
      currentYear++;
    } else {
      currentMonth++;
    }
  }

  function formatPriorityLabel(p: string | undefined): string {
    const key = String(p || 'NORMAL').toUpperCase();
    if (key === 'URGENT') return 'Urgente';
    if (key === 'HIGH') return 'Alta';
    if (key === 'MEDIUM') return 'Média';
    if (key === 'LOW') return 'Baixa';
    return 'Normal';
  }

  // Real month grid computation (Sunday-first offset + real day count)
  let tasksWithDeadlines = $derived(
    tasks
      .filter((t: any) => t.due_at && t.status !== 'DONE' && t.status !== 'CANCELLED')
      .sort((a: any, b: any) => new Date(a.due_at).getTime() - new Date(b.due_at).getTime())
  );

  let monthGrid = $derived.by(() => {
    const firstWeekday = new Date(currentYear, currentMonth, 1).getDay();
    const totalDays = new Date(currentYear, currentMonth + 1, 0).getDate();
    const dueDays = new SvelteSet<number>();
    const pubDays = new SvelteSet<number>();
    for (const t of tasksWithDeadlines) {
      const d = new Date(t.due_at);
      if (d.getFullYear() === currentYear && d.getMonth() === currentMonth) {
        dueDays.add(d.getDate());
      }
    }
    for (const ch of chapters || []) {
      if (!ch.published_at) continue;
      const d = new Date(ch.published_at);
      if (d.getFullYear() === currentYear && d.getMonth() === currentMonth) {
        pubDays.add(d.getDate());
      }
    }
    return {
      offset: Array.from({ length: firstWeekday }, (_, i) => i),
      days: Array.from({ length: totalDays }, (_, i) => {
        const day = i + 1;
        return {
          day,
          isToday: day === today.getDate() && currentMonth === today.getMonth() && currentYear === today.getFullYear(),
          hasDue: dueDays.has(day),
          hasPub: pubDays.has(day)
        };
      })
    };
  });

  let recentChapters = $derived(
    chapters
      .filter((c: any) => c.published_at)
      .slice(0, 10)
  );
</script>

<div class="calendar-tab">
  <div class="tab-header">
    <div>
      <h2 class="title">Calendário & Prazos da Equipe</h2>
      <p class="subtitle">Acompanhamento de entregas de capítulos, etapas de produção e datas-limite.</p>
    </div>
  </div>

  <div class="calendar-layout">
    <!-- Main Column: Upcoming Deliveries & Deadlines -->
    <div class="deadlines-col">
      <div class="section-card">
        <div class="card-header">
          <Clock size={18} class="header-icon warning" />
          <h3>Próximos Prazos de Tarefas ({tasksWithDeadlines.length})</h3>
        </div>

        {#if tasksWithDeadlines.length === 0}
          <div class="empty-box">
            <CheckCircle2 size={36} class="check-empty" />
            <p>Nenhuma tarefa com prazo pendente para os próximos dias.</p>
          </div>
        {:else}
          <div class="deadline-list">
            {#each tasksWithDeadlines as task (task.id)}
              {@const assignee = team.find((m: any) => m.id === task.assigned_to)}
              {@const isOverdue = new Date(task.due_at) < new Date()}
              <div class="deadline-item {isOverdue ? 'overdue' : ''}">
                <div class="item-date">
                  <span class="day">{new Date(task.due_at).getDate()}</span>
                  <span class="month">{MONTH_NAMES[new Date(task.due_at).getMonth()].substring(0, 3)}</span>
                </div>
                <div class="item-details">
                  <span class="item-title">{task.title}</span>
                  <div class="item-meta">
                    <span class="prio-tag {task.priority.toLowerCase()}">{formatPriorityLabel(task.priority)}</span>
                    {#if assignee}
                      <span class="assignee-tag">
                        <User size={12} /> {assignee.display_name || assignee.username}
                      </span>
                    {/if}
                    {#if isOverdue}
                      <span class="overdue-tag">Atrasado</span>
                    {/if}
                  </div>
                </div>
              </div>
            {/each}
          </div>
        {/if}
      </div>

      <!-- Recent Publications History -->
      <div class="section-card mt">
        <div class="card-header">
          <Sparkles size={18} class="header-icon cyan" />
          <h3>Últimas Publicações Realizadas</h3>
        </div>

        <div class="deadline-list">
          {#each recentChapters as chapter (chapter.id)}
            <div class="deadline-item done">
              <div class="item-date">
                <span class="day">{new Date(chapter.published_at).getDate()}</span>
                <span class="month">{MONTH_NAMES[new Date(chapter.published_at).getMonth()].substring(0, 3)}</span>
              </div>
              <div class="item-details">
                <span class="item-title">{chapter.works?.title} - Cap. #{chapter.number}</span>
                <div class="item-meta">
                  <span class="item-subtitle">{chapter.title || 'Lançado no site'}</span>
                  <span class="views-tag">{chapter.views_total || 0} {(chapter.views_total || 0) === 1 ? 'visualização' : 'visualizações'}</span>
                </div>
              </div>
            </div>
          {/each}
        </div>
      </div>
    </div>

    <!-- Right Column: Month View & Availability -->
    <div class="sidebar-col">
      <!-- Calendar Navigator -->
      <div class="section-card">
        <div class="month-navigator">
          <h4>{MONTH_NAMES[currentMonth]} {currentYear}</h4>
          <div class="nav-btns">
            <button class="nav-btn" onclick={prevMonth}><ChevronLeft size={16} /></button>
            <button class="nav-btn" onclick={nextMonth}><ChevronRight size={16} /></button>
          </div>
        </div>

        <div class="mini-calendar">
          <div class="day-names">
            <span>D</span><span>S</span><span>T</span><span>Q</span><span>Q</span><span>S</span><span>S</span>
          </div>
          <!-- Real calendar month grid with weekday offset & event dots -->
          <div class="days-grid">
            {#each monthGrid.offset as slot (slot)}
              <div class="day-cell is-empty" aria-hidden="true"></div>
            {/each}
            {#each monthGrid.days as cell (cell.day)}
              <div
                class="day-cell"
                class:is-today={cell.isToday}
                class:has-event={cell.hasDue || cell.hasPub}
                title={cell.hasDue ? 'Prazo de tarefa neste dia' : cell.hasPub ? 'Capítulo publicado neste dia' : undefined}
              >
                <span>{cell.day}</span>
                {#if cell.hasDue || cell.hasPub}
                  <span class="day-dots">
                    {#if cell.hasDue}<i class="dot due"></i>{/if}
                    {#if cell.hasPub}<i class="dot pub"></i>{/if}
                  </span>
                {/if}
              </div>
            {/each}
          </div>
        </div>
      </div>

      <!-- Member Availability Status -->
      <div class="section-card mt">
        <div class="card-header">
          <User size={18} class="header-icon indigo" />
          <h3>Status de Disponibilidade</h3>
        </div>

        <div class="availability-list">
          {#each team as member (member.id || member.user_id || member.username)}
            <div class="avail-row">
              <div class="avail-user">
                <span class="status-dot {member.availability_status?.toLowerCase() || 'active'}"></span>
                <span class="avail-name">{member.display_name || member.username}</span>
              </div>
              <span class="status-label {member.availability_status?.toLowerCase() || 'active'}">
                {member.availability_status === 'BUSY' ? 'Ocupado' :
                 member.availability_status === 'AWAY' ? 'Ausente' :
                 member.availability_status === 'HIATUS' ? 'Em Hiato' : 'Disponível'}
              </span>
            </div>
          {/each}
        </div>
      </div>
    </div>
  </div>
</div>

<style>
  .calendar-tab {
    display: flex;
    flex-direction: column;
    gap: 1.5rem;
  }

  .tab-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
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

  .calendar-layout {
    display: grid;
    grid-template-columns: 1fr;
    gap: 1.5rem;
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
    padding: 1.25rem;
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }

  .section-card.mt {
    margin-top: 1.5rem;
  }

  .card-header {
    display: flex;
    align-items: center;
    gap: 0.6rem;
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

  .empty-box {
    text-align: center;
    padding: 2.5rem 1rem;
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
    display: flex;
    align-items: center;
    gap: 1rem;
    background: rgba(0, 0, 0, 0.25);
    border: 1px solid rgba(255, 255, 255, 0.06);
    border-radius: 0.75rem;
    padding: 0.75rem 1rem;
  }

  .deadline-item.overdue {
    border-color: rgba(239, 68, 68, 0.3);
    background: rgba(239, 68, 68, 0.05);
  }

  .item-date {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    width: 44px;
    height: 44px;
    background: rgba(255, 255, 255, 0.06);
    border-radius: 0.5rem;
    flex-shrink: 0;
  }

  .item-date .day {
    font-size: 1rem;
    font-weight: 700;
    color: #f8fafc;
    line-height: 1;
  }

  .item-date .month {
    font-size: 0.65rem;
    color: #94a3b8;
    text-transform: uppercase;
  }

  .item-details {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    flex: 1;
  }

  .item-title {
    font-size: 0.875rem;
    font-weight: 600;
    color: #f1f5f9;
  }

  .item-meta {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
  }

  .prio-tag {
    font-size: 0.65rem;
    font-weight: 700;
    padding: 0.1rem 0.35rem;
    border-radius: 0.25rem;
    text-transform: uppercase;
  }

  .prio-tag.urgent { background: rgba(239, 68, 68, 0.2); color: #f87171; }
  .prio-tag.high { background: rgba(245, 158, 11, 0.2); color: #fbbf24; }
  .prio-tag.normal { background: rgba(99, 102, 241, 0.2); color: #818cf8; }
  .prio-tag.low { background: rgba(100, 116, 139, 0.2); color: #94a3b8; }

  .assignee-tag {
    display: flex;
    align-items: center;
    gap: 0.25rem;
    font-size: 0.75rem;
    color: #cbd5e1;
  }

  .overdue-tag {
    font-size: 0.65rem;
    font-weight: 700;
    color: #ef4444;
    background: rgba(239, 68, 68, 0.15);
    padding: 0.1rem 0.35rem;
    border-radius: 0.25rem;
  }

  .item-subtitle {
    font-size: 0.75rem;
    color: #94a3b8;
  }

  .views-tag {
    font-size: 0.75rem;
    color: #06b6d4;
  }

  /* Month Navigator */
  .month-navigator {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }

  .month-navigator h4 {
    font-size: 1rem;
    color: #f1f5f9;
    margin: 0;
  }

  .nav-btns {
    display: flex;
    gap: 0.25rem;
  }

  .nav-btn {
    background: rgba(255, 255, 255, 0.08);
    border: none;
    color: #cbd5e1;
    border-radius: 0.375rem;
    padding: 0.35rem;
    cursor: pointer;
  }

  .mini-calendar {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  .day-names {
    display: grid;
    grid-template-columns: repeat(7, minmax(0, 1fr));
    text-align: center;
    font-size: 0.75rem;
    font-weight: 700;
    color: var(--scan-text-muted, #94a3b8);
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
    position: relative;
  }

  .day-cell.is-empty {
    pointer-events: none;
  }

  .day-cell.has-event {
    background: rgba(139, 92, 246, 0.08);
    color: #e2e8f0;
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

  .day-dots .dot.due {
    background: #fbbf24;
  }

  .day-dots .dot.pub {
    background: #38bdf8;
  }

  /* Availability List */
  .availability-list {
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
  }

  .avail-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 0.875rem;
  }

  .avail-user {
    display: flex;
    align-items: center;
    gap: 0.5rem;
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
</style>
