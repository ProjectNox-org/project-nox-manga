<script lang="ts">
  import {
    Inbox,
    CheckCircle2,
    Clock,
    ArrowRight,
    Check,
    AlertCircle,
    CheckCheck,
    Trash2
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
  let locallyDeletedIds = $state<Record<string, boolean>>({});
  let busyNotifId = $state<string | null>(null);
  let markingAll = $state(false);
  let clearingMode = $state<'read' | 'unread' | 'all' | null>(null);
  let confirmClearMode = $state<'read' | 'unread' | 'all' | null>(null);
  let readError = $state('');

  function isSafeDeepLink(rawLink?: string | null): string | null {
    if (!rawLink || typeof rawLink !== 'string') return null;
    const trimmed = rawLink.trim();
    if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed;
    return sanitizeSafeHttpUrl(trimmed);
  }

  let visibleNotifications = $derived(
    (notifications || []).filter((n: any) => !locallyDeletedIds[n.id])
  );

  let unreadNotifications = $derived(
    visibleNotifications.filter((n: any) => !n.is_read && !locallyReadIds[n.id])
  );

  let readNotifications = $derived(
    visibleNotifications.filter((n: any) => Boolean(n.is_read || locallyReadIds[n.id]))
  );

  function emitScanNotifSync(nextUnread: number, target: string, bcType: 'SCAN_NOTIF_READ' | 'SCAN_NOTIF_CLEARED') {
    onUnreadCountChange(nextUnread);
    onNotificationsRead(target);
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        const bc = new BroadcastChannel('nox_notifications');
        bc.postMessage({ type: bcType, scanId, target, unreadCount: nextUnread });
        bc.close();
      }
    } catch {
      // ignore BroadcastChannel failures in restricted contexts
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('nox:scan-notifications-updated', { detail: { scanId, unreadCount: nextUnread } }));
    }
  }

  async function clearScanNotifications(mode: 'one' | 'read' | 'unread' | 'all', notificationId?: string) {
    if (!scanId) return;
    if (mode === 'one' && !notificationId) return;

    readError = '';
    if (mode === 'one' && notificationId) {
      busyNotifId = notificationId;
    } else if (mode !== 'one') {
      clearingMode = mode;
    }

    try {
      const res = await fetch('/api/scan/notifications/clear', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scanId, mode, ...(notificationId ? { notificationId } : {}) })
      });
      const resData = await res.json().catch(() => ({}));
      if (!res.ok || !resData?.ok) {
        readError = resData?.error || 'Não foi possível limpar notificações.';
        return;
      }

      const nextDeleted: Record<string, boolean> = { ...locallyDeletedIds };
      if (mode === 'one' && notificationId) {
        nextDeleted[notificationId] = true;
      } else if (mode === 'read') {
        for (const n of readNotifications) {
          if (n?.id) nextDeleted[n.id] = true;
        }
      } else if (mode === 'unread') {
        for (const n of unreadNotifications) {
          if (n?.id) nextDeleted[n.id] = true;
        }
      } else if (mode === 'all') {
        for (const n of visibleNotifications) {
          if (n?.id) nextDeleted[n.id] = true;
        }
      }
      locallyDeletedIds = nextDeleted;

      const remainingUnread = visibleNotifications.filter(
        (n: any) => !nextDeleted[n.id] && !n.is_read && !locallyReadIds[n.id]
      ).length;
      const nextUnread = typeof resData.unreadCount === 'number' ? resData.unreadCount : remainingUnread;
      emitScanNotifSync(nextUnread, notificationId || mode.toUpperCase(), 'SCAN_NOTIF_CLEARED');
    } catch {
      readError = 'Falha de rede ao limpar notificações.';
    } finally {
      busyNotifId = null;
      clearingMode = null;
      confirmClearMode = null;
    }
  }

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
        : visibleNotifications.filter((n: any) => !n.is_read && !locallyReadIds[n.id]).length;
      emitScanNotifSync(nextUnread, notificationId || 'ALL', 'SCAN_NOTIF_READ');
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
    for (const notif of readNotifications) {
      list.push({
        id: `notif-update-${notif.id}`,
        notificationId: notif.id,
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

    <div class="inbox-header-actions">
      {#if scanId && unreadNotifications.length > 0}
        <button
          type="button"
          class="btn-mark-all-read"
          disabled={markingAll || Boolean(clearingMode)}
          onclick={() => markNotificationRead()}
        >
          <CheckCheck size={14} />
          <span>{markingAll ? 'Marcando...' : `Marcar todas (${unreadNotifications.length})`}</span>
        </button>
      {/if}

      {#if scanId && visibleNotifications.length > 0}
        <div class="inbox-clear-group" role="group" aria-label="Limpar notificações pessoais">
          <button
            type="button"
            class="btn-clear-notifs"
            disabled={readNotifications.length === 0 || Boolean(clearingMode) || markingAll}
            onclick={() => (confirmClearMode = 'read')}
          >
            <Trash2 size={13} />
            <span>Limpar lidas ({readNotifications.length})</span>
          </button>
          <button
            type="button"
            class="btn-clear-notifs"
            disabled={unreadNotifications.length === 0 || Boolean(clearingMode) || markingAll}
            onclick={() => (confirmClearMode = 'unread')}
          >
            <Trash2 size={13} />
            <span>Limpar não lidas ({unreadNotifications.length})</span>
          </button>
          <button
            type="button"
            class="btn-clear-notifs danger"
            disabled={visibleNotifications.length === 0 || Boolean(clearingMode) || markingAll}
            onclick={() => (confirmClearMode = 'all')}
          >
            <Trash2 size={13} />
            <span>Limpar todas ({visibleNotifications.length})</span>
          </button>
        </div>
      {/if}
    </div>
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
                      disabled={busyNotifId === item.notificationId || markingAll || Boolean(clearingMode)}
                      onclick={() => markNotificationRead(item.notificationId)}
                    >
                      <Check size={13} />
                      <span>{busyNotifId === item.notificationId ? 'Salvando...' : 'Marcar lida'}</span>
                    </button>
                    <button
                      type="button"
                      class="btn-delete-one-notif"
                      title="Excluir notificação pessoal"
                      aria-label="Excluir notificação"
                      disabled={busyNotifId === item.notificationId || markingAll || Boolean(clearingMode)}
                      onclick={() => clearScanNotifications('one', item.notificationId)}
                    >
                      <Trash2 size={13} />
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
                    <div class="update-header-right">
                      <span class="update-time">{new Date(item.date).toLocaleDateString('pt-BR')}</span>
                      {#if scanId && item.notificationId}
                        <button
                          type="button"
                          class="btn-delete-one-notif compact"
                          title="Excluir notificação"
                          aria-label="Excluir notificação"
                          disabled={busyNotifId === item.notificationId || Boolean(clearingMode)}
                          onclick={() => clearScanNotifications('one', item.notificationId)}
                        >
                          <Trash2 size={12} />
                        </button>
                      {/if}
                    </div>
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

  {#if confirmClearMode}
    <div
      class="inbox-clear-backdrop"
      role="presentation"
      onclick={() => (confirmClearMode = null)}
      onkeydown={(e) => {
        if (e.key === 'Escape') confirmClearMode = null;
      }}
    >
      <div
        class="inbox-clear-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="inbox-clear-title"
        tabindex="-1"
        onclick={(e) => e.stopPropagation()}
        onkeydown={(e) => {
          if (e.key === 'Escape') confirmClearMode = null;
        }}
      >
        <h3 id="inbox-clear-title" class="inbox-clear-title">
          {#if confirmClearMode === 'read'}
            Limpar {readNotifications.length} notificações lidas?
          {:else if confirmClearMode === 'unread'}
            Limpar {unreadNotifications.length} notificações não lidas?
          {:else}
            Limpar todas as {visibleNotifications.length} notificações pessoais?
          {/if}
        </h3>
        <p class="inbox-clear-desc">
          Apenas suas notificações pessoais desta Scan serão removidas. Tarefas, capítulos e pendências operacionais da equipe permanecem intactos.
        </p>
        <div class="inbox-clear-actions">
          <button
            type="button"
            class="btn-inbox-cancel"
            onclick={() => (confirmClearMode = null)}
          >
            Cancelar
          </button>
          <button
            type="button"
            class="btn-inbox-confirm"
            disabled={Boolean(clearingMode)}
            onclick={() => confirmClearMode && clearScanNotifications(confirmClearMode)}
          >
            {clearingMode ? 'Limpando...' : 'Confirmar limpeza'}
          </button>
        </div>
      </div>
    </div>
  {/if}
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

  .inbox-header-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
  }

  .inbox-clear-group {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.4rem;
  }

  .btn-clear-notifs {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.42rem 0.72rem;
    border-radius: 8px;
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: rgba(255, 255, 255, 0.04);
    color: #cbd5e1;
    font-size: 0.74rem;
    font-weight: 600;
    cursor: pointer;
    min-height: 36px;
  }

  .btn-clear-notifs:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.1);
    color: #ffffff;
  }

  .btn-clear-notifs.danger {
    border-color: rgba(239, 68, 68, 0.35);
    color: #fca5a5;
  }

  .btn-clear-notifs.danger:hover:not(:disabled) {
    background: rgba(239, 68, 68, 0.16);
    border-color: rgba(239, 68, 68, 0.55);
  }

  .btn-clear-notifs:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }

  .btn-delete-one-notif {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 30px;
    min-height: 30px;
    padding: 0.25rem 0.45rem;
    border-radius: 6px;
    border: 1px solid rgba(239, 68, 68, 0.28);
    background: rgba(239, 68, 68, 0.08);
    color: #fca5a5;
    cursor: pointer;
  }

  .btn-delete-one-notif.compact {
    min-width: 24px;
    min-height: 24px;
    padding: 0.15rem 0.3rem;
  }

  .btn-delete-one-notif:hover:not(:disabled) {
    background: rgba(239, 68, 68, 0.85);
    border-color: #ef4444;
    color: #ffffff;
  }

  .btn-delete-one-notif:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  .update-header-right {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
  }

  .inbox-clear-backdrop {
    position: fixed;
    inset: 0;
    z-index: 1000;
    background: rgba(4, 6, 12, 0.78);
    backdrop-filter: blur(5px);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 1rem;
  }

  .inbox-clear-modal {
    width: 100%;
    max-width: 410px;
    background: #10121b;
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 14px;
    padding: 1.35rem;
    box-shadow: 0 20px 44px rgba(0, 0, 0, 0.65);
  }

  .inbox-clear-title {
    margin: 0 0 0.5rem;
    font-size: 1rem;
    font-weight: 700;
    color: #f8fafc;
  }

  .inbox-clear-desc {
    margin: 0 0 1.2rem;
    font-size: 0.82rem;
    line-height: 1.5;
    color: #94a3b8;
  }

  .inbox-clear-actions {
    display: flex;
    justify-content: flex-end;
    gap: 0.5rem;
  }

  .btn-inbox-cancel,
  .btn-inbox-confirm {
    min-height: 38px;
    padding: 0.45rem 0.95rem;
    border-radius: 8px;
    font-size: 0.8rem;
    font-weight: 600;
    cursor: pointer;
  }

  .btn-inbox-cancel {
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.14);
    color: #e2e8f0;
  }

  .btn-inbox-confirm {
    background: #dc2626;
    border: 1px solid #ef4444;
    color: #ffffff;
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
