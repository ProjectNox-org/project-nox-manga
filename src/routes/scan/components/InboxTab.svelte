<script lang="ts">
  import {
    Inbox,
    CheckCircle2,
    Clock,
    ArrowRight,
    Check,
    AlertCircle,
    CheckCheck
  } from '@lucide/svelte';
  import { enhance } from '$app/forms';
  import { sanitizeSafeHttpUrl } from '$lib/scan-deadlines';

  let {
    notifications = [],
    tasks = [],
    applications = [],
    qcIssues = [],
    currentUserId = '',
    scanId = '',
    isOwnerOrAdmin = false,
    onSelectTab = (_tab: string, _opts?: { appId?: string }) => {},
    onUnreadCountChange = (_count: number) => {},
    onNotificationsRead = (_target: string) => {}
  }: {
    notifications?: any[];
    tasks?: any[];
    applications?: any[];
    qcIssues?: any[];
    currentUserId?: string;
    scanId?: string;
    isOwnerOrAdmin?: boolean;
    onSelectTab?: (tab: string, opts?: { appId?: string }) => void;
    onUnreadCountChange?: (count: number) => void;
    onNotificationsRead?: (target: string) => void;
  } = $props();
  $effect(() => {
    void currentUserId;
  });

  let selectedFilter = $state<'ALL' | 'ATTENTION' | 'UPDATES'>('ALL');
  let locallyReadIds = $state<Record<string, boolean>>({});
  let busyNotifId = $state<string | null>(null);
  let markingAll = $state(false);
  let readError = $state('');

  function isSafeDeepLink(rawLink?: string | null): string | null {
    if (!rawLink || typeof rawLink !== 'string') return null;
    const trimmed = rawLink.trim();
    if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed;
    return sanitizeSafeHttpUrl(trimmed);
  }

  let unreadNotifications = $derived(
    (notifications || []).filter((n: any) => !n.is_read && !locallyReadIds[n.id])
  );

  async function markNotificationRead(notificationId?: string) {
    if (!scanId) return;
    readError = '';
    if (notificationId) {
      busyNotifId = notificationId;
    } else {
      markingAll = true;
    }
    try {
      const payload = notificationId
        ? { scanId, notificationId }
        : { scanId, markAll: true };
      const res = await fetch('/api/scan/notifications/read', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const resData = await res.json().catch(() => ({}));
      if (!res.ok || !resData?.ok) {
        readError = resData?.error || 'Não foi possível marcar como lida.';
        return;
      }
      if (notificationId) {
        locallyReadIds = { ...locallyReadIds, [notificationId]: true };
      } else {
        const nextMap: Record<string, boolean> = { ...locallyReadIds };
        for (const n of notifications || []) {
          if (n?.id) nextMap[n.id] = true;
        }
        locallyReadIds = nextMap;
      }
      const nextUnread = typeof resData.unreadCount === 'number'
        ? resData.unreadCount
        : (notifications || []).filter((n: any) => !n.is_read && !locallyReadIds[n.id]).length;
      onUnreadCountChange(nextUnread);
      onNotificationsRead(notificationId || 'ALL');
      try {
        if (typeof BroadcastChannel !== 'undefined') {
          const bc = new BroadcastChannel('nox_notifications');
          bc.postMessage({ type: 'SCAN_NOTIF_READ', scanId, target: notificationId || 'ALL', unreadCount: nextUnread });
          bc.close();
        }
      } catch {
        // ignore BroadcastChannel failures in restricted contexts
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('nox:scan-notifications-updated', { detail: { scanId, unreadCount: nextUnread } }));
      }
    } catch {
      readError = 'Falha de rede ao atualizar notificações.';
    } finally {
      busyNotifId = null;
      markingAll = false;
    }
  }

  // Derive Attention items:
  // 1. Unassigned tasks
  // 2. Pending applications
  // 3. Open QC issues
  // 4. Unread notifications of type MENTION / ROLE_MENTION / TASK_ASSIGNED
  let attentionItems = $derived(() => {
    const list: any[] = [];

    // Pending applications for owner/admin
    if (isOwnerOrAdmin) {
      for (const app of applications.filter((a: any) => ['PENDING', 'UNDER_REVIEW'].includes(a.status))) {
        const applicantName =
          app.members?.display_name ||
          app.members?.username ||
          app.applicant?.display_name ||
          app.applicant?.username ||
          'Candidato';
        const openingTitle =
          app.scan_recruitment_openings?.title ||
          app.scan_positions?.name ||
          app.opening?.title ||
          'Staff';
        list.push({
          id: `app-${app.id}`,
          type: 'APPLICATION',
          priority: 'HIGH',
          title: `Nova Candidatura: ${applicantName}`,
          desc: `Candidatou-se para a vaga de ${openingTitle}.`,
          date: app.created_at,
          actionLabel: 'Avaliar Candidatura',
          actionTab: 'candidaturas',
          appId: app.id,
          badge: 'Recrutamento'
        });
      }
    }

    // Unassigned tasks
    for (const task of tasks.filter((t: any) => !t.assigned_to && t.status !== 'DONE')) {
      list.push({
        id: `task-unassigned-${task.id}`,
        type: 'TASK_UNASSIGNED',
        priority: task.priority === 'URGENT' ? 'URGENT' : 'NORMAL',
        title: `Tarefa sem Responsável: ${task.title}`,
        desc: task.description || 'Nenhum membro assumiu esta tarefa ainda.',
        date: task.created_at,
        actionLabel: 'Assumir Tarefa',
        actionTab: 'tasks',
        taskId: task.id,
        badge: 'Tarefa'
      });
    }

    // Open QC Issues
    for (const qc of qcIssues.filter((q: any) => q.status === 'OPEN')) {
      list.push({
        id: `qc-${qc.id}`,
        type: 'QC_OPEN',
        priority: 'HIGH',
        title: `QC Pendente — Pág. ${qc.page_number} (${qc.issue_type})`,
        desc: qc.description,
        date: qc.created_at,
        actionLabel: 'Inspecionar QC',
        actionTab: 'qc',
        badge: 'Qualidade'
      });
    }

    // All unread notifications in this scan
    for (const notif of unreadNotifications) {
      const badge =
        notif.type === 'ROLE_MENTION'
          ? 'Cargo'
          : notif.type === 'MENTION'
            ? 'Menção'
            : notif.type === 'CHAPTER_CHAT'
              ? 'Chat'
              : notif.type === 'QC_REWORK'
                ? 'Correção'
                : notif.type === 'DEADLINE_EXPIRED' || notif.type === 'DEADLINE_REMINDER'
                  ? 'Prazo'
                  : 'Aviso';
      list.push({
        id: `notif-${notif.id}`,
        notificationId: notif.id,
        type: notif.type,
        priority: notif.type === 'QC_REWORK' || notif.type === 'DEADLINE_EXPIRED' ? 'HIGH' : 'NORMAL',
        title: notif.title,
        desc: notif.body,
        date: notif.created_at,
        actionLabel: 'Abrir',
        deepLink: isSafeDeepLink(notif.deep_link),
        badge
      });
    }

    return list.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  });

  // Other updates: completed tasks, read notices
  let updateItems = $derived(() => {
    const list: any[] = [];
    for (const notif of notifications.filter((n: any) => n.is_read || locallyReadIds[n.id])) {
      list.push({
        id: `notif-update-${notif.id}`,
        title: notif.title,
        desc: notif.body,
        date: notif.created_at,
        badge: 'Lida'
      });
    }

    for (const task of tasks.filter((t: any) => t.status === 'DONE').slice(0, 8)) {
      list.push({
        id: `task-done-${task.id}`,
        title: `Tarefa Concluída: ${task.title}`,
        desc: `Finalizada por ${task.assignee?.display_name || 'Membro'}.`,
        date: task.completed_at || task.updated_at,
        badge: 'Produção'
      });
    }

    return list.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()).slice(0, 15);
  });
</script>

<div class="inbox-module-root">
  <div class="inbox-header-bar">
    <div class="inbox-title-cluster">
      <div class="inbox-icon-wrap">
        <Inbox size={20} />
      </div>
      <div class="inbox-heading-copy">
        <h2 class="inbox-main-title">Inbox da Scan & Triagem</h2>
        <p class="inbox-subtitle">Demandas urgentes, menções à sua função e itens que exigem ação direta da equipe.</p>
      </div>
    </div>

    {#if scanId && unreadNotifications.length > 0}
      <button
        type="button"
        class="btn-mark-all-read"
        disabled={markingAll}
        onclick={() => markNotificationRead()}
      >
        <CheckCheck size={14} />
        <span>{markingAll ? 'Marcando...' : `Marcar todas (${unreadNotifications.length})`}</span>
      </button>
    {/if}
  </div>

  <div class="inbox-toolbar-row">
    <div class="inbox-filter-strip">
      <button
        type="button"
        class="filter-tab-btn"
        class:active={selectedFilter === 'ALL'}
        onclick={() => (selectedFilter = 'ALL')}
      >
        Todas ({attentionItems().length + updateItems().length})
      </button>
      <button
        type="button"
        class="filter-tab-btn"
        class:active={selectedFilter === 'ATTENTION'}
        onclick={() => (selectedFilter = 'ATTENTION')}
      >
        <span class="tab-lbl-desktop">Atenção Requerida</span><span class="tab-lbl-mobile">Urgentes</span> ({attentionItems().length})
      </button>
      <button
        type="button"
        class="filter-tab-btn"
        class:active={selectedFilter === 'UPDATES'}
        onclick={() => (selectedFilter = 'UPDATES')}
      >
        <span class="tab-lbl-desktop">Atualizações Gerais</span><span class="tab-lbl-mobile">Gerais</span> ({updateItems().length})
      </button>
    </div>
  </div>

  {#if readError}
    <div class="inbox-read-error" role="alert">
      <AlertCircle size={15} />
      <span>{readError}</span>
    </div>
  {/if}

  <div class="inbox-sections-scroll">
    <!-- SECTION: PRECISA DA SUA ATENÇÃO -->
    {#if selectedFilter === 'ALL' || selectedFilter === 'ATTENTION'}
      <section class="inbox-section">
        <div class="section-title-strip attention">
          <AlertCircle size={16} />
          <h3 class="section-label">PRECISA DA SUA ATENÇÃO ({attentionItems().length})</h3>
        </div>

        {#if attentionItems().length === 0}
          <div class="inbox-zero-state">
            <CheckCircle2 size={32} class="zero-icon" />
            <p class="zero-text">Tudo em dia! Nenhuma pendência crítica requerendo ação agora.</p>
          </div>
        {:else}
          <div class="inbox-cards-grid">
            {#each attentionItems() as item (item.id)}
              <div class="inbox-item-card" class:prio-urgent={item.priority === 'URGENT'}>
                <div class="item-badge-row">
                  <span class="item-type-badge">{item.badge}</span>
                  <span class="item-time">{new Date(item.date).toLocaleDateString('pt-BR')} {new Date(item.date).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}</span>
                </div>

                <h4 class="item-title">{item.title}</h4>
                <p class="item-desc">{item.desc}</p>

                <div class="item-actions-row">
                  {#if item.taskId}
                    <!-- Claim Task Form -->
                    <form method="POST" action="?/claimTask" use:enhance>
                      <input type="hidden" name="taskId" value={item.taskId} />
                      <button type="submit" class="btn-action-primary">
                        <Check size={13} />
                        <span>Assumir Tarefa</span>
                      </button>
                    </form>
                  {:else if item.actionTab}
                    <button
                      type="button"
                      class="btn-action-primary"
                      onclick={() => onSelectTab(item.actionTab, item.appId ? { appId: item.appId } : undefined)}
                    >
                      <span>{item.actionLabel}</span>
                      <ArrowRight size={13} />
                    </button>
                  {:else if item.deepLink}
                    <a href={item.deepLink} class="btn-action-primary">
                      <span>{item.actionLabel}</span>
                      <ArrowRight size={13} />
                    </a>
                  {/if}
                  {#if scanId && item.notificationId}
                    <button
                      type="button"
                      class="btn-mark-one-read"
                      disabled={busyNotifId === item.notificationId || markingAll}
                      onclick={() => markNotificationRead(item.notificationId)}
                    >
                      <Check size={13} />
                      <span>{busyNotifId === item.notificationId ? 'Salvando...' : 'Marcar lida'}</span>
                    </button>
                  {/if}
                </div>
              </div>
            {/each}
          </div>
        {/if}
      </section>
    {/if}

    <!-- SECTION: OUTRAS ATUALIZAÇÕES -->
    {#if selectedFilter === 'ALL' || selectedFilter === 'UPDATES'}
      <section class="inbox-section">
        <div class="section-title-strip">
          <Clock size={16} />
          <h3 class="section-label">OUTRAS ATUALIZAÇÕES & HISTÓRICO ({updateItems().length})</h3>
        </div>

        {#if updateItems().length === 0}
          <div class="inbox-zero-state">
            <p class="zero-text">Nenhuma outra atualização recente.</p>
          </div>
        {:else}
          <div class="updates-timeline">
            {#each updateItems() as item (item.id)}
              <div class="update-timeline-row">
                <div class="timeline-dot"></div>
                <div class="update-content">
                  <div class="update-header">
                    <span class="update-title">{item.title}</span>
                    <span class="update-time">{new Date(item.date).toLocaleDateString('pt-BR')}</span>
                  </div>
                  <p class="update-desc">{item.desc}</p>
                </div>
              </div>
            {/each}
          </div>
        {/if}
      </section>
    {/if}
  </div>
</div>

<style>
  .inbox-module-root {
    display: flex;
    flex-direction: column;
    gap: 1.1rem;
    max-width: 980px;
  }

  .inbox-header-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 0.9rem;
    padding-bottom: 1rem;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  }

  .inbox-title-cluster {
    display: flex;
    align-items: flex-start;
    gap: 0.85rem;
    min-width: 0;
    flex: 1 1 280px;
  }

  .inbox-heading-copy {
    min-width: 0;
  }

  .inbox-icon-wrap {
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

  .inbox-main-title {
    margin: 0;
    font-size: 1.25rem;
    font-weight: 700;
    color: #f8fafc;
    letter-spacing: -0.01em;
    word-spacing: 0.03em;
  }

  .inbox-subtitle {
    font-size: 0.84rem;
    color: #94a3b8;
    margin: 0.25rem 0 0;
  }

  .inbox-toolbar-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 0.75rem;
  }

  .inbox-filter-strip {
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem;
    background: #10121b;
    padding: 0.28rem;
    border-radius: 10px;
    border: 1px solid rgba(255, 255, 255, 0.08);
  }

  .tab-lbl-mobile {
    display: none;
  }

  @media (max-width: 560px) {
    .tab-lbl-desktop {
      display: none;
    }

    .tab-lbl-mobile {
      display: inline;
    }
  }

  .filter-tab-btn {
    background: transparent;
    border: none;
    color: #94a3b8;
    padding: 0.42rem 0.78rem;
    border-radius: 7px;
    font-size: 0.78rem;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
    transition: all 0.15s ease;
  }

  .filter-tab-btn:hover {
    color: #ffffff;
  }

  .filter-tab-btn.active {
    background: rgba(139, 92, 246, 0.2);
    color: #ede9fe;
  }

  .inbox-sections-scroll {
    display: flex;
    flex-direction: column;
    gap: 1.35rem;
  }

  .inbox-section {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .section-title-strip {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    color: #94a3b8;
  }

  .section-title-strip.attention {
    color: #fbbf24;
  }

  .section-label {
    font-size: 0.75rem;
    font-weight: 700;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    margin: 0;
  }

  .inbox-zero-state {
    padding: 2rem;
    text-align: center;
    background: #10121b;
    border: 1px dashed rgba(255, 255, 255, 0.12);
    border-radius: 12px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.5rem;
  }

  .zero-icon {
    color: #4ade80;
  }

  .zero-text {
    font-size: 0.875rem;
    color: #94a3b8;
  }

  /* Vertical triage feed replacing ragged 3-col cards */
  .inbox-cards-grid {
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
  }

  .inbox-item-card {
    background: #10121b;
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 12px;
    padding: 0.95rem 1.1rem;
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
    transition: border-color 0.15s ease, background-color 0.15s ease;
  }

  .inbox-item-card:hover {
    border-color: rgba(139, 92, 246, 0.35);
    background: #141724;
  }

  .inbox-item-card.prio-urgent {
    border-left: 3px solid #f87171;
  }

  .item-badge-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    margin-bottom: 0.1rem;
  }

  .item-type-badge {
    font-size: 0.6875rem;
    font-weight: 700;
    text-transform: uppercase;
    background: #18181b;
    color: #818cf8;
    padding: 0.15rem 0.45rem;
    border-radius: 4px;
  }

  .item-time {
    font-size: 0.6875rem;
    color: #71717a;
  }

  .item-title {
    font-size: 0.9375rem;
    font-weight: 600;
    color: #f4f4f5;
    margin-bottom: 0.35rem;
  }

  .item-desc {
    font-size: 0.8125rem;
    color: #a1a1aa;
    line-height: 1.45;
    margin-bottom: 1rem;
  }

  .item-actions-row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .btn-action-primary {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    background: #4f46e5;
    border: none;
    border-radius: 6px;
    color: #ffffff;
    padding: 0.35rem 0.75rem;
    font-size: 0.75rem;
    font-weight: 600;
    cursor: pointer;
    text-decoration: none;
    transition: background 0.15s ease;
  }

  .btn-action-primary:hover {
    background: #4338ca;
  }

  /* Timeline */
  .updates-timeline {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    border-left: 2px solid #27272a;
    padding-left: 1.25rem;
    margin-left: 0.5rem;
  }

  .update-timeline-row {
    position: relative;
    display: flex;
    flex-direction: column;
  }

  .timeline-dot {
    position: absolute;
    left: -1.5rem;
    top: 0.35rem;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: #6366f1;
  }

  .update-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }

  .update-title {
    font-size: 0.8125rem;
    font-weight: 600;
    color: #e4e4e7;
  }

  .update-time {
    font-size: 0.6875rem;
    color: #71717a;
  }

  .update-desc {
    font-size: 0.75rem;
    color: #a1a1aa;
    margin-top: 0.15rem;
  }

  .btn-mark-all-read {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.45rem 0.85rem;
    border-radius: 8px;
    border: 1px solid rgba(99, 102, 241, 0.4);
    background: rgba(99, 102, 241, 0.14);
    color: #c7d2fe;
    font-size: 0.76rem;
    font-weight: 600;
    cursor: pointer;
    min-height: 36px;
  }

  .btn-mark-all-read:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }

  .inbox-read-error {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.65rem 0.9rem;
    border-radius: 8px;
    background: rgba(239, 68, 68, 0.14);
    border: 1px solid rgba(239, 68, 68, 0.35);
    color: #fca5a5;
    font-size: 0.8rem;
  }

  .btn-mark-one-read {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    padding: 0.35rem 0.7rem;
    border-radius: 6px;
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: rgba(255, 255, 255, 0.05);
    color: #e4e4e7;
    font-size: 0.74rem;
    font-weight: 600;
    cursor: pointer;
  }

  .btn-mark-one-read:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  @media (max-width: 640px) {
    .inbox-filter-strip {
      flex-wrap: wrap;
      width: 100%;
    }
    .filter-tab-btn {
      flex: 1 1 auto;
      text-align: center;
      min-height: 44px;
    }
    .btn-mark-all-read,
    .btn-mark-one-read,
    .btn-action-primary {
      min-height: 44px;
    }
  }
</style>
