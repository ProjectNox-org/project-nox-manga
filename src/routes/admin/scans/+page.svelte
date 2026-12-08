<script lang="ts">
  import { invalidate } from '$app/navigation';
  import { resolveMediaResizeUrl } from '$lib/covers';
  import { slugify } from '$lib/types';
  import {
    Users,
    Plus,
    Search,
    Edit3,
    Trash2,
    Shield,
    ExternalLink,
    CheckCircle2,
    X,
    Loader2,
    BookOpen,
    Layers,
    Globe,
    MessageCircle,
    Sparkles,
    Clock,
    AlertTriangle,
    Check,
    Ban,
    Eye,
    ShieldCheck
  } from '@lucide/svelte';
  import UserAvatar from '$lib/components/UserAvatar.svelte';
  import { enhance, deserialize } from '$app/forms';

  let { data } = $props();

  // M21 follow-ups: inline form per partner request, profile/members panel per scan
  const HISTORY_LABELS: Record<string, string> = {
    scan_partner_approve: 'Aprovada',
    scan_partner_reject: 'Recusada',
    scan_partner_reopen: 'Reaberta',
    scan_partner_revoke: 'Revogada',
    scan_partner_correction: 'Correção pedida'
  };
  let followup = $state<{ id: string; mode: 'reopen' | 'correction' | 'revoke' } | null>(null);
  let followupText = $state('');
  let actionBusy = $state(false);
  let actionNotice = $state('');
  let actionNoticeType = $state<'success' | 'error'>('success');
  let profileScanId = $state<string | null>(null);
  let profileDescription = $state('');
  let profileLogo = $state<File | null>(null);
  let membersScanId = $state<string | null>(null);
  let membersList = $state<any[] | null>(null);
  let membersLoading = $state(false);

  async function refreshScansState() {
    await Promise.all([invalidate('admin:scans'), invalidate('admin:layout')]);
  }

  function setActionNotice(text: string, type: 'success' | 'error') {
    actionNotice = text;
    actionNoticeType = type;
  }

  async function runAdminAction(name: string, fields: Record<string, string>): Promise<boolean> {
    actionBusy = true;
    actionNotice = '';
    try {
      const fd = new FormData();
      for (const [k, v] of Object.entries(fields)) fd.set(k, v);
      const response = await fetch(`/admin/scans?/${name}`, {
        method: 'POST',
        body: fd,
        headers: {
          Accept: 'application/json',
          'x-sveltekit-action': 'true'
        }
      });
      const rawText = await response.text();
      let result: any;
      try {
        result = deserialize(rawText);
      } catch {
        setActionNotice('Resposta inválida do servidor ao executar a ação.', 'error');
        return false;
      }
      const ok = result.type === 'success';
      const message =
        (result as any).data?.message ||
        (result as any).error?.message ||
        (ok ? 'Operação concluída.' : 'Não foi possível concluir a operação.');
      setActionNotice(message, ok ? 'success' : 'error');
      if (ok) await refreshScansState();
      return ok;
    } catch {
      setActionNotice('Falha de rede ao executar a ação.', 'error');
      return false;
    } finally {
      actionBusy = false;
    }
  }

  async function submitFollowup(req: any) {
    if (!followup || followup.id !== req.id) return;
    const text = followupText.trim();
    if (followup.mode === 'revoke' && !confirm(`Revogar a inscrição da scan "${req.scan_name}"? Ela será cancelada.`)) return;
    const min = followup.mode === 'correction' ? 5 : 3;
    if (text.length < min) {
      setActionNotice(`Preencha ao menos ${min} caracteres.`, 'error');
      return;
    }
    const name = followup.mode === 'reopen' ? 'reopenPartner' : followup.mode === 'correction' ? 'requestPartnerCorrection' : 'revokePartner';
    const fields: Record<string, string> = { request_id: req.id };
    if (followup.mode === 'correction') fields.message = text;
    else fields.reason = text;
    const ok = await runAdminAction(name, fields);
    if (ok) {
      followup = null;
      followupText = '';
    }
  }

  async function savePartnerScanProfile(scan: any) {
    actionBusy = true;
    actionNotice = '';
    try {
      let logoId = '';
      if (profileLogo) {
        const uploadForm = new FormData();
        uploadForm.set('purpose', 'scan_logo');
        uploadForm.set('scan_id', scan.id);
        uploadForm.set('file', profileLogo, profileLogo.name || 'scan-logo.png');
        const res = await fetch('/scan/media/upload', {
          method: 'POST',
          body: uploadForm,
          headers: {
            Accept: 'application/json',
            'x-media-purpose': 'scan_logo',
            'x-scan-id': scan.id
          }
        });
        const contentType = res.headers.get('content-type')?.toLowerCase() || '';
        const json = contentType.includes('application/json') ? await res.json().catch(() => null) : null;
        if (!res.ok || !json?.id) {
          setActionNotice(json?.error || json?.message || 'Falha ao enviar o logo.', 'error');
          return;
        }
        logoId = json.id;
      }
      const ok = await runAdminAction('updateScan', {
        scan_id: scan.id,
        description: profileDescription,
        logo_id: logoId
      });
      if (ok) {
        profileScanId = null;
        profileLogo = null;
      }
    } finally {
      actionBusy = false;
    }
  }

  async function toggleMembers(scan: any) {
    if (membersScanId === scan.id) {
      membersScanId = null;
      return;
    }
    membersScanId = scan.id;
    membersList = null;
    membersLoading = true;
    try {
      const res = await fetch(`/api/admin/scans/${scan.id}/membros`);
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        setActionNotice(json?.error || 'Falha ao carregar membros.', 'error');
        membersScanId = null;
        return;
      }
      membersList = json.members || [];
    } finally {
      membersLoading = false;
    }
  }

  // Navigation sections: Scans, Partner Requests, Project Requests
  let activeSection = $state<'scans' | 'partner_requests' | 'project_requests' | 'audit_log'>('scans');
  let previewPartnerReq = $state<any>(null);
  let statusModalScan = $state<any>(null);
  let statusModalValue = $state('ACTIVE');
  let statusModalReason = $state('');
  let recoverOwnerModalScan = $state<any>(null);
  let recoverOwnerUserId = $state('');
  let recoverOwnerReason = $state('');
  let hardDeleteModalScan = $state<any>(null);
  let hardDeleteReason = $state('');
  let hardDeleteConfirmation = $state('');
  let auditSearch = $state('');
  let auditActionFilter = $state('ALL');

  let search = $state('');
  let statusFilter = $state<'ALL' | 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED' | 'CLOSED'>('ALL');
  let partnerFilter = $state<'ALL' | 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED'>('ALL');
  let projectFilter = $state<'ALL' | 'PENDING' | 'APPROVED' | 'REJECTED'>('ALL');

  let notice = $state('');
  let noticeType = $state<'info' | 'success' | 'error'>('info');
  let busy = $state(false);

  // Review modal state
  let rejectModalId = $state<string | null>(null);
  let rejectModalType = $state<'partner' | 'project' | null>(null);
  let rejectReason = $state('');
  let reviewLoading = $state(false);

  // Counters
  let pendingPartnersCount = $derived(
    (data.partnerRequests || []).filter((r: any) => r.status === 'PENDING').length
  );
  let pendingProjectsCount = $derived(
    (data.projectRequests || []).filter((r: any) => r.status === 'PENDING').length
  );

  // Filtered lists
  let filteredPartners = $derived(
    (data.partnerRequests || []).filter((r: any) => {
      const q = search.toLowerCase();
      const matchesSearch =
        r.scan_name.toLowerCase().includes(q) ||
        r.scan_slug.toLowerCase().includes(q) ||
        (r.members?.username || '').toLowerCase().includes(q) ||
        (r.members?.display_name || '').toLowerCase().includes(q) ||
        (r.id || '').toLowerCase() === q.trim();
      const matchesStatus = partnerFilter === 'ALL' || r.status === partnerFilter;
      return matchesSearch && matchesStatus;
    })
  );

  
  let filteredAuditLogs = $derived(
    (data.auditLogs || []).filter((log: any) => {
      if (auditActionFilter !== 'ALL' && log.action !== auditActionFilter) return false;
      if (auditSearch.trim()) {
        const q = auditSearch.toLowerCase();
        return (
          (log.scan_name || '').toLowerCase().includes(q) ||
          (log.action || '').toLowerCase().includes(q) ||
          (log.reason || '').toLowerCase().includes(q) ||
          (log.admin?.username || '').toLowerCase().includes(q)
        );
      }
      return true;
    })
  );

  let filteredProjects = $derived(
    (data.projectRequests || []).filter((r: any) => {
      const q = search.toLowerCase();
      const matchesSearch =
        (r.works?.title || '').toLowerCase().includes(q) ||
        (r.scans?.name || '').toLowerCase().includes(q) ||
        (r.members?.username || '').toLowerCase().includes(q);
      const matchesStatus = projectFilter === 'ALL' || r.status === projectFilter;
      return matchesSearch && matchesStatus;
    })
  );

  // Modal / Editor State
  let editingScan = $state<any>(null);
  let showModal = $state(false);

  // Form Fields
  let formId = $state('');
  let formName = $state('');
  let formSlug = $state('');
  let formDescription = $state('');
  let formWebsite = $state('');
  let formDiscord = $state('');
  let formStatus = $state('ACTIVE');
  let formIsOfficial = $state(false);

  let filteredScans = $derived(
    (data.scans || []).filter((s: any) => {
      const matchesSearch =
        s.name.toLowerCase().includes(search.toLowerCase()) ||
        s.slug.toLowerCase().includes(search.toLowerCase());
      const matchesStatus = statusFilter === 'ALL' || s.status === statusFilter;
      return matchesSearch && matchesStatus;
    })
  );

  function openCreateModal() {
    editingScan = null;
    formId = '';
    formName = '';
    formSlug = '';
    formDescription = '';
    formWebsite = '';
    formDiscord = '';
    formStatus = 'ACTIVE';
    formIsOfficial = false;
    showModal = true;
    notice = '';
  }

  function openEditModal(scan: any) {
    editingScan = scan;
    formId = scan.id;
    formName = scan.name;
    formSlug = scan.slug;
    formDescription = scan.description || '';
    formWebsite = scan.website || '';
    formDiscord = scan.discord || '';
    formStatus = scan.status === 'INACTIVE' ? 'SUSPENDED' : scan.status === 'ENDED' ? 'CLOSED' : (scan.status || 'ACTIVE');
    formIsOfficial = Boolean(scan.is_official);
    showModal = true;
    notice = '';
  }

  function handleNameChange(val: string) {
    formName = val;
    if (!editingScan) {
      formSlug = slugify(val);
    }
  }

  async function handleSaveScan(e: SubmitEvent) {
    e.preventDefault();
    if (!formName.trim() || !formSlug.trim()) {
      notice = 'Nome e slug são obrigatórios.';
      noticeType = 'error';
      return;
    }

    busy = true;
    notice = '';

    try {
      if (!editingScan) {
        const formData = new FormData();
        formData.set('name', formName.trim());
        formData.set('slug', formSlug.trim());
        formData.set('description', formDescription.trim());
        formData.set('website', formWebsite.trim());
        formData.set('discord', formDiscord.trim());
        const response = await fetch('/admin/scans?/createScan', {
          method: 'POST',
          body: formData,
          headers: {
            Accept: 'application/json',
            'x-sveltekit-action': 'true'
          }
        });
        const rawText = await response.text();
        let result: any;
        try {
          result = deserialize(rawText);
        } catch {
          throw new Error('O servidor retornou uma resposta inesperada ao criar a scan.');
        }
        if (result?.type !== 'success') {
          throw new Error(result?.data?.message || result?.error?.message || 'Erro ao criar scan.');
        }
      } else {
        const formData = new FormData();
        formData.set('scan_id', formId);
        formData.set('name', formName.trim());
        formData.set('slug', formSlug.trim());
        formData.set('description', formDescription.trim());
        formData.set('website', formWebsite.trim());
        formData.set('discord', formDiscord.trim());
        formData.set('status', formStatus);
        formData.set('is_official', String(Boolean(formIsOfficial)));
        const response = await fetch('/admin/scans?/updateScan', {
          method: 'POST',
          body: formData,
          headers: {
            Accept: 'application/json',
            'x-sveltekit-action': 'true'
          }
        });
        const rawText = await response.text();
        let result: any;
        try {
          result = deserialize(rawText);
        } catch {
          throw new Error('O servidor retornou uma resposta inesperada ao atualizar a scan.');
        }
        if (result?.type !== 'success') {
          throw new Error(result?.data?.message || result?.error?.message || 'Erro ao atualizar scan.');
        }
      }

      await refreshScansState();
      showModal = false;
      notice = `Scan "${formName}" salva com sucesso.`;
      noticeType = 'success';
    } catch (err: any) {
      notice = err.message || 'Erro ao salvar scan.';
      noticeType = 'error';
    } finally {
      busy = false;
    }
  }

</script>

<svelte:head>
  <title>Gestão Global de Scans | Project Nox Admin</title>
</svelte:head>

<div class="admin-page">
  <header class="page-header">
    <div class="header-left">
      <span class="badge-mini">ADMINISTRAÇÃO GLOBAL</span>
      <h1 class="page-title">Gestão Global de Scans</h1>
      <p class="page-desc">
        Administre, audite e controle as Scans cadastradas no Project Nox.
      </p>
    </div>
    <div class="header-right">
      <button class="btn-primary" onclick={openCreateModal}>
        <Plus size={16} />
        <span>Nova Scan</span>
      </button>
    </div>
  </header>

  {#if notice}
    <div class="notice-banner" class:success={noticeType === 'success'} class:error={noticeType === 'error'}>
      <span>{notice}</span>
      <button class="btn-close-notice" onclick={() => (notice = '')}><X size={14} /></button>
    </div>
  {/if}

  <!-- Admin Tabs Bar -->
  <div class="admin-tabs-bar">
    <button
      type="button"
      class="admin-tab-btn"
      class:active={activeSection === 'scans'}
      onclick={() => (activeSection = 'scans')}
    >
      <Users size={16} />
      <span>Scans Cadastradas ({data.scans.length})</span>
    </button>

    <button
      type="button"
      class="admin-tab-btn"
      class:active={activeSection === 'partner_requests'}
      onclick={() => (activeSection = 'partner_requests')}
    >
      <Sparkles size={16} />
      <span>Pedidos de Parceria</span>
      {#if pendingPartnersCount > 0}
        <span class="count-badge-glow">{pendingPartnersCount}</span>
      {/if}
    </button>

    <button
      type="button"
      class="admin-tab-btn"
      class:active={activeSection === 'project_requests'}
      onclick={() => (activeSection = 'project_requests')}
    >
      <BookOpen size={16} />
      <span>Solicitações de Projetos</span>
      {#if pendingProjectsCount > 0}
        <span class="count-badge-glow">{pendingProjectsCount}</span>
      {/if}
    </button>

    <button
      type="button"
      class="admin-tab-btn"
      class:active={activeSection === 'audit_log'}
      onclick={() => (activeSection = 'audit_log')}
    >
      <Clock size={16} />
      <span>Auditoria Global</span>
      {#if (data.auditLogs || []).length > 0}
        <span class="count-badge-glow">{(data.auditLogs || []).length}</span>
      {/if}
    </button>
  </div>

  {#if actionNotice}
    <div class="followup-feedback" class:error={actionNoticeType === 'error'} role={actionNoticeType === 'error' ? 'alert' : 'status'}>
      <span>{actionNotice}</span>
    </div>
  {/if}

  {#if activeSection === 'scans'}
    <!-- Toolbar & Filters -->
    <div class="toolbar-card">
      <div class="search-box">
        <Search size={16} class="search-icon" />
        <input
          type="text"
          placeholder="Buscar scan por nome ou slug…"
          bind:value={search}
          class="search-input"
        />
      </div>

      <div class="filter-group">
        <button
          class="filter-chip"
          class:active={statusFilter === 'ALL'}
          onclick={() => (statusFilter = 'ALL')}
        >
          Todas ({data.scans.length})
        </button>
        <button
          class="filter-chip"
          class:active={statusFilter === 'ACTIVE'}
          onclick={() => (statusFilter = 'ACTIVE')}
        >
          Ativas ({data.scans.filter((s: any) => s.status === 'ACTIVE').length})
        </button>
        <button
          class="filter-chip"
          class:active={statusFilter === 'SUSPENDED'}
          onclick={() => (statusFilter = 'SUSPENDED')}
        >
          Suspensas ({data.scans.filter((s: any) => s.status === 'SUSPENDED').length})
        </button>
        <button
          class="filter-chip"
          class:active={statusFilter === 'ARCHIVED'}
          onclick={() => (statusFilter = 'ARCHIVED')}
        >
          Arquivadas ({data.scans.filter((s: any) => s.status === 'ARCHIVED').length})
        </button>
        <button
          class="filter-chip"
          class:active={statusFilter === 'CLOSED'}
          onclick={() => (statusFilter = 'CLOSED')}
        >
          Encerradas ({data.scans.filter((s: any) => s.status === 'CLOSED').length})
        </button>
      </div>
    </div>

    <!-- Scans List Grid -->
    <div class="scans-grid">
      {#each filteredScans as scan (scan.id)}
        <div class="scan-card" class:is-official={scan.is_official}>
          <div class="scan-card-header">
            <div class="scan-title-group">
              <h3 class="scan-name">{scan.name}</h3>
              <span class="scan-slug">/{scan.slug}</span>
            </div>

            <div class="scan-badges">
              {#if scan.is_official}
                <span class="badge-official">
                  <Shield size={12} />
                  <span>OFICIAL NOX</span>
                </span>
              {/if}
              <span class="status-pill status-{scan.status.toLowerCase()}">
                {scan.status === 'ACTIVE' ? 'Ativa' : scan.status === 'INACTIVE' ? 'Inativa' : scan.status === 'SUSPENDED' ? 'Suspensa' : scan.status === 'ARCHIVED' ? 'Arquivada' : 'Encerrada'}
              </span>
            </div>
          </div>

          {#if scan.description}
            <p class="scan-description">{scan.description}</p>
          {:else}
            <p class="scan-description muted">Nenhuma descrição cadastrada.</p>
          {/if}

          <!-- Metrics -->
          <div class="scan-metrics-row">
            <div class="metric-item" title="Obras atribuídas a esta scan">
              <BookOpen size={14} />
              <span class="metric-val">{scan.works_count}</span>
              <span class="metric-lbl">obras</span>
            </div>
            <div class="metric-item" title="Capítulos atribuídos">
              <Layers size={14} />
              <span class="metric-val">{scan.chapters_count}</span>
              <span class="metric-lbl">capítulos</span>
            </div>
            <div class="metric-item" title="Membros cadastrados na scan">
              <Users size={14} />
              <span class="metric-val">{scan.members_count}</span>
              <span class="metric-lbl">membros</span>
            </div>
          </div>

          <!-- Owner Info Row -->
          <div class="scan-owner-info">
            {#if scan.owner}
              <div class="owner-pill">
                <span class="owner-lbl">Líder:</span>
                <UserAvatar user={scan.owner} crop={scan.owner.avatar_crop} size={18} />
                <span class="owner-name">{scan.owner.display_name || scan.owner.username}</span>
              </div>
            {:else}
              <div class="owner-pill empty">
                <AlertTriangle size={13} />
                <span>Sem líder atribuído</span>
              </div>
            {/if}
          </div>

          <!-- Links & Actions -->
          <div class="scan-card-footer">
            <div class="footer-links">
              {#if scan.website}
                <a href={scan.website} target="_blank" rel="noopener noreferrer" class="link-btn" title="Website oficial" aria-label={`Abrir website da scan ${scan.name}`}>
                  <Globe size={14} />
                </a>
              {/if}
              {#if scan.discord}
                <a href={scan.discord} target="_blank" rel="noopener noreferrer" class="link-btn" title="Servidor do Discord" aria-label={`Abrir Discord da scan ${scan.name}`}>
                  <MessageCircle size={14} />
                </a>
              {/if}
              <a href="/scans/{scan.slug}" target="_blank" rel="noopener noreferrer" class="link-btn" title="Página pública no site" aria-label={`Abrir página pública da scan ${scan.name}`}>
                <ExternalLink size={14} />
              </a>
            </div>

            <div class="footer-actions">
              <button
                class="btn-icon status"
                onclick={() => {
                  statusModalScan = scan;
                  statusModalValue = scan.status;
                  statusModalReason = '';
                }}
                title="Alterar Status do Ciclo de Vida"
                aria-label={`Alterar status da scan ${scan.name}`}
              >
                <Shield size={14} />
                <span>Status</span>
              </button>
              <button
                class="btn-icon recover"
                onclick={() => {
                  recoverOwnerModalScan = scan;
                  recoverOwnerUserId = scan.owner?.id || (data.users?.[0]?.id || '');
                  recoverOwnerReason = '';
                }}
                title="Recuperar / Transferir Liderança"
                aria-label={`Recuperar ou transferir liderança da scan ${scan.name}`}
              >
                <Users size={14} />
                <span>Liderança</span>
              </button>
              <button
                class="btn-icon"
                onclick={() => {
                  if (profileScanId === scan.id) profileScanId = null;
                  else {
                    profileScanId = scan.id;
                    profileDescription = scan.description || '';
                    profileLogo = null;
                  }
                }}
                aria-label={`Editar perfil da scan ${scan.name}`}
              >
                <Edit3 size={14} />
                <span>Editar perfil</span>
              </button>
              <button class="btn-icon" onclick={() => toggleMembers(scan)} aria-label={`Ver membros da scan ${scan.name}`}>
                <Users size={14} />
                <span>Membros</span>
              </button>
              <button class="btn-icon edit" onclick={() => openEditModal(scan)} title="Configurar scan" aria-label={`Configurar scan ${scan.name}`}>
                <Edit3 size={14} />
                <span>Configurar</span>
              </button>
              {#if !scan.is_official}
                <button
                  class="btn-icon delete"
                  onclick={() => {
                    hardDeleteModalScan = scan;
                    hardDeleteReason = '';
                    hardDeleteConfirmation = '';
                  }}
                  title="Exclusão Definitiva (Admin Supremo)"
                  aria-label={`Excluir definitivamente a scan ${scan.name}`}
                >
                  <Trash2 size={14} />
                  <span>Excluir</span>
                </button>
              {/if}
            </div>
          </div>

          {#if profileScanId === scan.id}
            <form class="scan-panel" onsubmit={(e) => { e.preventDefault(); savePartnerScanProfile(scan); }}>
              <label class="followup-label" for={`profile-desc-${scan.id}`}>Descrição (máx. 2000 caracteres)</label>
              <textarea id={`profile-desc-${scan.id}`} class="followup-input" rows="4" maxlength="2000" bind:value={profileDescription}></textarea>
              <label class="followup-label" for={`profile-logo-${scan.id}`}>Novo logo (opcional, imagem)</label>
              <input id={`profile-logo-${scan.id}`} type="file" accept="image/*" onchange={(e) => (profileLogo = (e.currentTarget as HTMLInputElement).files?.[0] ?? null)} />
              <div class="followup-actions">
                <button type="submit" class="btn-followup" disabled={actionBusy}>
                  <Check size={14} />
                  <span>Salvar perfil</span>
                </button>
                <button type="button" class="btn-followup" onclick={() => (profileScanId = null)}>
                  <X size={14} />
                  <span>Cancelar</span>
                </button>
              </div>
            </form>
          {/if}

          {#if membersScanId === scan.id}
            <div class="scan-panel">
              {#if membersLoading}
                <p class="followup-label">Carregando membros…</p>
              {:else if membersList && membersList.length}
                <ul class="members-list">
                  {#each membersList as m (m.id)}
                    <li>
                      @{m.username} — {m.role}
                      {#if m.hidden_by_admin}<span class="history-meta">oculto</span>{/if}
                      {#if !m.is_public}<span class="history-meta">privado</span>{/if}
                    </li>
                  {/each}
                </ul>
              {:else}
                <p class="followup-label">Nenhum membro cadastrado.</p>
              {/if}
            </div>
          {/if}
        </div>
      {/each}

      {#if !filteredScans.length}
        <div class="empty-state">
          <Users size={40} class="empty-icon" />
          <p class="empty-text">Nenhuma scan encontrada com os filtros atuais.</p>
        </div>
      {/if}
    </div>

  {:else if activeSection === 'partner_requests'}
    <!-- Partner Requests Toolbar -->
    <div class="toolbar-card">
      <div class="search-box">
        <Search size={16} class="search-icon" />
        <input
          type="text"
          placeholder="Buscar pedido por scan, solicitante ou ID completo…"
          bind:value={search}
          class="search-input"
        />
      </div>

      <div class="filter-group">
        <button
          class="filter-chip"
          class:active={partnerFilter === 'ALL'}
          onclick={() => (partnerFilter = 'ALL')}
        >
          Todos ({data.partnerRequests.length})
        </button>
        <button
          class="filter-chip"
          class:active={partnerFilter === 'PENDING'}
          onclick={() => (partnerFilter = 'PENDING')}
        >
          Pendentes ({pendingPartnersCount})
        </button>
        <button
          class="filter-chip"
          class:active={partnerFilter === 'APPROVED'}
          onclick={() => (partnerFilter = 'APPROVED')}
        >
          Aprovados ({data.partnerRequests.filter((r: any) => r.status === 'APPROVED').length})
        </button>
        <button
          class="filter-chip"
          class:active={partnerFilter === 'REJECTED'}
          onclick={() => (partnerFilter = 'REJECTED')}
        >
          Rejeitados ({data.partnerRequests.filter((r: any) => r.status === 'REJECTED').length})
        </button>
        <button
          class="filter-chip"
          class:active={partnerFilter === 'CANCELLED'}
          onclick={() => (partnerFilter = 'CANCELLED')}
        >
          Cancelados ({data.partnerRequests.filter((r: any) => r.status === 'CANCELLED').length})
        </button>
      </div>
    </div>

    <!-- Partner Requests Grid -->
    <div class="requests-grid">
      {#each filteredPartners as req (req.id)}
        <div class="request-card status-{req.status.toLowerCase()}">
          <div class="request-header">
            <div class="request-user">
              <UserAvatar
                avatarId={req.members?.avatar_id}
                crop={req.members?.avatar_crop}
                displayName={req.members?.display_name || req.members?.username || 'Usuário'}
                size={40}
              />
              <div class="request-user-meta">
                <span class="request-user-name">{req.members?.display_name || req.members?.username}</span>
                <span class="request-user-sub">@{req.members?.username}</span>
              </div>
            </div>

            <span class="status-pill status-{req.status.toLowerCase()}">
              {req.status === 'PENDING' ? 'Pendente' : req.status === 'APPROVED' ? 'Aprovado' : req.status === 'CANCELLED' ? 'Cancelado' : 'Rejeitado'}
            </span>
          </div>

          <div class="request-body">
            {#if req.meta?.banner_id || req.meta?.logo_id}
              <div class="req-media-preview-strip">
                {#if req.meta?.banner_id}
                  <div class="req-banner-thumb">
                    <img src={resolveMediaResizeUrl(req.meta.banner_id, 650)} alt="Banner proposto" loading="lazy" decoding="async" />
                  </div>
                {/if}
                {#if req.meta?.logo_id}
                  <div class="req-logo-thumb">
                    <img src={resolveMediaResizeUrl(req.meta.logo_id, 96)} alt="Logo proposto" loading="lazy" decoding="async" />
                  </div>
                {/if}
              </div>
            {/if}

            <div class="request-target-box">
              <span class="req-target-label">Scan Proposta:</span>
              <strong class="req-target-name">{req.scan_name}</strong>
              <span class="req-target-slug font-mono">/{req.scan_slug}</span>
            </div>

            {#if req.description}
              <p class="request-desc">{req.description}</p>
            {/if}

            <div class="request-links-row">
              {#if req.discord}
                <a href={req.discord} target="_blank" rel="noopener noreferrer" class="link-chip">
                  <MessageCircle size={13} />
                  <span>Discord</span>
                </a>
              {/if}
              {#if req.fluxer}
                <span class="link-chip">Fluxer: {req.fluxer}</span>
              {/if}
              {#if req.website}
                <a href={req.website} target="_blank" rel="noopener noreferrer" class="link-chip">
                  <Globe size={13} />
                  <span>Website</span>
                </a>
              {/if}
            </div>

            {#if req.meta?.message}
              <div class="sample-links-box">
                <span class="sample-lbl">Mensagem para Administração:</span>
                <p class="sample-txt">{req.meta.message}</p>
              </div>
            {/if}

            {#if req.meta?.extra_info}
              <div class="sample-links-box">
                <span class="sample-lbl">Equipe & Periodicidade:</span>
                <p class="sample-txt">{req.meta.extra_info}</p>
              </div>
            {/if}

            {#if req.meta?.sample_links}
              <div class="sample-links-box">
                <span class="sample-lbl">Amostras / Trabalhos:</span>
                <p class="sample-txt">{req.meta.sample_links}</p>
              </div>
            {:else if req.sample_links && !req.meta?.message}
              <div class="sample-links-box">
                <span class="sample-lbl">Amostras / Trabalhos:</span>
                <p class="sample-txt">{req.sample_links}</p>
              </div>
            {/if}

            {#if req.status === 'REJECTED' && req.rejection_reason}
              <div class="rejection-box">
                <AlertTriangle size={14} />
                <span>Motivo da recusa: {req.rejection_reason}</span>
              </div>
            {/if}
          </div>

          <div class="request-actions-row">
            <button
              type="button"
              class="btn-action-preview"
              onclick={() => (previewPartnerReq = req)}
            >
              <Eye size={14} />
              <span>Visualizar Prévia</span>
            </button>

            {#if req.status === 'PENDING'}
              <form method="POST" action="?/reviewPartner" use:enhance>
                <input type="hidden" name="request_id" value={req.id} />
                <input type="hidden" name="action" value="APPROVE" />
                <button type="submit" class="btn-action-approve">
                  <Check size={14} />
                  <span>Aprovar Scan e Nomear Líder</span>
                </button>
              </form>

              <button
                type="button"
                class="btn-action-reject"
                onclick={() => {
                  rejectModalId = req.id;
                  rejectModalType = 'partner';
                  rejectReason = '';
                }}
              >
                <Ban size={14} />
                <span>Rejeitar</span>
              </button>

              <button type="button" class="btn-followup" onclick={() => { followup = { id: req.id, mode: 'correction' }; followupText = ''; }}>
                <AlertTriangle size={14} />
                <span>Pedir correção</span>
              </button>

              <button type="button" class="btn-followup danger" onclick={() => { followup = { id: req.id, mode: 'revoke' }; followupText = ''; }}>
                <Ban size={14} />
                <span>Revogar</span>
              </button>
            {/if}

            {#if req.status === 'REJECTED'}
              <button type="button" class="btn-followup" onclick={() => { followup = { id: req.id, mode: 'reopen' }; followupText = ''; }}>
                <Clock size={14} />
                <span>Reavaliar</span>
              </button>
            {/if}
          </div>

          {#if followup && followup.id === req.id}
            <form class="followup-form" onsubmit={(e) => { e.preventDefault(); submitFollowup(req); }}>
              <label class="followup-label" for={`followup-${req.id}`}>
                {followup.mode === 'correction' ? 'O que precisa ser corrigido (mín. 5 caracteres)' : followup.mode === 'reopen' ? 'Motivo da reavaliação (mín. 3 caracteres)' : 'Motivo da revogação (mín. 3 caracteres)'}
              </label>
              <textarea id={`followup-${req.id}`} class="followup-input" rows="2" maxlength="1000" bind:value={followupText} required></textarea>
              <div class="followup-actions">
                <button type="submit" class="btn-followup" disabled={actionBusy}>
                  <Check size={14} />
                  <span>Confirmar</span>
                </button>
                <button type="button" class="btn-followup" onclick={() => { followup = null; followupText = ''; }}>
                  <X size={14} />
                  <span>Cancelar</span>
                </button>
              </div>
            </form>
          {/if}

          {#if req.history?.length}
            <div class="request-history">
              <span class="sample-lbl">Histórico</span>
              <ul>
                {#each req.history as h (h.at + h.action)}
                  <li>
                    <strong>{HISTORY_LABELS[h.action] || h.action}</strong>
                    <span class="history-meta">{new Date(h.at).toLocaleString('pt-BR')}{h.by ? ` · @${h.by}` : ''}</span>
                    {#if h.text}<span class="history-text">{h.text}</span>{/if}
                  </li>
                {/each}
              </ul>
            </div>
          {/if}
        </div>
      {/each}

      {#if !filteredPartners.length}
        <div class="empty-state">
          <Sparkles size={40} class="empty-icon" />
          <p class="empty-text">Nenhum pedido de parceria encontrado com os filtros atuais.</p>
        </div>
      {/if}
    </div>

  {:else if activeSection === 'project_requests'}
    <!-- Project Requests Toolbar -->
    <div class="toolbar-card">
      <div class="search-box">
        <Search size={16} class="search-icon" />
        <input
          type="text"
          placeholder="Buscar projeto por obra ou scan…"
          bind:value={search}
          class="search-input"
        />
      </div>

      <div class="filter-group">
        <button
          class="filter-chip"
          class:active={projectFilter === 'ALL'}
          onclick={() => (projectFilter = 'ALL')}
        >
          Todos ({data.projectRequests.length})
        </button>
        <button
          class="filter-chip"
          class:active={projectFilter === 'PENDING'}
          onclick={() => (projectFilter = 'PENDING')}
        >
          Pendentes ({pendingProjectsCount})
        </button>
        <button
          class="filter-chip"
          class:active={projectFilter === 'APPROVED'}
          onclick={() => (projectFilter = 'APPROVED')}
        >
          Aprovados ({data.projectRequests.filter((r: any) => r.status === 'APPROVED').length})
        </button>
        <button
          class="filter-chip"
          class:active={projectFilter === 'REJECTED'}
          onclick={() => (projectFilter = 'REJECTED')}
        >
          Rejeitados ({data.projectRequests.filter((r: any) => r.status === 'REJECTED').length})
        </button>
      </div>
    </div>

    <!-- Project Requests Grid -->
    <div class="requests-grid">
      {#each filteredProjects as req (req.id)}
        <div class="request-card status-{req.status.toLowerCase()}">
          <div class="request-header">
            <div class="request-user">
              {#if req.scans?.logo_id}
                <img src={resolveMediaResizeUrl(req.scans.logo_id, 96)} alt="" loading="lazy" decoding="async" class="scan-mini-logo" />
              {:else}
                <div class="scan-mini-fallback"><Users size={16} /></div>
              {/if}
              <div class="request-user-meta">
                <span class="request-user-name">{req.scans?.name}</span>
                <span class="request-user-sub">Solicitado por @{req.members?.username}</span>
              </div>
            </div>

            <span class="status-pill status-{req.status.toLowerCase()}">
              {req.status === 'PENDING' ? 'Pendente' : req.status === 'APPROVED' ? 'Aprovado' : 'Rejeitado'}
            </span>
          </div>

          <div class="request-body">
            <div class="obra-target-card">
              {#if req.works?.cover_id}
                <img src="/media/{req.works.cover_id}?size=thumb&v=3" alt="" loading="lazy" decoding="async" class="obra-mini-cover" />
              {:else}
                <div class="obra-mini-placeholder">NOX</div>
              {/if}
              <div class="obra-target-info">
                <span class="obra-target-label">Obra Solicitada:</span>
                <strong class="obra-target-title">{req.works?.title}</strong>
                <a href="/obra/{req.works?.slug}" target="_blank" class="obra-link">Ver no catálogo ↗</a>
              </div>
            </div>

            {#if req.message}
              <p class="request-desc">"{req.message}"</p>
            {/if}

            {#if req.status === 'REJECTED' && req.rejection_reason}
              <div class="rejection-box">
                <AlertTriangle size={14} />
                <span>Motivo da recusa: {req.rejection_reason}</span>
              </div>
            {/if}
          </div>

          {#if req.status === 'PENDING'}
            <div class="request-actions-row">
              <form method="POST" action="?/reviewProject" use:enhance>
                <input type="hidden" name="request_id" value={req.id} />
                <input type="hidden" name="action" value="APPROVE" />
                <button type="submit" class="btn-action-approve">
                  <Check size={14} />
                  <span>Vincular Obra à Scan</span>
                </button>
              </form>

              <button
                type="button"
                class="btn-action-reject"
                onclick={() => {
                  rejectModalId = req.id;
                  rejectModalType = 'project';
                  rejectReason = '';
                }}
              >
                <Ban size={14} />
                <span>Rejeitar</span>
              </button>
            </div>
          {/if}
        </div>
      {/each}

      {#if !filteredProjects.length}
        <div class="empty-state">
          <BookOpen size={40} class="empty-icon" />
          <p class="empty-text">Nenhuma solicitação de projeto encontrada com os filtros atuais.</p>
        </div>
      {/if}
    </div>

  {:else if activeSection === 'audit_log'}
    <div class="toolbar-card">
      <div class="search-box">
        <Search size={16} class="search-icon" />
        <input
          type="text"
          placeholder="Buscar no log de auditoria por scan, ação ou admin…"
          bind:value={auditSearch}
          class="search-input"
        />
      </div>

      <div class="filter-group">
        <button
          class="filter-chip"
          class:active={auditActionFilter === 'ALL'}
          onclick={() => (auditActionFilter = 'ALL')}
        >
          Todas Ações ({data.auditLogs.length})
        </button>
        <button
          class="filter-chip"
          class:active={auditActionFilter === 'SCAN_STATUS_CHANGED'}
          onclick={() => (auditActionFilter = 'SCAN_STATUS_CHANGED')}
        >
          Mudança de Status
        </button>
        <button
          class="filter-chip"
          class:active={auditActionFilter === 'OWNER_RECOVERED'}
          onclick={() => (auditActionFilter = 'OWNER_RECOVERED')}
        >
          Liderança Recuperada
        </button>
        <button
          class="filter-chip"
          class:active={auditActionFilter === 'SCAN_HARD_DELETED'}
          onclick={() => (auditActionFilter = 'SCAN_HARD_DELETED')}
        >
          Exclusões
        </button>
      </div>
    </div>

    {#if filteredAuditLogs.length === 0}
      <div class="empty-state">
        <Clock size={40} class="empty-icon" />
        <p class="empty-text">Nenhum registro de auditoria encontrado.</p>
      </div>
    {:else}
      <div class="audit-log-list">
        {#each filteredAuditLogs as log (log.id)}
          <div class="audit-card">
            <div class="audit-top">
              <span class="audit-badge action-{log.action.toLowerCase()}">{log.action}</span>
              <span class="audit-scan">{log.scan_name || 'Scan Removida'}</span>
              <span class="audit-date">{new Date(log.created_at).toLocaleString('pt-BR')}</span>
            </div>
            <div class="audit-main">
              <div class="audit-admin">
                {#if log.admin}
                  <UserAvatar user={log.admin} size={18} />
                  <span>{log.admin.display_name || log.admin.username}</span>
                {:else}
                  <span class="muted">Sistema</span>
                {/if}
              </div>
              {#if log.reason}
                <div class="audit-reason">
                  <strong>Motivo:</strong> {log.reason}
                </div>
              {/if}
            </div>
            {#if log.metadata && Object.keys(log.metadata).length > 0}
              <pre class="audit-meta">{JSON.stringify(log.metadata, null, 2)}</pre>
            {/if}
          </div>
        {/each}
      </div>
    {/if}
  {/if}

  <!-- Partner Request Preview Modal -->
  {#if previewPartnerReq}
    <div class="modal-layer">
      <button type="button" class="modal-backdrop" aria-label="Fechar pré-visualização" onclick={() => (previewPartnerReq = null)}></button>
      <div class="modal-card scan-preview-modal-card" role="dialog" aria-modal="true" aria-labelledby="preview-modal-title" tabindex="-1">
        <div class="modal-header">
          <div class="preview-modal-title-group">
            <Eye size={18} color="#38bdf8" />
            <h2 id="preview-modal-title" class="modal-title">Prévia da Página: {previewPartnerReq.scan_name}</h2>
            <span class="preview-slug-pill">/{previewPartnerReq.scan_slug}</span>
          </div>
          <button type="button" class="btn-close-modal" aria-label="Fechar prévia" onclick={() => (previewPartnerReq = null)}>
            <X size={18} />
          </button>
        </div>

        <div class="preview-modal-body">
          <!-- Mock Banner Stage -->
          <div class="admin-mock-banner-stage">
            {#if previewPartnerReq.meta?.banner_id}
              <img src={resolveMediaResizeUrl(previewPartnerReq.meta.banner_id, 650)} alt="Banner" decoding="async" class="admin-mock-banner-img" />
            {:else}
              <div class="admin-mock-banner-fallback">
                <span>Sem banner personalizado anexado</span>
              </div>
            {/if}
          </div>

          <!-- Mock Identity Box -->
          <div class="admin-mock-identity-box">
            <div class="admin-mock-logo-frame">
              {#if previewPartnerReq.meta?.logo_id}
                <img src={resolveMediaResizeUrl(previewPartnerReq.meta.logo_id, 96)} alt="Logo" decoding="async" class="admin-mock-logo-img" />
              {:else}
                <div class="admin-mock-logo-fallback">
                  {previewPartnerReq.scan_name.charAt(0).toUpperCase()}
                </div>
              {/if}
            </div>

            <div class="admin-mock-info">
              <div class="admin-mock-badge">
                <ShieldCheck size={12} />
                <span>SCAN PARCEIRA VERIFICADA</span>
              </div>
              <h3 class="admin-mock-name">{previewPartnerReq.scan_name}</h3>
              <p class="admin-mock-desc">
                {previewPartnerReq.description || 'Nenhuma descrição fornecida pelo candidato.'}
              </p>

              <div class="admin-mock-socials">
                {#if previewPartnerReq.discord}
                  <a href={previewPartnerReq.discord} target="_blank" rel="noopener noreferrer" class="link-chip">
                    <MessageCircle size={13} />
                    <span>Discord</span>
                  </a>
                {/if}
                {#if previewPartnerReq.fluxer}
                  <span class="link-chip">Fluxer: {previewPartnerReq.fluxer}</span>
                {/if}
                {#if previewPartnerReq.website}
                  <a href={previewPartnerReq.website} target="_blank" rel="noopener noreferrer" class="link-chip">
                    <Globe size={13} />
                    <span>Website</span>
                  </a>
                {/if}
              </div>
            </div>
          </div>

          <!-- Candidate & Context Details -->
          <div class="admin-candidate-dossier">
            <div class="dossier-grid">
              <div class="dossier-item">
                <span class="dossier-lbl">Candidato / Solicitante:</span>
                <div class="dossier-user">
                  <UserAvatar
                    avatarId={previewPartnerReq.members?.avatar_id}
                    crop={previewPartnerReq.members?.avatar_crop}
                    displayName={previewPartnerReq.members?.display_name || previewPartnerReq.members?.username || 'Usuário'}
                    size={28}
                  />
                  <span>{previewPartnerReq.members?.display_name || previewPartnerReq.members?.username} (@{previewPartnerReq.members?.username})</span>
                </div>
              </div>

              {#if previewPartnerReq.meta?.extra_info}
                <div class="dossier-item">
                  <span class="dossier-lbl">Equipe & Periodicidade:</span>
                  <p class="dossier-val">{previewPartnerReq.meta.extra_info}</p>
                </div>
              {/if}

              {#if previewPartnerReq.meta?.message}
                <div class="dossier-item full-width">
                  <span class="dossier-lbl">Mensagem para os Administradores:</span>
                  <p class="dossier-val">{previewPartnerReq.meta.message}</p>
                </div>
              {/if}

              {#if previewPartnerReq.meta?.sample_links || (previewPartnerReq.sample_links && !previewPartnerReq.meta?.message)}
                <div class="dossier-item full-width">
                  <span class="dossier-lbl">Amostras de Obras / Capítulos:</span>
                  <p class="dossier-val">{previewPartnerReq.meta?.sample_links || previewPartnerReq.sample_links}</p>
                </div>
              {/if}
            </div>
          </div>
        </div>

        <div class="modal-actions preview-modal-actions">
          <button type="button" class="btn-secondary" onclick={() => (previewPartnerReq = null)}>
            Fechar Prévia
          </button>

          {#if previewPartnerReq.status === 'PENDING'}
            <button
              type="button"
              class="btn-action-reject"
              onclick={() => {
                const reqToReject = previewPartnerReq;
                previewPartnerReq = null;
                rejectModalId = reqToReject.id;
                rejectModalType = 'partner';
                rejectReason = '';
              }}
            >
              <Ban size={15} />
              <span>Rejeitar</span>
            </button>

            <form
              method="POST"
              action="?/reviewPartner"
              use:enhance={() => {
                reviewLoading = true;
                return async ({ update }) => {
                  reviewLoading = false;
                  previewPartnerReq = null;
                  await update();
                };
              }}
            >
              <input type="hidden" name="request_id" value={previewPartnerReq.id} />
              <input type="hidden" name="action" value="APPROVE" />
              <button type="submit" class="btn-action-approve" disabled={reviewLoading}>
                <Check size={15} />
                <span>Aprovar Scan e Nomear Líder</span>
              </button>
            </form>
          {/if}
        </div>
      </div>
    </div>
  {/if}

  <!-- Rejection Modal -->
  {#if rejectModalId}
    <div class="modal-layer">
      <button type="button" class="modal-backdrop" aria-label="Fechar modal de recusa" onclick={() => (rejectModalId = null)}></button>
      <div class="modal-card mini-reject-modal" role="dialog" aria-modal="true" aria-labelledby="reject-modal-title" tabindex="-1">
        <div class="modal-header">
          <h2 id="reject-modal-title" class="modal-title">Recusar Solicitação</h2>
          <button type="button" class="btn-close-modal" aria-label="Fechar modal de recusa" onclick={() => (rejectModalId = null)}>
            <X size={18} />
          </button>
        </div>

        <form
          method="POST"
          action={rejectModalType === 'partner' ? '?/reviewPartner' : '?/reviewProject'}
          use:enhance={() => {
            reviewLoading = true;
            return async ({ update }) => {
              reviewLoading = false;
              rejectModalId = null;
              await update();
            };
          }}
          class="modal-form"
        >
          <input type="hidden" name="request_id" value={rejectModalId} />
          <input type="hidden" name="action" value="REJECT" />

          <div class="form-group">
            <label for="reject-reason" class="form-label">Motivo da Recusa (Opcional — exibido para o solicitante)</label>
            <textarea
              id="reject-reason"
              name="reason"
              rows={3}
              class="form-textarea"
              bind:value={rejectReason}
              placeholder="Ex: Já existe equipe ativa responsável por este projeto..."
            ></textarea>
          </div>

          <div class="modal-actions">
            <button type="button" class="btn-secondary" onclick={() => (rejectModalId = null)}>
              Cancelar
            </button>
            <button type="submit" class="btn-danger-confirm" disabled={reviewLoading}>
              <Ban size={15} />
              <span>Confirmar Recusa</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  {/if}


  <!-- Status Modal -->
  {#if statusModalScan}
    <div class="modal-layer">
      <button type="button" class="modal-backdrop" aria-label="Fechar modal de status" onclick={() => (statusModalScan = null)}></button>
      <div class="modal-card mini-reject-modal" role="dialog" aria-modal="true" aria-labelledby="status-modal-title" tabindex="-1">
        <div class="modal-header">
          <h2 id="status-modal-title" class="modal-title">Alterar Status: {statusModalScan.name}</h2>
          <button type="button" class="btn-close-modal" aria-label="Fechar modal de status" onclick={() => (statusModalScan = null)}><X size={18} /></button>
        </div>
        <form
          method="POST"
          action="?/setStatus"
          use:enhance={() => {
            return async ({ update }) => {
              statusModalScan = null;
              await update();
            };
          }}
          class="modal-form"
        >
          <input type="hidden" name="scan_id" value={statusModalScan.id} />
          <div class="form-group">
            <label for="st-val" class="form-label">Novo Status da Scan:</label>
            <select id="st-val" name="status" bind:value={statusModalValue} class="form-select">
              <option value="ACTIVE">ACTIVE (Ativa na plataforma)</option>
              <option value="SUSPENDED">SUSPENDED (Suspensa temporariamente)</option>
              <option value="ARCHIVED">ARCHIVED (Arquivada)</option>
              <option value="CLOSED">CLOSED (Encerrada definitivamente)</option>
            </select>
          </div>
          <div class="form-group">
            <label for="st-reason" class="form-label">Motivo Administrativo Obrigatório:</label>
            <textarea
              id="st-reason"
              name="reason"
              rows={3}
              class="form-textarea"
              bind:value={statusModalReason}
              placeholder="Descreva a razão desta alteração para o log de auditoria..."
              required
            ></textarea>
          </div>
          <div class="modal-actions">
            <button type="button" class="btn-secondary" onclick={() => (statusModalScan = null)}>Cancelar</button>
            <button type="submit" class="btn-primary" disabled={!statusModalReason.trim()}>Confirmar Status</button>
          </div>
        </form>
      </div>
    </div>
  {/if}

  <!-- Recover Owner Modal -->
  {#if recoverOwnerModalScan}
    <div class="modal-layer">
      <button type="button" class="modal-backdrop" aria-label="Fechar modal de liderança" onclick={() => (recoverOwnerModalScan = null)}></button>
      <div class="modal-card mini-reject-modal" role="dialog" aria-modal="true" aria-labelledby="owner-modal-title" tabindex="-1">
        <div class="modal-header">
          <h2 id="owner-modal-title" class="modal-title">Liderança da Scan: {recoverOwnerModalScan.name}</h2>
          <button type="button" class="btn-close-modal" aria-label="Fechar modal de liderança" onclick={() => (recoverOwnerModalScan = null)}><X size={18} /></button>
        </div>
        <form
          method="POST"
          action="?/recoverOwner"
          use:enhance={() => {
            return async ({ update }) => {
              recoverOwnerModalScan = null;
              await update();
            };
          }}
          class="modal-form"
        >
          <input type="hidden" name="scan_id" value={recoverOwnerModalScan.id} />
          <div class="form-group">
            <label for="rec-owner" class="form-label">Selecionar Novo Dono / Líder:</label>
            <select id="rec-owner" name="new_owner_id" bind:value={recoverOwnerUserId} class="form-select" required>
              {#each (data.users || []) as u (u.id)}
                <option value={u.id}>{u.display_name || u.username} (@{u.username})</option>
              {/each}
            </select>
          </div>
          <div class="form-group">
            <label for="rec-reason" class="form-label">Motivo da Atribuição / Recuperação:</label>
            <textarea
              id="rec-reason"
              name="reason"
              rows={3}
              class="form-textarea"
              bind:value={recoverOwnerReason}
              placeholder="Ex: Titular anterior inativo ou solicitação formal de transferência..."
              required
            ></textarea>
          </div>
          <div class="modal-actions">
            <button type="button" class="btn-secondary" onclick={() => (recoverOwnerModalScan = null)}>Cancelar</button>
            <button type="submit" class="btn-primary" disabled={!recoverOwnerReason.trim()}>Atribuir Liderança</button>
          </div>
        </form>
      </div>
    </div>
  {/if}

  <!-- Hard Delete Modal (Supreme Delete) -->
  {#if hardDeleteModalScan}
    <div class="modal-layer">
      <button type="button" class="modal-backdrop" aria-label="Fechar modal de exclusão" onclick={() => (hardDeleteModalScan = null)}></button>
      <div class="modal-card mini-reject-modal" role="dialog" aria-modal="true" aria-labelledby="delete-modal-title" tabindex="-1">
        <div class="modal-header">
          <h2 id="delete-modal-title" class="modal-title text-danger">Exclusão Definitiva (Admin Supremo)</h2>
          <button type="button" class="btn-close-modal" aria-label="Fechar modal de exclusão" onclick={() => (hardDeleteModalScan = null)}><X size={18} /></button>
        </div>
        <form
          method="POST"
          action="?/hardDelete"
          use:enhance={() => {
            return async ({ update }) => {
              hardDeleteModalScan = null;
              await update();
            };
          }}
          class="modal-form"
        >
          <input type="hidden" name="scan_id" value={hardDeleteModalScan.id} />
          <div class="warning-alert-box">
            <AlertTriangle size={20} class="flex-shrink-0" />
            <div>
              <strong>Atenção Máxima: Ação Irreversível</strong>
              <p>Esta ação apagará permanentemente a scan <strong>{hardDeleteModalScan.name}</strong> e todo o seu workspace privado (tarefas, canais, mensagens, tutoriais, mural e membros).</p>
              <ul class="delete-impact-list">
                <li><strong>{hardDeleteModalScan.members_count || 0}</strong> membro(s)</li>
                <li><strong>{hardDeleteModalScan.works_count || 0}</strong> obra(s) vinculada(s)</li>
                <li><strong>{hardDeleteModalScan.pipeline_count || 0}</strong> produção(ões) / pipeline</li>
                <li><strong>{hardDeleteModalScan.openings_count || 0}</strong> vaga(s) aberta(s) · <strong>{hardDeleteModalScan.applications_count || 0}</strong> candidatura(s)</li>
              </ul>
              <p class="safe-note">✓ Obras e capítulos do catálogo público continuarão 100% intactos; apenas a atribuição à Scan será removida.</p>
            </div>
          </div>
          <div class="form-group">
            <label for="hd-confirm" class="form-label">
              Para confirmar, digite exatamente o nome da scan: <strong class="confirm-target-name">{hardDeleteModalScan.name}</strong>
            </label>
            <input
              id="hd-confirm"
              type="text"
              name="confirmation"
              class="form-input"
              bind:value={hardDeleteConfirmation}
              placeholder={hardDeleteModalScan.name}
              required
              autocomplete="off"
            />
          </div>
          <div class="form-group">
            <label for="hd-reason" class="form-label">Motivo da Exclusão Definitiva:</label>
            <textarea
              id="hd-reason"
              name="reason"
              rows={3}
              class="form-textarea"
              bind:value={hardDeleteReason}
              placeholder="Ex: Encerramento de parceria ou limpeza administrativa autorizada..."
              required
            ></textarea>
          </div>
          <div class="modal-actions">
            <button type="button" class="btn-secondary" onclick={() => (hardDeleteModalScan = null)}>Cancelar</button>
            <button
              type="submit"
              class="btn-danger-confirm"
              disabled={!hardDeleteReason.trim() || hardDeleteConfirmation.trim() !== hardDeleteModalScan.name.trim()}
            >
              Excluir Definitivamente
            </button>
          </div>
        </form>
      </div>
    </div>
  {/if}

  <!-- Create / Edit Modal -->
  {#if showModal}
    <div class="modal-layer">
      <button type="button" class="modal-backdrop" aria-label="Fechar modal da scan" onclick={() => (showModal = false)}></button>
      <div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="scan-modal-title" tabindex="-1">
        <div class="modal-header">
          <h2 id="scan-modal-title" class="modal-title">{editingScan ? 'Editar Scan' : 'Nova Scan'}</h2>
          <button type="button" class="btn-close-modal" aria-label="Fechar modal da scan" onclick={() => (showModal = false)}>
            <X size={18} />
          </button>
        </div>

        <form onsubmit={handleSaveScan} class="modal-form">
          <div class="form-row">
            <div class="form-group flex-1">
              <label for="scan-name" class="form-label">Nome da Scan *</label>
              <input
                id="scan-name"
                type="text"
                class="form-input"
                value={formName}
                oninput={(e) => handleNameChange((e.currentTarget as HTMLInputElement).value)}
                placeholder="Ex: Project Nox, Hanami Scans"
                required
              />
            </div>
            <div class="form-group flex-1">
              <label for="scan-slug" class="form-label">Slug URL *</label>
              <input
                id="scan-slug"
                type="text"
                class="form-input font-mono"
                bind:value={formSlug}
                placeholder="ex: project-nox"
                required
              />
            </div>
          </div>

          <div class="form-group">
            <label for="scan-desc" class="form-label">Descrição Editorial</label>
            <textarea
              id="scan-desc"
              rows={3}
              class="form-textarea"
              bind:value={formDescription}
              placeholder="Apresentação do grupo, especialidades, créditos…"
            ></textarea>
          </div>

          <div class="form-row">
            <div class="form-group flex-1">
              <label for="scan-website" class="form-label">Website Oficial</label>
              <input
                id="scan-website"
                type="url"
                class="form-input"
                bind:value={formWebsite}
                placeholder="https://exemplo.com"
              />
            </div>
            <div class="form-group flex-1">
              <label for="scan-discord" class="form-label">Convite Discord</label>
              <input
                id="scan-discord"
                type="url"
                class="form-input"
                bind:value={formDiscord}
                placeholder="https://discord.gg/convite"
              />
            </div>
          </div>

          <div class="form-row items-center">
            <div class="form-group flex-1">
              <label for="scan-status" class="form-label">Status</label>
              <select id="scan-status" class="form-select" bind:value={formStatus}>
                <option value="ACTIVE">Ativa (Em operação)</option>
                <option value="SUSPENDED">Suspensa (Pausada)</option>
                <option value="ARCHIVED">Arquivada</option>
                <option value="CLOSED">Encerrada (Histórica)</option>
              </select>
            </div>

            <div class="form-group flex-1 pt-4">
              <label class="checkbox-label">
                <input
                  type="checkbox"
                  class="form-checkbox"
                  bind:checked={formIsOfficial}
                  disabled={editingScan?.is_official && editingScan.slug === 'project-nox'}
                />
                <span>Scan Oficial Project Nox</span>
              </label>
            </div>
          </div>

          <div class="modal-actions">
            <button
              type="button"
              class="btn-secondary"
              onclick={() => (showModal = false)}
              disabled={busy}
            >
              Cancelar
            </button>
            <button type="submit" class="btn-primary" disabled={busy}>
              {#if busy}
                <Loader2 size={16} class="spin" />
                <span>Salvando…</span>
              {:else}
                <CheckCircle2 size={16} />
                <span>{editingScan ? 'Salvar Alterações' : 'Criar Scan'}</span>
              {/if}
            </button>
          </div>
        </form>
      </div>
    </div>
  {/if}
</div>

<style>
  .admin-page {
    display: flex;
    flex-direction: column;
    gap: 24px;
    padding: 32px;
    max-width: 1400px;
    margin: 0 auto;
  }

  .page-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 16px;
    flex-wrap: wrap;
  }

  .badge-mini {
    font-size: 10.5px;
    font-weight: 800;
    letter-spacing: 0.12em;
    color: #dfc28d;
    text-transform: uppercase;
  }

  .page-title {
    font-size: 26px;
    font-weight: 800;
    color: #ffffff;
    margin: 4px 0 6px;
  }

  .page-desc {
    font-size: 14px;
    color: #8c899e;
    margin: 0;
  }

  .btn-primary {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 10px 18px;
    border-radius: 10px;
    background: linear-gradient(135deg, #8b5cf6, #7c3aed);
    color: #ffffff;
    font-size: 13.5px;
    font-weight: 600;
    border: none;
    cursor: pointer;
    box-shadow: 0 4px 16px rgba(139, 92, 246, 0.35);
    transition: all 0.2s ease;
  }

  .btn-primary:hover:not(:disabled) {
    background: linear-gradient(135deg, #9333ea, #8b5cf6);
    transform: translateY(-1px);
    box-shadow: 0 6px 20px rgba(139, 92, 246, 0.45);
  }

  .btn-primary:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  .btn-secondary {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 10px 18px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.1);
    color: #d1cde0;
    font-size: 13.5px;
    font-weight: 500;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .btn-secondary:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.08);
    color: #ffffff;
  }

  .notice-banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 12px 18px;
    border-radius: 10px;
    background: rgba(59, 130, 246, 0.12);
    border: 1px solid rgba(59, 130, 246, 0.3);
    color: #93c5fd;
    font-size: 13.5px;
  }

  .notice-banner.success {
    background: rgba(16, 185, 129, 0.12);
    border-color: rgba(16, 185, 129, 0.3);
    color: #6ee7b7;
  }

  .notice-banner.error {
    background: rgba(239, 68, 68, 0.12);
    border-color: rgba(239, 68, 68, 0.3);
    color: #fca5a5;
  }

  .btn-close-notice {
    background: transparent;
    border: none;
    color: inherit;
    cursor: pointer;
    display: flex;
    align-items: center;
    padding: 4px;
  }

  /* Toolbar */
  .toolbar-card {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
    background: rgba(13, 16, 26, 0.6);
    border: 1px solid rgba(255, 255, 255, 0.06);
    border-radius: 14px;
    padding: 14px 18px;
  }

  .search-box {
    display: flex;
    align-items: center;
    gap: 10px;
    background: rgba(0, 0, 0, 0.3);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 10px;
    padding: 8px 14px;
    flex: 1;
    min-width: 260px;
  }

  :global(.search-icon) {
    color: #8c899e;
  }

  .search-input {
    background: transparent;
    border: none;
    color: #ffffff;
    font-size: 13.5px;
    outline: none;
    width: 100%;
  }

  .filter-group {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
  }

  .filter-chip {
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.07);
    color: #9d99ab;
    padding: 6px 14px;
    border-radius: 8px;
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .filter-chip:hover {
    background: rgba(255, 255, 255, 0.06);
    color: #ffffff;
  }

  .filter-chip.active {
    background: rgba(139, 92, 246, 0.15);
    border-color: rgba(139, 92, 246, 0.4);
    color: #c4b5fd;
    font-weight: 600;
  }

  /* Scans Grid */
  .scans-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 320px), 1fr));
    gap: 18px;
  }

  .scan-card {
    display: flex;
    flex-direction: column;
    background: rgba(13, 16, 26, 0.65);
    border: 1px solid rgba(255, 255, 255, 0.06);
    border-radius: 14px;
    padding: 20px;
    backdrop-filter: blur(10px);
    transition: all 0.2s ease;
    min-width: 0;
    overflow: hidden;
  }

  .scan-card:hover {
    border-color: rgba(255, 255, 255, 0.12);
    transform: translateY(-2px);
  }

  .scan-card.is-official {
    border-color: rgba(201, 170, 115, 0.35);
    background: linear-gradient(180deg, rgba(201, 170, 115, 0.04) 0%, rgba(13, 16, 26, 0.65) 100%);
  }

  .scan-card-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 12px;
    margin-bottom: 12px;
  }

  .scan-name {
    font-size: 17px;
    font-weight: 700;
    color: #ffffff;
    margin: 0 0 2px;
  }

  .scan-slug {
    font-size: 12px;
    font-family: monospace;
    color: #8c899e;
  }

  .scan-badges {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  .badge-official {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 10px;
    font-weight: 800;
    letter-spacing: 0.08em;
    color: #dfc28d;
    background: rgba(201, 170, 115, 0.15);
    border: 1px solid rgba(201, 170, 115, 0.4);
    padding: 3px 7px;
    border-radius: 5px;
  }

  .status-pill {
    font-size: 10.5px;
    font-weight: 700;
    padding: 2px 8px;
    border-radius: 4px;
  }

  .status-pill.status-active {
    background: rgba(16, 185, 129, 0.15);
    color: #34d399;
    border: 1px solid rgba(16, 185, 129, 0.3);
  }

  .status-pill.status-inactive {
    background: rgba(245, 158, 11, 0.15);
    color: #fbbf24;
    border: 1px solid rgba(245, 158, 11, 0.3);
  }

  .status-pill.status-ended {
    background: rgba(239, 68, 68, 0.15);
    color: #f87171;
    border: 1px solid rgba(239, 68, 68, 0.3);
  }

  .status-pill.status-suspended {
    background: rgba(245, 158, 11, 0.15);
    color: #fbbf24;
    border: 1px solid rgba(245, 158, 11, 0.3);
  }

  .status-pill.status-archived,
  .status-pill.status-closed {
    background: rgba(148, 163, 184, 0.14);
    color: #cbd5e1;
    border: 1px solid rgba(148, 163, 184, 0.3);
  }

  .scan-description {
    font-size: 13px;
    line-height: 1.5;
    color: #b5b1c7;
    margin: 0 0 16px;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }

  .scan-description.muted {
    color: #635f72;
    font-style: italic;
  }

  .scan-metrics-row {
    display: flex;
    align-items: center;
    gap: 16px;
    padding: 10px 14px;
    background: rgba(255, 255, 255, 0.025);
    border: 1px solid rgba(255, 255, 255, 0.05);
    border-radius: 10px;
    margin-bottom: 16px;
  }

  .metric-item {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    color: #8c899e;
  }

  .metric-val {
    font-weight: 700;
    color: #ffffff;
  }

  .scan-card-footer {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 12px;
    flex-wrap: wrap;
    margin-top: auto;
    padding-top: 12px;
    border-top: 1px solid rgba(255, 255, 255, 0.05);
  }

  .footer-links {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .link-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.08);
    color: #8c899e;
    transition: all 0.2s ease;
  }

  .link-btn:hover {
    background: rgba(255, 255, 255, 0.08);
    color: #ffffff;
  }

  .footer-actions {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    flex: 1 1 100%;
    gap: 8px;
  }

  .btn-icon {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 12px;
    border-radius: 8px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.08);
    color: #d1cde0;
    transition: all 0.2s ease;
    justify-content: center;
    min-width: 0;
    min-height: 38px;
    width: 100%;
  }

  .btn-icon.edit:hover {
    background: rgba(139, 92, 246, 0.15);
    border-color: rgba(139, 92, 246, 0.35);
    color: #c4b5fd;
  }

  .btn-icon.delete {
    color: #f87171;
  }

  .btn-icon.delete:hover:not(:disabled) {
    background: rgba(239, 68, 68, 0.15);
    border-color: rgba(239, 68, 68, 0.35);
    color: #fca5a5;
  }

  .empty-state {
    grid-column: 1 / -1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 64px 20px;
    text-align: center;
    color: #6c687e;
  }

  .empty-icon {
    margin-bottom: 12px;
    opacity: 0.5;
  }

  /* Modal */
  .modal-layer {
    position: fixed;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 999;
    padding: 20px;
  }

  .modal-backdrop {
    position: absolute;
    inset: 0;
    width: 100%;
    border: 0;
    background: rgba(0, 0, 0, 0.75);
    backdrop-filter: blur(8px);
    cursor: default;
  }

  .modal-card {
    position: relative;
    z-index: 1;
    background: #0f121d;
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 18px;
    width: 100%;
    max-width: 600px;
    max-height: 90vh;
    overflow-y: auto;
    box-shadow: 0 20px 50px rgba(0, 0, 0, 0.8);
    padding: 24px;
  }

  .modal-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 20px;
  }

  .modal-title {
    font-size: 20px;
    font-weight: 800;
    color: #ffffff;
    margin: 0;
  }

  .btn-close-modal {
    background: transparent;
    border: none;
    color: #8c899e;
    cursor: pointer;
    padding: 4px;
  }

  .btn-close-modal:hover {
    color: #ffffff;
  }

  .modal-form {
    display: flex;
    flex-direction: column;
    gap: 16px;
  }

  .form-row {
    display: flex;
    gap: 14px;
    flex-wrap: wrap;
  }

  .form-row.items-center {
    align-items: center;
  }

  .flex-1 {
    flex: 1;
    min-width: 220px;
  }

  .form-group {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .form-label {
    font-size: 12px;
    font-weight: 700;
    color: #b5b1c7;
  }

  .form-input,
  .form-textarea,
  .form-select {
    background: rgba(0, 0, 0, 0.35);
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 10px;
    padding: 10px 14px;
    color: #ffffff;
    font-size: 13.5px;
    outline: none;
    transition: all 0.2s ease;
  }

  .form-input:focus,
  .form-textarea:focus,
  .form-select:focus {
    border-color: #8b5cf6;
    background: rgba(0, 0, 0, 0.5);
  }

  .form-textarea {
    resize: vertical;
  }

  .font-mono {
    font-family: monospace;
  }

  .checkbox-label {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    font-size: 13px;
    font-weight: 600;
    color: #dfc28d;
    cursor: pointer;
  }

  .form-checkbox {
    width: 18px;
    height: 18px;
    accent-color: #8b5cf6;
    cursor: pointer;
  }

  .pt-4 {
    padding-top: 16px;
  }

  .modal-actions {
    display: flex;
    justify-content: flex-end;
    gap: 12px;
    margin-top: 12px;
    padding-top: 16px;
    border-top: 1px solid rgba(255, 255, 255, 0.06);
  }

  :global(.spin) {
    animation: spin 1s linear infinite;
  }

  @keyframes spin {
    from {
      transform: rotate(0deg);
    }
    to {
      transform: rotate(360deg);
    }
  }

  /* Tabs Bar */
  .admin-tabs-bar {
    display: flex;
    align-items: center;
    gap: 12px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    padding-bottom: 12px;
    margin-bottom: 8px;
    flex-wrap: wrap;
  }

  .admin-tab-btn {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 10px 18px;
    border-radius: 10px;
    background: transparent;
    border: 1px solid transparent;
    color: #8c899e;
    font-size: 13.5px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .admin-tab-btn:hover {
    background: rgba(255, 255, 255, 0.04);
    color: #ffffff;
  }

  .admin-tab-btn.active {
    background: rgba(139, 92, 246, 0.15);
    border-color: rgba(139, 92, 246, 0.35);
    color: #c4b5fd;
  }

  .count-badge-glow {
    font-size: 11px;
    font-weight: 800;
    padding: 2px 7px;
    border-radius: 999px;
    background: #8b5cf6;
    color: #ffffff;
    box-shadow: 0 0 10px rgba(139, 92, 246, 0.6);
  }

  /* Requests Grid */
  .requests-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 320px), 1fr));
    gap: 18px;
  }

  .request-card {
    display: flex;
    flex-direction: column;
    background: rgba(13, 16, 26, 0.7);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 16px;
    padding: 20px;
    backdrop-filter: blur(12px);
    transition: all 0.2s ease;
    min-width: 0;
    overflow: hidden;
  }

  .request-card.status-pending {
    border-color: rgba(139, 92, 246, 0.3);
  }

  .request-card.status-approved {
    border-color: rgba(16, 185, 129, 0.25);
  }

  .request-card.status-rejected {
    border-color: rgba(239, 68, 68, 0.2);
    opacity: 0.85;
  }

  .request-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 12px;
    margin-bottom: 16px;
  }

  .request-user {
    display: flex;
    align-items: center;
    gap: 12px;
  }

  .request-user-meta {
    display: flex;
    flex-direction: column;
  }

  .request-user-name {
    font-size: 14px;
    font-weight: 700;
    color: #ffffff;
  }

  .request-user-sub {
    font-size: 12px;
    color: #8c899e;
  }

  .request-body {
    display: flex;
    flex-direction: column;
    gap: 12px;
    margin-bottom: 16px;
    flex: 1;
  }

  .request-target-box {
    display: flex;
    flex-direction: column;
    padding: 10px 14px;
    background: rgba(255, 255, 255, 0.025);
    border: 1px solid rgba(255, 255, 255, 0.05);
    border-radius: 10px;
  }

  .req-target-label {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: #8c899e;
    font-weight: 700;
  }

  .req-target-name {
    font-size: 16px;
    font-weight: 800;
    color: #ffffff;
    margin-top: 2px;
  }

  .req-target-slug {
    font-size: 12px;
    color: #c4b5fd;
  }

  .request-desc {
    font-size: 13px;
    color: #b5b1c7;
    line-height: 1.5;
    margin: 0;
  }

  .request-links-row {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }

  .link-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 12px;
    padding: 4px 10px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 8px;
    color: #cbd5e1;
    text-decoration: none;
    transition: all 0.15s ease;
  }

  .link-chip:hover {
    color: #ffffff;
    background: rgba(255, 255, 255, 0.08);
  }

  .sample-links-box {
    padding: 10px 12px;
    background: rgba(0, 0, 0, 0.25);
    border: 1px solid rgba(255, 255, 255, 0.04);
    border-radius: 8px;
  }

  .sample-lbl {
    font-size: 11px;
    font-weight: 700;
    color: #8c899e;
    display: block;
    margin-bottom: 4px;
  }

  .sample-txt {
    font-size: 12px;
    color: #cbd5e1;
    margin: 0;
    word-break: break-all;
    white-space: pre-wrap;
  }

  .rejection-box {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    background: rgba(239, 68, 68, 0.1);
    border: 1px solid rgba(239, 68, 68, 0.25);
    border-radius: 8px;
    color: #fca5a5;
    font-size: 12.5px;
  }

  .request-actions-row {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-top: auto;
    padding-top: 14px;
    border-top: 1px solid rgba(255, 255, 255, 0.06);
    flex-wrap: wrap;
  }

  .btn-action-preview {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 8px 14px;
    border-radius: 8px;
    background: rgba(56, 189, 248, 0.12);
    border: 1px solid rgba(56, 189, 248, 0.3);
    color: #38bdf8;
    font-size: 12.5px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-action-preview:hover {
    background: rgba(56, 189, 248, 0.22);
    color: #7dd3fc;
  }

  /* Candidate Media Preview Strip in card */
  .req-media-preview-strip {
    position: relative;
    width: 100%;
    height: 70px;
    border-radius: 8px;
    overflow: hidden;
    background: #0f172a;
    border: 1px solid rgba(255, 255, 255, 0.08);
    margin-bottom: 12px;
  }

  .req-banner-thumb {
    width: 100%;
    height: 100%;
  }

  .req-banner-thumb img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .req-logo-thumb {
    position: absolute;
    bottom: 6px;
    left: 8px;
    width: 38px;
    height: 38px;
    border-radius: 8px;
    overflow: hidden;
    border: 2px solid rgba(0, 0, 0, 0.8);
    box-shadow: 0 2px 6px rgba(0, 0, 0, 0.5);
  }

  .req-logo-thumb img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  /* Preview Modal Styles */
  .scan-preview-modal-card {
    max-width: 860px;
    width: 95%;
    max-height: 85vh;
    padding: 0;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    background: #0f1422;
    border: 1px solid rgba(139, 92, 246, 0.35);
  }

  .scan-preview-modal-card .modal-header {
    padding: 16px 20px;
    margin-bottom: 0;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    background: #13192b;
    flex-shrink: 0;
  }

  .preview-modal-title-group {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .preview-slug-pill {
    font-family: monospace;
    font-size: 12px;
    color: #38bdf8;
    background: rgba(56, 189, 248, 0.1);
    padding: 2px 8px;
    border-radius: 6px;
  }

  .preview-modal-body {
    padding: 20px;
    display: flex;
    flex-direction: column;
    gap: 16px;
    overflow-y: auto;
    flex: 1;
  }

  .admin-mock-banner-stage {
    width: 100%;
    height: 200px;
    border-radius: 14px;
    overflow: hidden;
    background: #090d16;
    border: 1px solid rgba(255, 255, 255, 0.1);
    position: relative;
  }

  .admin-mock-banner-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .admin-mock-banner-fallback {
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    background: radial-gradient(circle at 50% 30%, rgba(99, 102, 241, 0.2), transparent 70%), #090d16;
    color: #64748b;
  }

  .admin-mock-identity-box {
    display: flex;
    align-items: flex-start;
    gap: 16px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 14px;
    padding: 16px;
  }

  .admin-mock-logo-frame {
    width: 80px;
    height: 80px;
    border-radius: 16px;
    overflow: hidden;
    background: #1e1b4b;
    border: 2px solid rgba(139, 92, 246, 0.4);
    flex-shrink: 0;
  }

  .admin-mock-logo-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .admin-mock-logo-fallback {
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 2rem;
    font-weight: 800;
    color: #c4b5fd;
  }

  .admin-mock-info {
    flex: 1;
  }

  .admin-mock-badge {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    background: rgba(6, 182, 212, 0.12);
    border: 1px solid rgba(6, 182, 212, 0.35);
    border-radius: 9999px;
    padding: 2px 8px;
    font-size: 11px;
    font-weight: 800;
    color: #38bdf8;
    margin-bottom: 6px;
  }

  .admin-mock-name {
    font-size: 1.35rem;
    font-weight: 800;
    color: #ffffff;
    margin: 0 0 6px;
  }

  .admin-mock-desc {
    font-size: 0.85rem;
    color: #94a3b8;
    line-height: 1.5;
    margin: 0 0 10px;
  }

  .admin-mock-socials {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
  }

  /* Candidate Dossier inside modal */
  .admin-candidate-dossier {
    background: rgba(0, 0, 0, 0.3);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 12px;
    padding: 16px;
  }

  .dossier-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
    gap: 12px;
  }

  .dossier-item {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .dossier-item.full-width {
    grid-column: 1 / -1;
  }

  .dossier-lbl {
    font-size: 11px;
    font-weight: 700;
    color: #8c899e;
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }

  .dossier-val {
    font-size: 13px;
    color: #e2e8f0;
    margin: 0;
    white-space: pre-wrap;
    line-height: 1.5;
  }

  .dossier-user {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
    color: #ffffff;
    font-weight: 600;
  }

  .preview-modal-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 10px;
    padding: 14px 20px;
    border-top: 1px solid rgba(255, 255, 255, 0.08);
    background: #13192b;
    flex-shrink: 0;
  }

  .btn-action-approve {
    flex: 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 8px 14px;
    border-radius: 8px;
    background: rgba(16, 185, 129, 0.15);
    border: 1px solid rgba(16, 185, 129, 0.35);
    color: #34d399;
    font-size: 12.5px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-action-approve:hover {
    background: rgba(16, 185, 129, 0.25);
    color: #6ee7b7;
  }

  .btn-action-reject {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 8px 14px;
    border-radius: 8px;
    background: rgba(239, 68, 68, 0.12);
    border: 1px solid rgba(239, 68, 68, 0.3);
    color: #f87171;
    font-size: 12.5px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-action-reject:hover {
    background: rgba(239, 68, 68, 0.22);
    color: #fca5a5;
  }

  .scan-mini-logo {
    width: 38px;
    height: 38px;
    border-radius: 8px;
    object-fit: cover;
  }

  .scan-mini-fallback {
    width: 38px;
    height: 38px;
    border-radius: 8px;
    background: rgba(139, 92, 246, 0.15);
    border: 1px solid rgba(139, 92, 246, 0.3);
    display: flex;
    align-items: center;
    justify-content: center;
    color: #c4b5fd;
  }

  .obra-target-card {
    display: flex;
    gap: 12px;
    align-items: center;
    padding: 10px 12px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.06);
    border-radius: 10px;
  }

  .obra-mini-cover {
    width: 48px;
    height: 68px;
    object-fit: cover;
    border-radius: 6px;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.5);
  }

  .obra-mini-placeholder {
    width: 48px;
    height: 68px;
    background: #1a1d2e;
    border-radius: 6px;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 10px;
    font-weight: 800;
    color: #8c899e;
  }

  .obra-target-info {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .obra-target-label {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: #8c899e;
    font-weight: 700;
  }

  .obra-target-title {
    font-size: 14px;
    font-weight: 700;
    color: #ffffff;
  }

  .obra-link {
    font-size: 12px;
    color: #8b5cf6;
    text-decoration: none;
  }

  .obra-link:hover {
    text-decoration: underline;
  }

  .mini-reject-modal {
    max-width: 480px;
  }

  .btn-danger-confirm {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 10px 18px;
    border-radius: 10px;
    background: #ef4444;
    color: #ffffff;
    border: none;
    font-size: 13.5px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .btn-danger-confirm:hover {
    background: #dc2626;
  }

  @media (max-width: 600px) {
    .admin-page {
      padding: 8px 0;
    }
    .scans-grid,
    .requests-grid {
      grid-template-columns: 1fr;
    }
    .scan-card {
      padding: 14px;
    }
    .scan-metrics-row {
      gap: 10px;
      padding: 8px 10px;
      flex-wrap: wrap;
    }
    .scan-card-footer {
      flex-direction: column;
      align-items: stretch;
      gap: 10px;
    }
    .footer-links {
      justify-content: flex-start;
    }
    .footer-actions {
      grid-template-columns: 1fr 1fr;
    }
  }
  /* M21: with Editar perfil and Membros the labels no longer fit two per row at 320px */
  .footer-actions .btn-icon { min-width: 0; white-space: normal; overflow-wrap: anywhere; }
  @media (max-width: 380px) {
    .footer-actions { grid-template-columns: 1fr; }
  }

  .scan-owner-info {
    margin-top: 10px;
    padding-top: 10px;
    border-top: 1px solid rgba(255, 255, 255, 0.05);
  }

  .owner-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 8px;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 6px;
    font-size: 12px;
  }

  .owner-pill.empty {
    background: rgba(245, 158, 11, 0.1);
    border-color: rgba(245, 158, 11, 0.25);
    color: #fcd34d;
  }

  .owner-lbl {
    color: #8c899e;
    font-size: 11px;
    text-transform: uppercase;
    font-weight: 700;
  }

  .owner-name {
    color: #ffffff;
    font-weight: 600;
  }

  .btn-icon.status {
    background: rgba(99, 102, 241, 0.12);
    border: 1px solid rgba(99, 102, 241, 0.25);
    color: #818cf8;
    gap: 4px;
    padding: 5px 10px;
    font-size: 12px;
  }

  .btn-icon.recover {
    background: rgba(168, 85, 247, 0.12);
    border: 1px solid rgba(168, 85, 247, 0.25);
    color: #c084fc;
    gap: 4px;
    padding: 5px 10px;
    font-size: 12px;
  }

  .audit-log-list {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .audit-card {
    background: rgba(13, 16, 26, 0.7);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 12px;
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .audit-top {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }

  .audit-badge {
    font-size: 11px;
    font-weight: 700;
    padding: 2px 8px;
    border-radius: 6px;
    text-transform: uppercase;
    background: rgba(139, 92, 246, 0.15);
    border: 1px solid rgba(139, 92, 246, 0.3);
    color: #c4b5fd;
  }

  .audit-scan {
    font-size: 13px;
    font-weight: 700;
    color: #ffffff;
  }

  .audit-date {
    margin-left: auto;
    font-size: 12px;
    color: #8c899e;
  }

  .audit-main {
    display: flex;
    align-items: center;
    gap: 16px;
    font-size: 13px;
    flex-wrap: wrap;
  }

  .audit-admin {
    display: flex;
    align-items: center;
    gap: 6px;
    color: #cbd5e1;
  }

  .audit-reason {
    color: #e2e8f0;
  }

  .audit-meta {
    background: rgba(0, 0, 0, 0.4);
    padding: 8px 12px;
    border-radius: 6px;
    font-size: 11px;
    color: #94a3b8;
    margin: 0;
    overflow-x: auto;
  }

  .warning-alert-box {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    background: rgba(239, 68, 68, 0.1);
    border: 1px solid rgba(239, 68, 68, 0.25);
    padding: 12px;
    border-radius: 8px;
    color: #fca5a5;
    font-size: 13px;
    line-height: 1.4;
  }

  .text-danger {
    color: #ef4444;
  }

  .delete-impact-list {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 6px 18px;
    margin: 12px 0 10px;
    padding-left: 18px;
    color: #d8d3e5;
    font-size: 12px;
  }

  .delete-impact-list strong {
    color: #fff;
  }

  @media (max-width: 560px) {
    .delete-impact-list {
      grid-template-columns: 1fr;
    }
  }

  .confirm-target-name {
    color: #f87171;
    font-weight: 700;
    user-select: all;
  }

  .safe-note {
    color: #4ade80;
    font-size: 12px;
    margin-top: 6px;
    font-weight: 500;
  }

  /* M21 follow-ups */
  .btn-followup {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    min-height: 44px;
    padding: 8px 14px;
    border-radius: 8px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.08);
    color: #d1cde0;
  }
  .btn-followup.danger {
    color: #fca5a5;
    border-color: rgba(239, 68, 68, 0.3);
  }
  .btn-followup:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  .followup-form,
  .scan-panel {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 12px;
    padding: 12px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.06);
  }
  .followup-label {
    font-size: 12px;
    color: #9d99ab;
  }
  .followup-input {
    width: 100%;
    box-sizing: border-box;
    padding: 8px 10px;
    border-radius: 8px;
    background: rgba(0, 0, 0, 0.25);
    border: 1px solid rgba(255, 255, 255, 0.1);
    color: #ffffff;
    font: inherit;
  }
  .followup-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .followup-feedback {
    margin: 0 0 12px;
    padding: 10px 14px;
    border-radius: 8px;
    font-size: 13px;
    background: rgba(16, 185, 129, 0.12);
    color: #6ee7b7;
  }
  .followup-feedback.error {
    background: rgba(239, 68, 68, 0.12);
    color: #fca5a5;
  }
  .request-history ul,
  .members-list {
    list-style: none;
    margin: 6px 0 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
    font-size: 12px;
    color: #d1cde0;
  }
  .history-meta {
    color: #9d99ab;
    margin-left: 6px;
  }
  .history-text {
    display: block;
    color: #9d99ab;
    overflow-wrap: anywhere;
  }

</style>
