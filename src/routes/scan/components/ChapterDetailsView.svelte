<script lang="ts">
  import {
    ArrowLeft,
    CalendarPlus,
    CheckCircle2,
    Clock,
    User,
    AlertTriangle,
    Eye,
    ExternalLink,
    RotateCcw,
    Send,
    Pin,
    Pencil,
    Trash2,
    Copy,
    Check,
    FileText,
    Download,
    Layers,
    Users,
    MessageSquare,
    Sparkles,
    Globe,
    Zap
  } from '@lucide/svelte';
  import { enhance } from '$app/forms';
  import { relativeTime } from '$lib/types';
  import { chapterReaderHref } from '$lib/chapter-identity';
  import { evaluateStageClaim } from '$lib/scan-roles';
  import {
    canExtendStageDeadline,
    formatBrtShortDeadline,
    getExtensionBlockedReason,
    isStageDueOverdue
  } from '$lib/scan-deadlines';
  import { submitScanAction } from '$lib/scan-actions';
  import { resolveEquippedCommentBannerVisual } from '$lib/comment-banner';
  import { getCosmeticImageStyle } from '$lib/cosmetic-framing';
  import { getNameColorInfo } from '$lib/name-colors';
  import UserAvatar from '$lib/components/UserAvatar.svelte';
  import WorkCover from './WorkCover.svelte';
  import ClaimStageModal from './ClaimStageModal.svelte';
  import ExtendStageModal from './ExtendStageModal.svelte';
  import ReleaseStageModal from './ReleaseStageModal.svelte';
  import DeleteChapterModal from './DeleteChapterModal.svelte';

  interface Props {
    chapterId: any;
    chapter?: any;
    scan?: any;
    chapters?: any[];
    stages?: any[];
    chapterStages?: any[];
    productionFiles?: any[];
    chapterTimeline?: any[];
    chapterNotes?: any[];
    team?: any[];
    currentUserId?: string;
    userRole?: string;
    userPositions?: any[];
    scanId?: string;
    qcIssues?: any[];
    fromStage?: string;
    onBackToPipeline?: () => void;
    [key: string]: any;
  }

  let {
    chapterId,
    chapter = null,
    scan = null,
    chapters = [],
    chapterStages = [],
    productionFiles = [],
    chapterTimeline = [],
    chapterNotes = [],
    team = [],
    currentUserId = '',
    userRole = 'MEMBER',
    userPositions = [],
    scanId = '',
    qcIssues = [],
    fromStage = 'traducao',
    onBackToPipeline = () => {}
  }: Props = $props();

  let isOwnerOrAdmin = $derived(userRole === 'OWNER' || userRole === 'ADMIN');

  let claimModalStage = $state<{ stage: any; label: string } | null>(null);
  let extendModalStage = $state<{ stage: any; label: string } | null>(null);
  let releaseModalStage = $state<{ stage: any; label: string } | null>(null);
  let showDeleteChapterModal = $state(false);
  let p0ModalBusy = $state(false);
  let p0ModalError = $state<string | null>(null);

  // Find canonical chapter item
  let chapterItem = $derived(
    chapter ||
    (chapters || []).find((c: any) => c && ((c.chapters?.id || c.id) === chapterId || c.target_chapter_id === chapterId)) ||
    (chapters || []).find(Boolean) ||
    null
  );

  let chapterData = $derived(chapterItem?.chapters || chapterItem || {});
  let workData = $derived(chapterData?.works || chapterData?.work || {});
  let actualChapterId = $derived(chapterData.id || chapterId);
  let previewId = $derived(chapterData.target_chapter_id || actualChapterId);
  let isPublished = $derived(chapterData.status === 'PUBLISHED');

  // Robust ID matcher across production and catalog IDs
  function isForThisChapter(recordChapterId: string | null | undefined): boolean {
    if (!recordChapterId) return false;
    return (
      recordChapterId === actualChapterId ||
      recordChapterId === chapterId ||
      recordChapterId === previewId ||
      (chapterData.id && recordChapterId === chapterData.id) ||
      (chapterData.target_chapter_id && recordChapterId === chapterData.target_chapter_id)
    );
  }

  // Active navigation tab
  let activeTab = $state<'overview' | 'team' | 'comments'>('overview');

  // Stages for this chapter sorted by display_order
  let currentChapterStages = $derived(
    chapterStages
      .filter((cs: any) => isForThisChapter(cs.production_chapter_id) || isForThisChapter(cs.chapter_id))
      .sort((a: any, b: any) => (a.stage?.display_order || 0) - (b.stage?.display_order || 0))
  );

  // Canonical stages map
  function getStageBySlug(slug: string) {
    return currentChapterStages.find((cs: any) => {
      const s = (cs.stage?.slug || '').toLowerCase().trim();
      if (slug === 'raw') return s === 'raw' || s === 'raw_provider' || s === 'raw provider';
      if (slug === 'traducao') return s === 'traducao' || s === 'translation';
      if (slug === 'qc' || slug === 'revisor_qc') return s === 'revisor_qc' || s === 'qc' || s === 'revisao' || s === 'revisor (qc)';
      if (slug === 'clean_redraw') return s === 'clean_redraw' || s === 'clean' || s === 'clean/redraw' || s === 'redraw';
      if (slug === 'typeset') return s === 'typeset' || s === 'letrista';
      if (slug === 'pre_aprovado') return s === 'pre_aprovado' || s === 'ready' || s === 'pronto_pra_upar' || s === 'preview';
      if (slug === 'publicado') return s === 'publicado' || s === 'published';
      return s === slug;
    });
  }

  let rawStage = $derived(getStageBySlug('raw'));
  let traducaoStage = $derived(getStageBySlug('traducao'));
  let cleanStage = $derived(getStageBySlug('clean_redraw'));
  let typesetStage = $derived(getStageBySlug('typeset'));
  let qcStage = $derived(getStageBySlug('revisor_qc'));
  let preAprovadoStage = $derived(getStageBySlug('pre_aprovado'));
  let publicadoStage = $derived(getStageBySlug('publicado'));

  // Calculate current active overall stage
  let currentActiveStage = $derived(() => {
    const inProgress = currentChapterStages.filter((s: any) => s.status === 'IN_PROGRESS');
    if (inProgress.length > 0) return inProgress.map((s: any) => s.stage?.name).join(' & ');
    const rework = currentChapterStages.filter((s: any) => s.status === 'REWORK');
    if (rework.length > 0) return `Retrabalho em ${rework.map((s: any) => s.stage?.name).join(' & ')}`;
    const avail = currentChapterStages.filter((s: any) => s.status === 'AVAILABLE');
    if (avail.length > 0) return `Disponível (${avail.map((s: any) => s.stage?.name).join(', ')})`;
    if (chapterData.status === 'PUBLISHED') return 'Publicado';
    if (chapterData.status === 'READY') return 'Pronto para publicação';
    return rawStage?.stage?.name || 'RAW';
  });

  // Files for this chapter
  let currentChapterFiles = $derived(
    productionFiles
      .filter((f: any) => isForThisChapter(f.production_chapter_id) || isForThisChapter(f.chapter_id))
      .sort((a: any, b: any) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
  );

  // Timeline for this chapter
  let currentChapterTimeline = $derived(
    chapterTimeline
      .filter((t: any) => isForThisChapter(t.production_chapter_id) || isForThisChapter(t.chapter_id))
      .sort((a: any, b: any) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
  );

  // Notes for this chapter
  let currentChapterNotes = $derived(
    chapterNotes
      .filter((note: any) => isForThisChapter(note.production_chapter_id) || isForThisChapter(note.chapter_id))
      .sort((a: any, b: any) => Number(b.is_pinned) - Number(a.is_pinned) || new Date(a.created_at).getTime() - new Date(b.created_at).getTime())
  );

  // Open QC count
  let currentQcIssues = $derived(
    qcIssues.filter((q: any) => isForThisChapter(q.chapter_id))
  );
  let openQcCount = $derived(currentQcIssues.filter((q: any) => q.status === 'OPEN').length);

  // Ready to publish evaluation
  let isReadyToPublish = $derived(
    chapterData.status === 'READY' ||
    (currentChapterStages.length > 0 &&
      currentChapterStages.every((s: any) => s.status === 'DONE' || s.stage?.slug === 'publicado'))
  );

  // Catalog publication status vs Internal Scan Production status
  let isCatalogPublished = $derived(
    chapterData.status === 'PUBLISHED' || Boolean(chapterData.target_chapter_id)
  );

  let isProductionCompleted = $derived(
    currentChapterStages.length > 0 && currentChapterStages.every((s: any) => s.status === 'DONE')
  );

  let chapterWorkflowStatusText = $derived(() => {
    if (chapterData.status === 'PUBLISHED' && isProductionCompleted) {
      return 'Concluída';
    }
    return currentActiveStage();
  });

  // Pre-approved evaluation:
  // In the active production pipeline, Pre-approved depends on QC stage completion.
  // Never shortcut to "Aprovado" if prior editorial stages (typeset, qc, etc.) are still pending or in progress!
  let isPreApproved = $derived.by(() => {
    if (preAprovadoStage) {
      return preAprovadoStage.status === 'DONE';
    }
    // If QC, Typeset, Tradução, or Clean are pending / in progress / rework, it cannot be pre-approved
    if (qcStage && qcStage.status !== 'DONE') {
      return false;
    }
    if (typesetStage && typesetStage.status !== 'DONE') {
      return false;
    }
    if (traducaoStage && traducaoStage.status !== 'DONE') {
      return false;
    }
    if (cleanStage && cleanStage.status !== 'DONE') {
      return false;
    }
    // If QC is finished with zero open issues
    if (qcStage?.status === 'DONE' && openQcCount === 0) {
      return true;
    }
    // If all production stages are done and status is published or ready
    if (isProductionCompleted) {
      return true;
    }
    if (chapterData.status === 'READY') {
      return true;
    }
    return false;
  });

  // Production Published: Has this active production cycle itself been completed and published?
  let isProductionPublished = $derived.by(() => {
    if (publicadoStage) return publicadoStage.status === 'DONE';
    return isProductionCompleted && chapterData.status === 'PUBLISHED';
  });

  // Human stage label for back button
  let fromStageLabel = $derived(() => {
    if (fromStage === 'traducao') return 'Tradução';
    if (fromStage === 'clean_redraw') return 'Clean/Redraw';
    if (fromStage === 'typeset') return 'Typeset';
    if (fromStage === 'raw') return 'Raw Provider';
    if (fromStage === 'qc' || fromStage === 'revisor_qc') return 'Revisor (QC)';
    if (fromStage === 'pre_aprovado') return 'Pré-aprovado';
    if (fromStage === 'publicado') return 'Publicado';
    return 'Pipeline';
  });

  const TIMELINE_EVENT_LABELS: Record<string, string> = {
    CREATED: 'Criado na pipeline',
    CLAIMED: 'Etapa assumida',
    RELEASED: 'Devolvida à fila',
    VOLUNTARY_RELEASE: 'Devolução voluntária',
    EXPIRED_DEVOLUTION: 'Devolvida por prazo expirado',
    DEADLINE_EXTENDED: 'Prazo prorrogado',
    EXTENDED: 'Prazo prorrogado',
    FILE_UPLOADED: 'Entrega enviada',
    DELIVERED: 'Etapa entregue',
    STAGE_COMPLETED: 'Etapa concluída',
    COMPLETED: 'Concluído',
    QC_ISSUE_CREATED: 'Apontamento de QC aberto',
    QC_REWORK_REQUESTED: 'Correção solicitada no QC',
    QC_APPROVED: 'Aprovado no QC',
    PUBLISHED: 'Capítulo publicado',
    CHAPTER_PUBLISHED: 'Capítulo publicado',
    CHAPTER_PUBLISHED_SIMULATION: 'Simulação de publicação',
    UNPUBLISHED: 'Capítulo despublicado',
    STAGE_RESET: 'Etapa reaberta',
    REASSIGNED: 'Responsável reatribuído'
  };

  function formatTimelineEventLabel(eventType: string | null | undefined): string {
    const key = String(eventType || '').trim().toUpperCase();
    return TIMELINE_EVENT_LABELS[key] || key || 'Evento';
  }

  const STAGE_SLUG_LABELS: Record<string, string> = {
    raw: 'RAW Provider',
    raw_provider: 'RAW Provider',
    traducao: 'Tradução',
    clean_redraw: 'Clean/Redraw',
    typeset: 'Typeset',
    revisor_qc: 'Revisor (QC)',
    qc: 'Revisor (QC)',
    pre_aprovado: 'Pré-aprovado',
    publicado: 'Publicado'
  };

  function formatStageSlugLabel(slug: string | null | undefined): string {
    const key = String(slug || '').trim().toLowerCase();
    return STAGE_SLUG_LABELS[key] || slug || 'Etapa';
  }

  // Comments composer state
  let newNoteBody = $state('');
  let newNoteKind = $state<'NORMAL' | 'IMPORTANT' | 'PENDING'>('NORMAL');
  let isSubmittingNote = $state(false);
  let noteFeedback = $state<{ type: 'success' | 'error'; text: string } | null>(null);

  // Editing state
  let editingNoteId = $state<string | null>(null);
  let editingNoteBody = $state('');
  let editingNoteKind = $state<'NORMAL' | 'IMPORTANT' | 'PENDING'>('NORMAL');

  function beginNoteEdit(note: any) {
    editingNoteId = note.id;
    editingNoteBody = note.body || '';
    editingNoteKind = note.kind || 'NORMAL';
  }

  function cancelNoteEdit() {
    editingNoteId = null;
    editingNoteBody = '';
    editingNoteKind = 'NORMAL';
  }

  // Copy Credits Sheet state
  let copiedCredits = $state(false);

  function resolveStageMember(userId?: string | null) {
    if (!userId) return null;
    return team.find((m: any) => m.id === userId || m.user_id === userId) || null;
  }

  function formatStageAssignee(cs: any): {
    name: string;
    avatar: any;
    username: string | null;
    isAssigned: boolean;
  } {
    if (!cs) return { name: 'Ainda não definido', avatar: null, username: null, isAssigned: false };
    if (cs.assignee?.display_name || cs.assignee?.username) {
      const fallback = resolveStageMember(cs.assigned_to);
      return {
        name: `@${cs.assignee.display_name || cs.assignee.username}`,
        avatar: cs.assignee,
        username: cs.assignee.username || fallback?.username || null,
        isAssigned: true
      };
    }
    if (cs.status === 'DONE' && (cs.completer?.display_name || cs.completer?.username)) {
      const fallback = resolveStageMember(cs.completed_by);
      return {
        name: `@${cs.completer.display_name || cs.completer.username}`,
        avatar: cs.completer,
        username: cs.completer.username || fallback?.username || null,
        isAssigned: true
      };
    }
    const assignedMember = resolveStageMember(cs.assigned_to);
    if (assignedMember) {
      return {
        name: `@${assignedMember.display_name || assignedMember.username}`,
        avatar: assignedMember,
        username: assignedMember.username || null,
        isAssigned: true
      };
    }
    return { name: 'Ainda não definido', avatar: null, username: null, isAssigned: false };
  }

  function getFlowVisualStatus(cs: any, fallbackClass = 'waiting'): string {
    if (!cs) return fallbackClass;
    const raw = String(cs.status || 'WAITING').toUpperCase();
    if (raw === 'IN_PROGRESS' && isStageDueOverdue(cs.due_at)) return 'overdue';
    return raw.toLowerCase();
  }

  function getFlowStatusLabel(cs: any): string {
    if (!cs) return 'Aguardando';
    const raw = String(cs.status || 'WAITING').toUpperCase();
    if (raw === 'IN_PROGRESS' && isStageDueOverdue(cs.due_at)) return 'Atrasada';
    return getStatusLabel(raw);
  }

  function canClaimFlowStage(cs: any, canonicalSlug: string): boolean {
    if (!cs || !cs.id) return false;
    const st = String(cs.status || '').toUpperCase();
    if (st !== 'AVAILABLE' && !(st === 'REWORK' && !cs.assigned_to)) return false;
    const ev = evaluateStageClaim(userRole, userPositions, cs.stage?.slug || canonicalSlug);
    return ev.canClaim || isOwnerOrAdmin;
  }

  function canManageFlowStage(cs: any): boolean {
    if (!cs || !cs.id || !cs.assigned_to) return false;
    const st = String(cs.status || '').toUpperCase();
    if (st !== 'IN_PROGRESS' && st !== 'REWORK') return false;
    return cs.assigned_to === currentUserId || isOwnerOrAdmin;
  }

  async function handleConfirmClaim(payload: { stageId: string; dueAt: string; notes: string }) {
    p0ModalBusy = true;
    p0ModalError = null;
    const res = await submitScanAction('claimStage', {
      chapter_stage_id: payload.stageId,
      due_at: payload.dueAt,
      notes: payload.notes || null
    });
    p0ModalBusy = false;
    if (!res.ok) {
      p0ModalError = res.message || 'Não foi possível assumir esta etapa.';
      return;
    }
    claimModalStage = null;
  }

  async function handleConfirmExtend(payload: { stageId: string; newDueAt: string }) {
    p0ModalBusy = true;
    p0ModalError = null;
    const res = await submitScanAction('extendStageDeadline', {
      chapter_stage_id: payload.stageId,
      new_due_at: payload.newDueAt
    });
    p0ModalBusy = false;
    if (!res.ok) {
      p0ModalError = res.message || 'Não foi possível prorrogar este prazo.';
      return;
    }
    extendModalStage = null;
  }

  async function handleConfirmRelease(payload: { stageId: string; reason: string }) {
    p0ModalBusy = true;
    p0ModalError = null;
    const res = await submitScanAction('releaseStage', {
      chapter_stage_id: payload.stageId,
      reason: payload.reason
    });
    p0ModalBusy = false;
    if (!res.ok) {
      p0ModalError = res.message || 'Não foi possível devolver a etapa à fila.';
      return;
    }
    releaseModalStage = null;
  }

  async function handleConfirmDeleteChapter(payload: {
    productionChapterId: string;
    confirmation: string;
    reason: string;
  }) {
    p0ModalBusy = true;
    p0ModalError = null;
    const res = await submitScanAction('deleteProductionChapter', {
      production_chapter_id: payload.productionChapterId,
      confirmation: payload.confirmation,
      reason: payload.reason
    });
    p0ModalBusy = false;
    if (!res.ok) {
      p0ModalError = res.message || 'Não foi possível excluir o capítulo da pipeline.';
      return;
    }
    showDeleteChapterModal = false;
    onBackToPipeline();
  }

  let completedFlowCount = $derived.by(() => {
    let n = 0;
    if (rawStage?.status === 'DONE') n++;
    if (traducaoStage?.status === 'DONE') n++;
    if (cleanStage?.status === 'DONE') n++;
    if (typesetStage?.status === 'DONE') n++;
    if (qcStage?.status === 'DONE') n++;
    if (isPreApproved) n++;
    if (isProductionPublished || isCatalogPublished) n++;
    return n;
  });

  let rawAssignee = $derived(formatStageAssignee(rawStage));
  let tradAssignee = $derived(formatStageAssignee(traducaoStage));
  let cleanAssignee = $derived(formatStageAssignee(cleanStage));
  let typesetAssignee = $derived(formatStageAssignee(typesetStage));
  let qcAssignee = $derived(formatStageAssignee(qcStage));

  function copyCreditsToClipboard() {
    const rawName = formatStageAssignee(rawStage).name;
    const tradName = formatStageAssignee(traducaoStage).name;
    const cleanName = formatStageAssignee(cleanStage).name;
    const typesetName = formatStageAssignee(typesetStage).name;
    const qcName = formatStageAssignee(qcStage).name;
    const scanName = scan?.name || 'Project Nox';

    const text = [
      `== FICHA TÉCNICA — ${workData.title || 'Obra'} ==`,
      `Capítulo: #${chapterData.chapter_number || chapterData.number || '—'}${chapterData.chapter_title ? ' — ' + chapterData.chapter_title : ''}`,
      `RAW Provider: ${rawName}`,
      `Tradução: ${tradName}`,
      `Clean / Redraw: ${cleanName}`,
      `Typeset: ${typesetName}`,
      `Revisor (QC): ${qcName}`,
      `Scan: ${scanName}`
    ].join('\n');

    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      navigator.clipboard.writeText(text).then(() => {
        copiedCredits = true;
        setTimeout(() => { copiedCredits = false; }, 3000);
      });
    }
  }

  function formatBytes(bytes: number): string {
    if (!bytes || bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  }

  function getStatusLabel(status: string): string {
    switch (String(status || '').toUpperCase()) {
      case 'DONE': return 'Concluída';
      case 'IN_PROGRESS': return 'Em andamento';
      case 'AVAILABLE': return 'Disponível';
      case 'REWORK': return 'Retrabalho';
      case 'BLOCKED': return 'Bloqueada';
      case 'WAITING': return 'Aguardando';
      default: return 'Pendente';
    }
  }
</script>

<div class="chapter-details-root">
  <!-- Top Navigation & Action Header -->
  <header class="chapter-nav-header">
    <div class="header-left-cluster">
      <button
        type="button"
        class="btn-back-stage"
        onclick={onBackToPipeline}
        title="Retornar à lista anterior"
      >
        <ArrowLeft size={16} />
        <span class="btn-back-text-full">Voltar para {fromStageLabel()}</span>
        <span class="btn-back-text-short">Voltar</span>
      </button>

      <div class="header-breadcrumbs">
        <span class="crumb-scan">{scan?.name || 'Project Nox'}</span>
        <span class="crumb-sep">/</span>
        <span class="crumb-work">{workData.title || 'Obra em Produção'}</span>
        <span class="crumb-sep">/</span>
        <span class="crumb-current">Cap. #{chapterData.chapter_number || chapterData.number || '—'}</span>
      </div>
    </div>

    <div class="header-right-actions">
      {#if isOwnerOrAdmin && actualChapterId}
        <button
          type="button"
          class="btn-header-delete-pipeline"
          onclick={() => {
            p0ModalError = null;
            showDeleteChapterModal = true;
          }}
          title="Excluir capítulo da pipeline interna"
        >
          <Trash2 size={14} />
          <span class="btn-delete-text-full">Excluir da pipeline</span>
          <span class="btn-delete-text-short">Excluir</span>
        </button>
      {/if}
      {#if fromStage === 'revisor_qc' || !isPublished || !chapterReaderHref(chapterData.target_chapter_id || previewId)}
        <a
          href="/scan?tab=qc_leitor&id={actualChapterId}"
          class="btn-action-preview btn-action-qc-reader"
          title="Abrir Leitor de Revisão Privado (QC)"
        >
          <Eye size={14} />
          <span class="btn-preview-text-full">Abrir leitor QC</span>
          <span class="btn-preview-text-short">Leitor QC</span>
        </a>
      {:else}
        <a
          href={chapterReaderHref(chapterData.target_chapter_id || previewId)}
          target="_blank"
          rel="noopener noreferrer"
          class="btn-action-preview"
          title="Visualizar capítulo publicado no leitor do catálogo"
        >
          <Eye size={14} />
          <span class="btn-preview-text-full">Ver no Site</span>
          <span class="btn-preview-text-short">Ver</span>
          <ExternalLink size={12} class="icon-subtle icon-preview-external" />
        </a>
      {/if}
    </div>
  </header>

  <!-- Chapter Hero Banner -->
  <section class="chapter-hero-card">
    <div class="hero-cover-wrap">
      <WorkCover
        coverId={workData.cover_id}
        coverUrl={workData.cover_url || ''}
        title={workData.title || 'Capa'}
        width={82}
        height={116}
        radius={10}
      />
    </div>

    <div class="hero-info-stack">
      <div class="hero-title-group">
        <span class="hero-series-title">{workData.title || 'Obra em Produção'}</span>
        <h1 class="hero-chapter-title">
          Capítulo #{chapterData.chapter_number || chapterData.number || '—'}
          {#if chapterData.chapter_title || chapterData.title}
            <span class="hero-title-separator">—</span>
            <span class="hero-chapter-sub">{chapterData.chapter_title || chapterData.title}</span>
          {/if}
        </h1>
      </div>

      <!-- Summary Metadata Badges -->
      <div class="hero-badges-row">
        <!-- 1. Catálogo status (No site) -->
        <div class="badge-item catalog-status-badge" class:is-published={isCatalogPublished}>
          <span class="badge-dot" class:dot-green={isCatalogPublished} class:dot-amber={!isCatalogPublished}></span>
          <span class="badge-label">Catálogo:</span>
          <strong>{isCatalogPublished ? 'Publicado no site' : 'Não publicado'}</strong>
        </div>

        <!-- 2. Workflow status (Na scan) -->
        <div class="badge-item current-stage-badge">
          <span class="badge-dot pulse-purple"></span>
          <span class="badge-label">Produção:</span>
          <strong>{chapterWorkflowStatusText()}</strong>
        </div>

        <!-- 3. Prioridade -->
        <div class="badge-item priority-badge">
          <Clock size={12} class="badge-icon-subtle" />
          <span class="badge-label">Prioridade:</span>
          <strong>{chapterData.priority || 'Normal'}</strong>
        </div>

        <!-- 4. Scan -->
        <div class="badge-item scan-badge">
          <span class="badge-label">Scan:</span>
          <strong>{scan?.name || 'Project Nox'}</strong>
        </div>

        <!-- 5. QC Alert if open -->
        {#if openQcCount > 0}
          <div class="badge-item qc-alert-badge">
            <AlertTriangle size={12} />
            <strong>QC: {openQcCount} pendência{openQcCount > 1 ? 's' : ''}</strong>
          </div>
        {/if}

        <!-- 6. Action button: Publicar capítulo (Dedicated position inside info row) -->
        {#if ['OWNER', 'ADMIN'].includes(userRole) && !isCatalogPublished && isReadyToPublish}
          <form method="POST" action="?/publishProductionChapter" use:enhance class="publish-form-inline">
            <input type="hidden" name="production_chapter_id" value={actualChapterId} />
            <input type="hidden" name="scan_id" value={scanId} />
            <button
              type="submit"
              class="btn-badge-publish"
              title="Aprovar e publicar este capítulo no catálogo público"
            >
              <CheckCircle2 size={13} />
              <span>Publicar Capítulo</span>
            </button>
          </form>
        {/if}
      </div>
    </div>
  </section>

  <!-- Segmented Primary Navigation Tabs -->
  <nav class="chapter-details-tabs" aria-label="Navegação da página do capítulo">
    <button
      type="button"
      class="details-tab-btn"
      class:is-active={activeTab === 'overview'}
      onclick={() => (activeTab = 'overview')}
    >
      <Layers size={15} />
      <span>Visão Geral</span>
    </button>

    <button
      type="button"
      class="details-tab-btn"
      class:is-active={activeTab === 'team'}
      onclick={() => (activeTab = 'team')}
    >
      <Users size={15} />
      <span class="tab-label-full">Créditos e Equipe</span>
      <span class="tab-label-short">Equipe</span>
    </button>

    <button
      type="button"
      class="details-tab-btn"
      class:is-active={activeTab === 'comments'}
      onclick={() => (activeTab = 'comments')}
    >
      <MessageSquare size={15} />
      <span>Comentários</span>
      {#if currentChapterNotes.length > 0}
        <span class="tab-count-pill">{currentChapterNotes.length}</span>
      {/if}
    </button>
  </nav>

  <!-- TAB 1: VISÃO GERAL (COMPACT PIPELINE WITH PARALLEL TRADUÇÃO + CLEAN/REDRAW) -->
  {#if activeTab === 'overview'}
    {#snippet renderFlowAssignee(cs: any)}
      {@const info = formatStageAssignee(cs)}
      <div class="node-assignee">
        <User size={12} />
        {#if info.username}
          <a href="/u/{info.username}" class="node-assignee-link" title={info.name}>{info.name}</a>
        {:else}
          <span title={info.name}>{info.name}</span>
        {/if}
      </div>
      {#if cs?.due_at && String(cs?.status || '').toUpperCase() === 'IN_PROGRESS'}
        {@const dueShort = formatBrtShortDeadline(cs.due_at)}
        {#if dueShort}
          <div class="node-due-meta" class:is-overdue={isStageDueOverdue(cs.due_at)}>
            <Clock size={11} />
            <span>{isStageDueOverdue(cs.due_at) ? `Venceu ${dueShort}` : `Prazo ${dueShort}`}</span>
          </div>
        {/if}
      {/if}
    {/snippet}

    {#snippet renderFlowStageActions(cs: any, canonicalSlug: string, stageLabel: string)}
      {#if cs?.id && (canClaimFlowStage(cs, canonicalSlug) || canManageFlowStage(cs))}
        <div class="node-actions-row">
          {#if canClaimFlowStage(cs, canonicalSlug)}
            <button
              type="button"
              class="btn-flow-stage is-claim"
              onclick={() => {
                p0ModalError = null;
                claimModalStage = { stage: cs, label: stageLabel };
              }}
            >
              <Zap size={11} />
              <span>Assumir</span>
            </button>
          {/if}
          {#if canManageFlowStage(cs)}
            {#if cs.status === 'IN_PROGRESS' && cs.due_at}
              <button
                type="button"
                class="btn-flow-stage is-extend"
                disabled={!canExtendStageDeadline(cs)}
                title={canExtendStageDeadline(cs)
                  ? 'Prorrogar prazo até D+3'
                  : (getExtensionBlockedReason(cs) || 'Prorrogação indisponível')}
                onclick={() => {
                  p0ModalError = null;
                  extendModalStage = { stage: cs, label: stageLabel };
                }}
              >
                <CalendarPlus size={11} />
                <span>Prorrogar</span>
              </button>
            {/if}
            <button
              type="button"
              class="btn-flow-stage is-release"
              title="Devolver etapa à fila"
              onclick={() => {
                p0ModalError = null;
                releaseModalStage = { stage: cs, label: stageLabel };
              }}
            >
              <RotateCcw size={11} />
              <span>Devolver</span>
            </button>
          {/if}
        </div>
      {/if}
    {/snippet}

    <div class="tab-pane-overview">
      <div class="overview-section-header">
        <div class="overview-head-row">
          <h2 class="overview-heading">Fluxo Editorial da Produção</h2>
          <span class="overview-progress-pill">{completedFlowCount} de 7 etapas concluídas</span>
        </div>
        <p class="overview-subtitle">
          Acompanhe o estado de cada etapa em tempo real. Tradução e Clean/Redraw ocorrem em paralelo após a disponibilização do RAW.
        </p>
      </div>

      <!-- DESKTOP PIPELINE FLOW: RAW -> [ Tradução // Clean ] -> Typeset -> QC -> Pré -> Pub -->
      <div class="desktop-pipeline-flow-scroll">
        <div class="desktop-pipeline-flow" aria-label="Diagrama do fluxo da pipeline">
          <!-- 1. RAW PROVIDER -->
          <div class="flow-stage-node status-{getFlowVisualStatus(rawStage)}">
            <div class="node-header">
              <span class="node-step-tag">Etapa 1</span>
              <span class="node-status-pill">{getFlowStatusLabel(rawStage)}</span>
            </div>
            <div class="node-title">RAW Provider</div>
            {@render renderFlowAssignee(rawStage)}
            {@render renderFlowStageActions(rawStage, 'raw', 'RAW Provider')}
          </div>

          <!-- Connector: RAW to Parallel Branch -->
          <div class="flow-connector split-fork" aria-hidden="true">
            <svg viewBox="0 0 40 120" class="fork-svg">
              <path d="M 0 60 L 20 60 L 20 25 L 40 25 M 20 60 L 20 95 L 40 95" fill="none" stroke="rgba(139, 92, 246, 0.55)" stroke-width="2" />
            </svg>
          </div>

          <!-- 2. PARALLEL BLOCK: TRADUÇÃO & CLEAN/REDRAW -->
          <div class="flow-parallel-column">
            <div class="parallel-block-label">Etapas Paralelas</div>

            <!-- Upper Branch: Tradução -->
            <div class="flow-stage-node parallel-node status-{getFlowVisualStatus(traducaoStage)}">
              <div class="node-header">
                <span class="node-step-tag">Etapa 2</span>
                <span class="node-status-pill">{getFlowStatusLabel(traducaoStage)}</span>
              </div>
              <div class="node-title">Tradução</div>
              {@render renderFlowAssignee(traducaoStage)}
              {@render renderFlowStageActions(traducaoStage, 'traducao', 'Tradução')}
            </div>

            <!-- Lower Branch: Clean/Redraw -->
            <div class="flow-stage-node parallel-node status-{getFlowVisualStatus(cleanStage)}">
              <div class="node-header">
                <span class="node-step-tag">Etapa 3</span>
                <span class="node-status-pill">{getFlowStatusLabel(cleanStage)}</span>
              </div>
              <div class="node-title">Clean / Redraw</div>
              {@render renderFlowAssignee(cleanStage)}
              {@render renderFlowStageActions(cleanStage, 'clean_redraw', 'Clean / Redraw')}
            </div>
          </div>

          <!-- Connector: Parallel Join into Typeset -->
          <div class="flow-connector join-fork" aria-hidden="true">
            <svg viewBox="0 0 40 120" class="fork-svg">
              <path d="M 0 25 L 20 25 L 20 60 L 40 60 M 0 95 L 20 95 L 20 60" fill="none" stroke="rgba(139, 92, 246, 0.55)" stroke-width="2" />
            </svg>
          </div>

          <!-- 3. TYPESET -->
          <div class="flow-stage-node status-{getFlowVisualStatus(typesetStage)}">
            <div class="node-header">
              <span class="node-step-tag">Etapa 4</span>
              <span class="node-status-pill">{getFlowStatusLabel(typesetStage)}</span>
            </div>
            <div class="node-title">Typeset</div>
            {@render renderFlowAssignee(typesetStage)}
            {@render renderFlowStageActions(typesetStage, 'typeset', 'Typeset')}
          </div>

          <!-- Arrow Connector -->
          <div class="flow-connector straight-arrow" aria-hidden="true">
            <div class="arrow-line"></div>
          </div>

          <!-- 4. REVISOR (QC) -->
          <div class="flow-stage-node status-{getFlowVisualStatus(qcStage)}">
            <div class="node-header">
              <span class="node-step-tag">Etapa 5</span>
              <span class="node-status-pill">{getFlowStatusLabel(qcStage)}</span>
            </div>
            <div class="node-title">Revisor (QC)</div>
            {@render renderFlowAssignee(qcStage)}
            {@render renderFlowStageActions(qcStage, 'revisor_qc', 'Revisor (QC)')}
          </div>

          <!-- Arrow Connector -->
          <div class="flow-connector straight-arrow" aria-hidden="true">
            <div class="arrow-line"></div>
          </div>

          <!-- 5. PRÉ-APROVADO -->
          <div class="flow-stage-node status-{isPreApproved ? 'done' : qcStage?.status === 'IN_PROGRESS' ? 'in_progress' : isReadyToPublish ? 'available' : 'waiting'}">
            <div class="node-header">
              <span class="node-step-tag">Etapa 6</span>
              <span class="node-status-pill">{isPreApproved ? 'Aprovado' : qcStage?.status === 'IN_PROGRESS' ? 'Em validação' : isReadyToPublish ? 'Pronto' : 'Aguardando'}</span>
            </div>
            <div class="node-title">Pré-aprovado</div>
            <div class="node-assignee">
              <CheckCircle2 size={12} />
              <span>Validação final e build</span>
            </div>
          </div>

          <!-- Arrow Connector -->
          <div class="flow-connector straight-arrow" aria-hidden="true">
            <div class="arrow-line"></div>
          </div>

          <!-- 6. PUBLICADO -->
          <div class="flow-stage-node status-{isProductionPublished ? 'done' : isCatalogPublished ? 'catalog_done' : isReadyToPublish ? 'available' : 'waiting'}">
            <div class="node-header">
              <span class="node-step-tag">Etapa 7</span>
              <span class="node-status-pill">{isProductionPublished ? 'No Ar' : isCatalogPublished ? 'No Ar (Catálogo)' : isReadyToPublish ? 'Pronto' : 'Pendente'}</span>
            </div>
            <div class="node-title">Publicado</div>
            <div class="node-assignee">
              <Globe size={12} />
              <span>Catálogo Project Nox</span>
            </div>
          </div>
        </div>
      </div>

      <!-- MOBILE VERTICAL COMPACT TIMELINE (CLEAN, NO HORIZONTAL SCROLL) -->
      <div class="mobile-vertical-timeline">
        <!-- 1. RAW -->
        <div class="mobile-timeline-card status-{getFlowVisualStatus(rawStage)}">
          <div class="card-timeline-left">
            <span class="timeline-step-bubble">1</span>
          </div>
          <div class="card-timeline-content">
            <div class="timeline-card-top">
              <span class="timeline-stage-title">RAW Provider</span>
              <span class="timeline-status-tag">{getFlowStatusLabel(rawStage)}</span>
            </div>
            {@render renderFlowAssignee(rawStage)}
            {@render renderFlowStageActions(rawStage, 'raw', 'RAW Provider')}
          </div>
        </div>

        <!-- 2. PARALLEL CONTAINER (TRADUÇÃO + CLEAN/REDRAW) -->
        <div class="mobile-parallel-container">
          <div class="parallel-spine-indicator">
            <span class="parallel-spine-tag">Etapas Paralelas</span>
          </div>

          <div class="mobile-parallel-subcards">
            <!-- Tradução -->
            <div class="mobile-timeline-card sub-parallel status-{getFlowVisualStatus(traducaoStage)}">
              <div class="card-timeline-left">
                <span class="timeline-step-bubble">2</span>
              </div>
              <div class="card-timeline-content">
                <div class="timeline-card-top">
                  <span class="timeline-stage-title">Tradução</span>
                  <span class="timeline-status-tag">{getFlowStatusLabel(traducaoStage)}</span>
                </div>
                {@render renderFlowAssignee(traducaoStage)}
                {@render renderFlowStageActions(traducaoStage, 'traducao', 'Tradução')}
              </div>
            </div>

            <!-- Clean / Redraw -->
            <div class="mobile-timeline-card sub-parallel status-{getFlowVisualStatus(cleanStage)}">
              <div class="card-timeline-left">
                <span class="timeline-step-bubble">3</span>
              </div>
              <div class="card-timeline-content">
                <div class="timeline-card-top">
                  <span class="timeline-stage-title">Clean / Redraw</span>
                  <span class="timeline-status-tag">{getFlowStatusLabel(cleanStage)}</span>
                </div>
                {@render renderFlowAssignee(cleanStage)}
                {@render renderFlowStageActions(cleanStage, 'clean_redraw', 'Clean / Redraw')}
              </div>
            </div>
          </div>
        </div>

        <!-- 3. TYPESET -->
        <div class="mobile-timeline-card status-{getFlowVisualStatus(typesetStage)}">
          <div class="card-timeline-left">
            <span class="timeline-step-bubble">4</span>
            <div class="timeline-vertical-spine"></div>
          </div>
          <div class="card-timeline-content">
            <div class="timeline-card-top">
              <span class="timeline-stage-title">Typeset</span>
              <span class="timeline-status-tag">{getFlowStatusLabel(typesetStage)}</span>
            </div>
            {@render renderFlowAssignee(typesetStage)}
            {@render renderFlowStageActions(typesetStage, 'typeset', 'Typeset')}
          </div>
        </div>

        <!-- 4. REVISOR (QC) -->
        <div class="mobile-timeline-card status-{getFlowVisualStatus(qcStage)}">
          <div class="card-timeline-left">
            <span class="timeline-step-bubble">5</span>
            <div class="timeline-vertical-spine"></div>
          </div>
          <div class="card-timeline-content">
            <div class="timeline-card-top">
              <span class="timeline-stage-title">Revisor (QC)</span>
              <span class="timeline-status-tag">{getFlowStatusLabel(qcStage)}</span>
            </div>
            {@render renderFlowAssignee(qcStage)}
            {@render renderFlowStageActions(qcStage, 'revisor_qc', 'Revisor (QC)')}
          </div>
        </div>

        <!-- 6. PRÉ-APROVADO -->
        <div class="mobile-timeline-card status-{isPreApproved ? 'done' : qcStage?.status === 'IN_PROGRESS' ? 'in_progress' : isReadyToPublish ? 'available' : 'waiting'}">
          <div class="card-timeline-left">
            <span class="timeline-step-bubble">6</span>
            <div class="timeline-vertical-spine"></div>
          </div>
          <div class="card-timeline-content">
            <div class="timeline-card-top">
              <span class="timeline-stage-title">Pré-aprovado</span>
              <span class="timeline-status-tag">{isPreApproved ? 'Aprovado' : qcStage?.status === 'IN_PROGRESS' ? 'Em validação' : isReadyToPublish ? 'Pronto' : 'Aguardando'}</span>
            </div>
            <div class="timeline-card-assignee">
              <CheckCircle2 size={12} />
              <span>Validação final e build aprovados</span>
            </div>
          </div>
        </div>

        <!-- 7. PUBLICADO -->
        <div class="mobile-timeline-card status-{isProductionPublished ? 'done' : isCatalogPublished ? 'catalog_done' : isReadyToPublish ? 'available' : 'waiting'}">
          <div class="card-timeline-left">
            <span class="timeline-step-bubble final">✓</span>
          </div>
          <div class="card-timeline-content">
            <div class="timeline-card-top">
              <span class="timeline-stage-title">Publicado no Site</span>
              <span class="timeline-status-tag">{isProductionPublished ? 'No Ar' : isCatalogPublished ? 'No Ar (Catálogo)' : isReadyToPublish ? 'Pronto' : 'Pendente'}</span>
            </div>
            <div class="timeline-card-assignee">
              <Globe size={12} />
              <span>Catálogo oficial do Project Nox</span>
            </div>
          </div>
        </div>
      </div>

      <!-- ARQUIVOS E ENTREGAS REGISTRADOS DESTE CAPÍTULO -->
      <section class="overview-deliverables-panel">
        <h3 class="deliverables-panel-title">
          <FileText size={16} class="text-purple-400" />
          <span>Arquivos e Entregas deste Capítulo ({currentChapterFiles.length})</span>
        </h3>

        {#if currentChapterFiles.length > 0}
          <div class="deliverables-list-grid">
            {#each currentChapterFiles as file (file.id)}
              <div class="deliverable-file-card">
                <div class="file-icon-box">
                  <FileText size={18} class="text-purple-400" />
                </div>
                <div class="file-meta-col">
                  <span class="file-card-name" title={file.file_name}>{file.file_name}</span>
                  <div class="file-card-tags">
                    <span class="stage-tag">{file.stage?.name || file.stage_slug || 'Arquivo'}</span>
                    <span class="version-tag">v{file.version}</span>
                    <span class="size-tag">{formatBytes(file.byte_size)}</span>
                    {#if file.is_stale}
                      <span class="stale-badge" title={file.stale_reason || 'Arquivo desatualizado por retrabalho a montante'}>
                        Desatualizado
                      </span>
                    {/if}
                  </div>
                </div>
                <a
                  href="/api/scan/production/files/{file.id}?download=1"
                  download={file.file_name}
                  class="btn-file-download"
                  title="Baixar arquivo"
                >
                  <Download size={14} />
                  <span>Baixar</span>
                </a>
              </div>
            {/each}
          </div>
        {:else}
          <div class="empty-deliverables-box">
            <Sparkles size={20} class="text-purple-400" />
            <p>Nenhum arquivo ou pacote de entrega registrado ainda neste capítulo.</p>
          </div>
        {/if}
      </section>
    </div>
  {/if}

  <!-- TAB 2: CRÉDITOS E EQUIPE (FICHA TÉCNICA EDITORIAL COMPLETA) -->
  {#if activeTab === 'team'}
    <div class="tab-pane-team">
      <div class="team-sheet-header">
        <div class="team-header-left">
          <h2 class="team-heading">Equipe do Capítulo #{chapterData.chapter_number || chapterData.number || '—'}</h2>
          <p class="team-subheading">
            Ficha técnica oficial para consulta dos créditos da scan e registro de atribuições editoriais.
          </p>
        </div>

        <button
          type="button"
          class="btn-copy-credits"
          onclick={copyCreditsToClipboard}
          title="Copiar créditos formatados para colar na página de créditos"
        >
          {#if copiedCredits}
            <Check size={14} class="text-emerald-400" />
            <span>Copiado!</span>
          {:else}
            <Copy size={14} />
            <span>Copiar Créditos em Texto</span>
          {/if}
        </button>
      </div>

      <!-- EDITORIAL TECHNICAL SHEET CARDS -->
      <div class="team-roles-grid">
        <!-- 1. RAW PROVIDER -->
        <div class="role-sheet-card" class:has-assignee={rawAssignee.isAssigned}>
          <div class="role-top-row">
            <span class="role-name-tag">RAW Provider</span>
            <span class="role-status-badge status-{rawStage?.status?.toLowerCase() || 'waiting'}">
              {getStatusLabel(rawStage?.status || 'WAITING')}
            </span>
          </div>
          <div class="role-member-row">
            <UserAvatar user={rawAssignee.avatar} size={38} />
            <div class="role-member-info">
              <strong class="member-display-name">{rawAssignee.name}</strong>
              <span class="member-role-desc">Responsável pelos arquivos brutos originais</span>
            </div>
          </div>
        </div>

        <!-- 2. TRADUÇÃO -->
        <div class="role-sheet-card" class:has-assignee={tradAssignee.isAssigned}>
          <div class="role-top-row">
            <span class="role-name-tag">Tradução</span>
            <span class="role-status-badge status-{traducaoStage?.status?.toLowerCase() || 'waiting'}">
              {getStatusLabel(traducaoStage?.status || 'WAITING')}
            </span>
          </div>
          <div class="role-member-row">
            <UserAvatar user={tradAssignee.avatar} size={38} />
            <div class="role-member-info">
              <strong class="member-display-name">{tradAssignee.name}</strong>
              <span class="member-role-desc">Tradução e adaptação textual do capítulo</span>
            </div>
          </div>
        </div>

        <!-- 3. CLEAN / REDRAW -->
        <div class="role-sheet-card" class:has-assignee={cleanAssignee.isAssigned}>
          <div class="role-top-row">
            <span class="role-name-tag">Clean / Redraw</span>
            <span class="role-status-badge status-{cleanStage?.status?.toLowerCase() || 'waiting'}">
              {getStatusLabel(cleanStage?.status || 'WAITING')}
            </span>
          </div>
          <div class="role-member-row">
            <UserAvatar user={cleanAssignee.avatar} size={38} />
            <div class="role-member-info">
              <strong class="member-display-name">{cleanAssignee.name}</strong>
              <span class="member-role-desc">Limpeza de balões e reconstrução artística</span>
            </div>
          </div>
        </div>

        <!-- 4. TYPESET -->
        <div class="role-sheet-card" class:has-assignee={typesetAssignee.isAssigned}>
          <div class="role-top-row">
            <span class="role-name-tag">Typeset</span>
            <span class="role-status-badge status-{typesetStage?.status?.toLowerCase() || 'waiting'}">
              {getStatusLabel(typesetStage?.status || 'WAITING')}
            </span>
          </div>
          <div class="role-member-row">
            <UserAvatar user={typesetAssignee.avatar} size={38} />
            <div class="role-member-info">
              <strong class="member-display-name">{typesetAssignee.name}</strong>
              <span class="member-role-desc">Diagramação, fontes e pós-produção</span>
            </div>
          </div>
        </div>

        <!-- 5. REVISOR (QC) -->
        <div class="role-sheet-card" class:has-assignee={qcAssignee.isAssigned}>
          <div class="role-top-row">
            <span class="role-name-tag">Revisor (QC)</span>
            <span class="role-status-badge status-{qcStage?.status?.toLowerCase() || 'waiting'}">
              {getStatusLabel(qcStage?.status || 'WAITING')}
            </span>
          </div>
          <div class="role-member-row">
            <UserAvatar user={qcAssignee.avatar} size={38} />
            <div class="role-member-info">
              <strong class="member-display-name">{qcAssignee.name}</strong>
              <span class="member-role-desc">Controle de qualidade e validação final</span>
            </div>
          </div>
        </div>
      </div>

      <!-- HISTÓRICO DE ATRIBUIÇÕES E EVENTOS DESTE CAPÍTULO -->
      <section class="team-history-section">
        <h3 class="team-history-title">
          <Clock size={16} class="text-purple-400" />
          <span>Histórico de Atribuições e Entregas</span>
        </h3>

        {#if currentChapterTimeline.length > 0}
          <div class="timeline-events-list">
            {#each currentChapterTimeline as ev (ev.id)}
              <div class="timeline-event-item">
                <span class="event-time" title={new Date(ev.created_at).toLocaleString('pt-BR')}>
                  {relativeTime(ev.created_at)}
                </span>
                <span class="event-type-badge" data-event-type={ev.event_type}>{formatTimelineEventLabel(ev.event_type)}</span>
                <span class="event-desc">
                  <strong>{ev.user_name || 'Membro'}</strong>: {ev.stage_slug ? `Etapa ${formatStageSlugLabel(ev.stage_slug)}` : 'Ação editorial'}
                </span>
              </div>
            {/each}
          </div>
        {:else}
          <div class="empty-history-box">
            <p>Nenhuma transferência ou evento registrado até o momento.</p>
          </div>
        {/if}
      </section>
    </div>
  {/if}

  <!-- TAB 3: COMENTÁRIOS INTERNOS (LINHA DO TEMPO PERMANENTE DO CAPÍTULO) -->
  {#if activeTab === 'comments'}
    <div class="tab-pane-comments">
      <div class="comments-section-header">
        <div>
          <h2 class="comments-heading">Comunicação Interna do Capítulo</h2>
          <p class="comments-subheading">
            Histórico permanente do capítulo. Observações deixadas aqui acompanham a produção através de todas as etapas (Tradução, Clean, Typeset e QC).
          </p>
        </div>
      </div>

      {#if noteFeedback}
        <div class="comment-alert-banner {noteFeedback.type}">
          <span>{noteFeedback.text}</span>
          <button type="button" class="btn-close-alert" onclick={() => (noteFeedback = null)}>×</button>
        </div>
      {/if}

      <!-- CHAT / NOTES THREAD TIMELINE -->
      <div class="comments-thread-container" aria-live="polite">
        {#if currentChapterNotes.length > 0}
          {#each currentChapterNotes as note (note.id)}
            {@const noteAuthorProfile =
              note.author?.privacy_show_cosmetics === false
                ? { ...note.author, avatar_frame_id: null, equipped_comment_banner_id: null, name_color: null }
                : note.author}
            {@const noteBanner = resolveEquippedCommentBannerVisual(noteAuthorProfile)}
            {@const noteAuthorColor = getNameColorInfo(noteAuthorProfile?.name_color)}
            <article
              id="chapter-note-{note.id}"
              class="comment-card kind-{note.kind.toLowerCase()}"
              class:is-pinned={note.is_pinned}
              class:has-comment-banner={!!noteBanner}
            >
              {#if noteBanner}
                <div class="note-banner-backdrop-wrap" aria-hidden="true">
                  {#if noteBanner.assetUrl}
                    <div class="note-comment-banner-bg">
                      <img
                        src={noteBanner.assetUrl}
                        alt=""
                        class="note-comment-banner-img"
                        style={getCosmeticImageStyle(noteBanner.framing, 'cover')}
                      />
                    </div>
                  {:else if noteBanner.background}
                    <div class="note-comment-banner-bg" style="background: {noteBanner.background};"></div>
                  {/if}
                  <div class="note-comment-banner-mask"></div>
                </div>
              {/if}
              <div class="comment-author-avatar">
                <UserAvatar user={noteAuthorProfile} frameId={noteAuthorProfile?.avatar_frame_id ?? null} size={36} loading="eager" />
              </div>

              <div class="comment-body-wrapper">
                <header class="comment-card-topline">
                  <div class="comment-meta-left">
                    <strong class="comment-author-name {noteAuthorColor.className}" style={noteAuthorColor.style}>
                      {note.author?.display_name || note.author?.username || 'Membro'}
                    </strong>
                    {#if note.stage?.name}
                      <span class="comment-stage-tag">{note.stage.name}</span>
                    {/if}
                    {#if note.is_pinned}
                      <span class="comment-badge-pinned">
                        <Pin size={11} />
                        Fixada
                      </span>
                    {/if}
                    {#if note.kind === 'IMPORTANT'}
                      <span class="comment-badge-important">Importante</span>
                    {:else if note.kind === 'PENDING'}
                      <span class="comment-badge-pending">Pendência</span>
                    {/if}
                  </div>

                  <time class="comment-timestamp" datetime={note.created_at} title={new Date(note.created_at).toLocaleString('pt-BR')}>
                    {relativeTime(note.created_at)}
                  </time>
                </header>

                {#if editingNoteId === note.id}
                  <!-- Inline Edit Form -->
                  <form
                    method="POST"
                    action="?/editChapterNote"
                    use:enhance={() => {
                      return async ({ result, update }) => {
                        if (result.type === 'success') cancelNoteEdit();
                        await update();
                      };
                    }}
                    class="comment-edit-form"
                  >
                    <input type="hidden" name="note_id" value={note.id} />
                    <div class="edit-form-top">
                      <select name="kind" bind:value={editingNoteKind} class="edit-kind-select" aria-label="Tipo de observação">
                        <option value="NORMAL">Normal</option>
                        <option value="IMPORTANT">Importante</option>
                        <option value="PENDING">Pendência</option>
                      </select>
                    </div>
                    <textarea
                      name="body"
                      bind:value={editingNoteBody}
                      maxlength="3000"
                      class="edit-body-textarea"
                      required
                    ></textarea>
                    <div class="edit-form-actions">
                      <button type="submit" class="btn-edit-save">Salvar</button>
                      <button type="button" class="btn-edit-cancel" onclick={cancelNoteEdit}>Cancelar</button>
                    </div>
                  </form>
                {:else}
                  <div class="comment-text-content">
                    {note.body}
                  </div>
                {/if}

                {#if note.canEdit || note.canDelete || note.canPin}
                  <div class="comment-actions-bar">
                    {#if note.canEdit}
                      <button type="button" class="btn-note-action" onclick={() => beginNoteEdit(note)}>
                        <Pencil size={12} />
                        <span>Editar</span>
                      </button>
                    {/if}

                    {#if note.canPin}
                      <form method="POST" action="?/pinChapterNote" use:enhance class="inline-action-form">
                        <input type="hidden" name="note_id" value={note.id} />
                        <input type="hidden" name="pinned" value={note.is_pinned ? 'false' : 'true'} />
                        <button type="submit" class="btn-note-action">
                          <Pin size={12} />
                          <span>{note.is_pinned ? 'Desafixar' : 'Fixar'}</span>
                        </button>
                      </form>
                    {/if}

                    {#if note.canDelete}
                      <form method="POST" action="?/deleteChapterNote" use:enhance class="inline-action-form">
                        <input type="hidden" name="note_id" value={note.id} />
                        <button type="submit" class="btn-note-action delete-action">
                          <Trash2 size={12} />
                          <span>Remover</span>
                        </button>
                      </form>
                    {/if}
                  </div>
                {/if}
              </div>
            </article>
          {/each}
        {:else}
          <div class="empty-comments-card">
            <MessageSquare size={32} class="text-purple-400" />
            <h3>Nenhuma observação interna registrada</h3>
            <p>
              Use este espaço para registrar termos específicos de tradução, balões complexos, onomatopeias ou orientações para quem assumir as próximas etapas.
            </p>
          </div>
        {/if}
      </div>

      <!-- BOTTOM COMMENT COMPOSER -->
      <div class="comment-composer-dock">
        <form
          method="POST"
          action="?/createChapterNote"
          use:enhance={() => {
            isSubmittingNote = true;
            noteFeedback = null;
            return async ({ result, update }) => {
              isSubmittingNote = false;
              if (result.type === 'failure') {
                noteFeedback = {
                  type: 'error',
                  text: String(result.data?.message || 'Não foi possível salvar a observação.')
                };
              } else {
                newNoteBody = '';
                newNoteKind = 'NORMAL';
                await update();
              }
            };
          }}
          class="chapter-note-form"
        >
          <input type="hidden" name="scan_id" value={scanId} />
          <input type="hidden" name="production_chapter_id" value={actualChapterId} />
          <input type="hidden" name="stage_id" value={traducaoStage?.stage_id || cleanStage?.stage_id || typesetStage?.stage_id || ''} />

          <div class="composer-top-controls">
            <label for="chapter-note-input" class="composer-label">
              Deixar observação para a equipe:
              <span class="composer-mention-hint">(@usuario notifica o membro por e-mail)</span>
            </label>
            <div class="composer-kind-selector">
              <select id="chapter-note-kind" name="kind" bind:value={newNoteKind} class="kind-select" aria-label="Tipo de observação">
                <option value="NORMAL">Normal</option>
                <option value="IMPORTANT">Importante</option>
                <option value="PENDING">Pendência</option>
              </select>
            </div>
          </div>

          <div class="composer-input-row">
            <textarea
              id="chapter-note-input"
              name="body"
              bind:value={newNoteBody}
              maxlength="3000"
              class="composer-textarea"
              placeholder="Ex: Na página 12 deixei uma expressão ambígua sinalizada, confiram antes de finalizar..."
              required
              rows="3"
            ></textarea>
          </div>

          <div class="composer-bottom-row">
            <span class="composer-hint">
              Visível permanentemente para todos os membros desta scan que abrirem este capítulo.
            </span>
            <button
              type="submit"
              class="btn-send-note"
              disabled={isSubmittingNote || !newNoteBody.trim()}
            >
              {#if isSubmittingNote}
                <span class="spinner-xs"></span>
                <span>Enviando...</span>
              {:else}
                <Send size={14} />
                <span>Enviar Observação</span>
              {/if}
            </button>
          </div>
        </form>
      </div>
    </div>
  {/if}

  <ClaimStageModal
    open={Boolean(claimModalStage)}
    stageId={claimModalStage?.stage?.id || ''}
    workTitle={workData.title || 'Obra'}
    chapterLabel={`Cap. #${chapterData.chapter_number || chapterData.number || '—'}`}
    stageLabel={claimModalStage?.label || 'Etapa'}
    busy={p0ModalBusy}
    errorMessage={p0ModalError}
    onCancel={() => { if (!p0ModalBusy) { claimModalStage = null; p0ModalError = null; } }}
    onConfirm={handleConfirmClaim}
  />

  <ExtendStageModal
    open={Boolean(extendModalStage)}
    stage={extendModalStage?.stage || null}
    workTitle={workData.title || 'Obra'}
    chapterLabel={`Cap. #${chapterData.chapter_number || chapterData.number || '—'}`}
    stageLabel={extendModalStage?.label || 'Etapa'}
    busy={p0ModalBusy}
    errorMessage={p0ModalError}
    onCancel={() => { if (!p0ModalBusy) { extendModalStage = null; p0ModalError = null; } }}
    onConfirm={handleConfirmExtend}
  />

  <ReleaseStageModal
    open={Boolean(releaseModalStage)}
    stageId={releaseModalStage?.stage?.id || ''}
    workTitle={workData.title || 'Obra'}
    chapterLabel={`Cap. #${chapterData.chapter_number || chapterData.number || '—'}`}
    stageLabel={releaseModalStage?.label || 'Etapa'}
    busy={p0ModalBusy}
    errorMessage={p0ModalError}
    onCancel={() => { if (!p0ModalBusy) { releaseModalStage = null; p0ModalError = null; } }}
    onConfirm={handleConfirmRelease}
  />

  <DeleteChapterModal
    open={showDeleteChapterModal}
    productionChapterId={actualChapterId}
    workTitle={workData.title || 'Obra'}
    chapterNumber={chapterData.chapter_number || chapterData.number || ''}
    chapterLabel={chapterData.chapter_label || null}
    chapterStatus={chapterData.status || null}
    busy={p0ModalBusy}
    errorMessage={p0ModalError}
    onCancel={() => { if (!p0ModalBusy) { showDeleteChapterModal = false; p0ModalError = null; } }}
    onConfirm={handleConfirmDeleteChapter}
  />
</div>

<style>
  /* --------------------------------------------------------------------------
     ROOT & BASE CONTAINER
     -------------------------------------------------------------------------- */
  .chapter-details-root {
    width: 100%;
    max-width: 100%;
    margin: 0;
    padding: 24px 32px 64px 32px;
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    gap: 20px;
    color: #f1f5f9;
  }

  /* --------------------------------------------------------------------------
     HEADER & BREADCRUMBS
     -------------------------------------------------------------------------- */
  .chapter-nav-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding-bottom: 8px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  }

  .header-left-cluster {
    display: flex;
    align-items: center;
    gap: 14px;
    min-width: 0;
  }

  .btn-back-stage {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 7px 14px;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 8px;
    color: #e2e8f0;
    font-size: 0.84rem;
    font-weight: 500;
    cursor: pointer;
    white-space: nowrap;
    flex-shrink: 0;
    transition: all 0.2s ease;
  }

  .btn-back-stage:hover {
    background: rgba(139, 92, 246, 0.15);
    border-color: rgba(139, 92, 246, 0.35);
    color: #fff;
  }

  .btn-back-text-full {
    display: inline;
  }

  .btn-back-text-short {
    display: none;
  }

  .header-breadcrumbs {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 0.85rem;
    color: #94a3b8;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .crumb-sep {
    color: var(--scan-text-muted, #94a3b8);
  }

  .crumb-scan {
    color: #a78bfa;
    font-weight: 500;
  }

  .crumb-work {
    color: #cbd5e1;
    font-weight: 500;
  }

  .crumb-current {
    color: #f8fafc;
    font-weight: 600;
  }

  .header-right-actions {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-shrink: 0;
  }

  .btn-action-preview {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 7px 13px;
    background: rgba(139, 92, 246, 0.12);
    border: 1px solid rgba(139, 92, 246, 0.25);
    border-radius: 8px;
    color: #c4b5fd;
    font-size: 0.84rem;
    font-weight: 500;
    text-decoration: none;
    white-space: nowrap;
    transition: all 0.2s ease;
  }

  .btn-action-preview:hover {
    background: rgba(139, 92, 246, 0.22);
    border-color: rgba(139, 92, 246, 0.45);
    color: #fff;
  }

  .btn-preview-text-full {
    display: inline;
  }

  .btn-preview-text-short {
    display: none;
  }

  .publish-form-inline {
    margin: 0;
  }

  .btn-action-publish {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 8px 14px;
    background: #10b981;
    border: 1px solid #059669;
    border-radius: 8px;
    color: #fff;
    font-size: 0.85rem;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .btn-action-publish:disabled {
    opacity: 0.45;
    cursor: not-allowed;
    background: rgba(255, 255, 255, 0.05);
    border-color: rgba(255, 255, 255, 0.1);
    color: var(--scan-text-muted, #94a3b8);
  }

  .btn-action-publish.is-published {
    background: rgba(16, 185, 129, 0.15);
    border-color: rgba(16, 185, 129, 0.3);
    color: #34d399;
  }

  /* --------------------------------------------------------------------------
     HERO CARD (COVER & TITLE CLUSTER)
     -------------------------------------------------------------------------- */
  .chapter-hero-card {
    display: flex;
    align-items: center;
    gap: 18px;
    padding: 16px 20px;
    background: linear-gradient(135deg, rgba(26, 20, 48, 0.7) 0%, rgba(15, 15, 22, 0.9) 100%);
    border: 1px solid rgba(139, 92, 246, 0.2);
    border-radius: 12px;
    box-shadow: 0 4px 18px rgba(0, 0, 0, 0.3);
  }

  .hero-cover-wrap {
    width: 62px;
    height: 88px;
    border-radius: 8px;
    overflow: hidden;
    flex-shrink: 0;
    background: #1e1b2e;
    border: 1px solid rgba(255, 255, 255, 0.1);
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.4);
  }

  .hero-cover-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .hero-cover-fallback {
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .hero-info-stack {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
    flex: 1;
  }

  .hero-title-group {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .hero-series-title {
    font-size: 0.82rem;
    font-weight: 500;
    color: #a78bfa;
    letter-spacing: 0.02em;
    text-transform: uppercase;
  }

  .hero-chapter-title {
    margin: 0;
    font-size: 1.35rem;
    font-weight: 700;
    color: #fff;
    line-height: 1.25;
    display: flex;
    align-items: baseline;
    gap: 8px;
    flex-wrap: wrap;
  }

  .hero-title-separator {
    color: var(--scan-text-muted, #94a3b8);
    font-weight: 400;
  }

  .hero-chapter-sub {
    font-size: 1.1rem;
    font-weight: 500;
    color: #cbd5e1;
  }

  .hero-badges-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .badge-item {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 9px;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 6px;
    font-size: 0.76rem;
    color: #94a3b8;
  }

  .badge-item strong {
    color: #f1f5f9;
    font-weight: 600;
  }

  .catalog-status-badge {
    background: rgba(255, 255, 255, 0.03);
  }

  .catalog-status-badge.is-published {
    background: rgba(16, 185, 129, 0.12);
    border-color: rgba(16, 185, 129, 0.28);
    color: #a7f3d0;
  }

  .dot-green {
    background: #10b981;
    box-shadow: 0 0 6px rgba(16, 185, 129, 0.6);
  }

  .dot-amber {
    background: #f59e0b;
    box-shadow: 0 0 6px rgba(245, 158, 11, 0.5);
  }

  .badge-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
  }

  .pulse-purple {
    background: #8b5cf6;
    box-shadow: 0 0 8px #8b5cf6;
  }

  .current-stage-badge {
    background: rgba(139, 92, 246, 0.12);
    border-color: rgba(139, 92, 246, 0.28);
    color: #c4b5fd;
  }

  .current-stage-badge strong {
    color: #fff;
  }

  .qc-alert-badge {
    background: rgba(245, 158, 11, 0.12);
    border-color: rgba(245, 158, 11, 0.3);
    color: #fbbf24;
  }

  .btn-badge-publish {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 10px;
    background: #10b981;
    border: 1px solid #059669;
    border-radius: 6px;
    color: #fff;
    font-size: 0.75rem;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .btn-badge-publish:hover {
    background: #059669;
  }

  /* --------------------------------------------------------------------------
     SEGMENTED TABS
     -------------------------------------------------------------------------- */
  .chapter-details-tabs {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 4px;
    background: rgba(15, 15, 24, 0.8);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 10px;
    width: fit-content;
  }

  .details-tab-btn {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 8px 16px;
    border-radius: 7px;
    background: transparent;
    border: 1px solid transparent;
    color: #94a3b8;
    font-size: 0.86rem;
    font-weight: 500;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .details-tab-btn:hover {
    color: #f1f5f9;
    background: rgba(255, 255, 255, 0.03);
  }

  .details-tab-btn.is-active {
    background: rgba(147, 51, 234, 0.18);
    border-color: rgba(168, 85, 247, 0.4);
    color: #f3e8ff;
    font-weight: 600;
    box-shadow: none;
  }

  .tab-label-full {
    display: inline;
  }

  .tab-label-short {
    display: none;
  }

  .tab-count-pill {
    padding: 1px 7px;
    background: rgba(255, 255, 255, 0.18);
    border-radius: 10px;
    font-size: 0.72rem;
    font-weight: 700;
    color: #fff;
  }

  /* --------------------------------------------------------------------------
     TAB 1: VISÃO GERAL (DESKTOP PIPELINE FLOW)
     -------------------------------------------------------------------------- */
  .tab-pane-overview {
    display: flex;
    flex-direction: column;
    gap: 24px;
  }

  .overview-section-header {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .btn-header-delete-pipeline {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 7px 11px;
    border-radius: 8px;
    background: rgba(239, 68, 68, 0.14);
    border: 1px solid rgba(239, 68, 68, 0.38);
    color: #fca5a5;
    font-size: 0.78rem;
    font-weight: 700;
    cursor: pointer;
    white-space: nowrap;
  }

  .btn-header-delete-pipeline:hover {
    background: rgba(239, 68, 68, 0.24);
    color: #ffffff;
  }

  .btn-delete-text-short {
    display: none;
  }

  @media (max-width: 640px) {
    .btn-delete-text-full {
      display: none;
    }
    .btn-delete-text-short {
      display: inline;
    }
  }

  .node-assignee-link {
    color: #c4b5fd;
    text-decoration: none;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }

  .node-assignee-link:hover {
    color: #ffffff;
    text-decoration: underline;
  }

  .node-due-meta {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 0.69rem;
    font-weight: 600;
    color: #cbd5e1;
  }

  .node-due-meta.is-overdue {
    color: #fca5a5;
  }

  .node-actions-row {
    display: flex;
    align-items: center;
    gap: 5px;
    flex-wrap: wrap;
    margin-top: 4px;
  }

  .btn-flow-stage {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 4px 8px;
    border-radius: 6px;
    font-size: 0.69rem;
    font-weight: 700;
    cursor: pointer;
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: rgba(255, 255, 255, 0.06);
    color: #f8fafc;
    white-space: nowrap;
  }

  .btn-flow-stage.is-claim {
    border-color: rgba(139, 92, 246, 0.45);
    background: rgba(139, 92, 246, 0.18);
    color: #ddd6fe;
  }

  .btn-flow-stage.is-extend {
    border-color: rgba(245, 158, 11, 0.35);
    background: rgba(245, 158, 11, 0.12);
    color: #fde68a;
  }

  .btn-flow-stage.is-release {
    border-color: rgba(148, 163, 184, 0.3);
    background: rgba(148, 163, 184, 0.1);
    color: #e2e8f0;
  }

  .btn-flow-stage:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  .overview-head-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }

  .overview-progress-pill {
    font-size: 0.72rem;
    font-weight: 700;
    color: #c4b5fd;
    background: rgba(139, 92, 246, 0.14);
    border: 1px solid rgba(139, 92, 246, 0.32);
    padding: 3px 10px;
    border-radius: 999px;
    white-space: nowrap;
  }

  .overview-heading {
    margin: 0;
    font-size: 1.15rem;
    font-weight: 600;
    color: #f8fafc;
  }

  .overview-subtitle {
    margin: 0;
    font-size: 0.85rem;
    color: #94a3b8;
  }

  .desktop-pipeline-flow-scroll {
    width: 100%;
    max-width: 100%;
    overflow-x: auto;
    border-radius: 12px;
    background: #10121b;
    border: 1px solid rgba(255, 255, 255, 0.08);
    scrollbar-width: thin;
    scrollbar-color: rgba(139, 92, 246, 0.45) rgba(255, 255, 255, 0.03);
  }

  .desktop-pipeline-flow {
    display: flex;
    flex-wrap: nowrap;
    align-items: center;
    justify-content: space-between;
    width: 100%;
    min-width: 960px;
    box-sizing: border-box;
    gap: 0;
    padding: 14px 12px;
  }

  .flow-stage-node {
    min-width: 0;
    flex: 1 1 0;
    box-sizing: border-box;
    padding: 10px 10px;
    background: #151825;
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 10px;
    display: flex;
    flex-direction: column;
    gap: 5px;
    transition: all 0.2s ease;
  }

  .flow-parallel-column {
    min-width: 0;
    flex: 1.24 1 0;
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px 8px 8px;
    border-radius: 12px;
    border: 1px dashed rgba(139, 92, 246, 0.38);
    background: rgba(139, 92, 246, 0.04);
    position: relative;
  }

  .flow-stage-node.parallel-node {
    width: 100%;
    min-width: 0;
    flex: 0 0 auto;
  }

  .flow-stage-node.status-done {
    border-color: rgba(16, 185, 129, 0.48);
    background: rgba(16, 185, 129, 0.08);
  }

  .flow-stage-node.status-catalog_done,
  .mobile-timeline-card.status-catalog_done {
    border-color: rgba(6, 182, 212, 0.4);
    background: rgba(6, 182, 212, 0.08);
  }

  .status-catalog_done .node-status-pill,
  .status-catalog_done .timeline-status-tag {
    background: rgba(6, 182, 212, 0.2);
    color: #67e8f9;
  }

  .flow-stage-node.status-in_progress {
    border-color: rgba(139, 92, 246, 0.55);
    background: rgba(139, 92, 246, 0.12);
    box-shadow: 0 0 14px rgba(139, 92, 246, 0.2);
  }

  .flow-stage-node.status-available {
    border-color: rgba(59, 130, 246, 0.4);
    background: rgba(59, 130, 246, 0.07);
  }

  .flow-stage-node.status-rework,
  .flow-stage-node.status-blocked,
  .mobile-timeline-card.status-blocked {
    border-color: rgba(245, 158, 11, 0.42);
    background: rgba(245, 158, 11, 0.08);
  }

  .flow-stage-node.status-overdue,
  .mobile-timeline-card.status-overdue {
    border-color: rgba(239, 68, 68, 0.52);
    background: rgba(239, 68, 68, 0.1);
  }

  .flow-stage-node.status-waiting {
    opacity: 0.68;
    background: rgba(255, 255, 255, 0.015);
  }

  .node-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 4px;
  }

  .node-step-tag {
    font-size: 0.64rem;
    font-weight: 700;
    color: #a78bfa;
    text-transform: uppercase;
    white-space: nowrap;
    flex-shrink: 0;
  }

  .node-status-pill {
    font-size: 0.63rem;
    font-weight: 600;
    padding: 1px 5px;
    border-radius: 4px;
    background: rgba(255, 255, 255, 0.08);
    color: #e2e8f0;
    white-space: nowrap;
    flex-shrink: 0;
  }

  .status-done .node-status-pill {
    background: rgba(16, 185, 129, 0.2);
    color: #34d399;
  }

  .status-in_progress .node-status-pill {
    background: rgba(139, 92, 246, 0.25);
    color: #c4b5fd;
  }

  .status-rework .node-status-pill {
    background: rgba(245, 158, 11, 0.2);
    color: #fcd34d;
  }

  .status-available .node-status-pill {
    background: rgba(59, 130, 246, 0.2);
    color: #93c5fd;
  }

  .node-title {
    font-size: 0.84rem;
    font-weight: 600;
    line-height: 1.2;
    color: #fff;
  }

  .node-assignee {
    display: flex;
    align-items: center;
    gap: 4px;
    font-size: 0.72rem;
    color: var(--scan-text-muted, #94a3b8);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
  }

  .node-assignee span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }

  .flow-connector {
    width: 24px;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }

  .flow-connector.split-fork,
  .flow-connector.join-fork {
    width: 26px;
  }

  .flow-connector.straight-arrow {
    width: 20px;
  }

  .fork-svg {
    width: 100%;
    height: 100px;
  }

  .straight-arrow {
    position: relative;
    height: 2px;
  }

  .arrow-line {
    width: 100%;
    height: 2px;
    background: rgba(139, 92, 246, 0.4);
    position: relative;
  }

  .arrow-line::after {
    content: '';
    position: absolute;
    right: 0;
    top: -3px;
    width: 0;
    height: 0;
    border-top: 4px solid transparent;
    border-bottom: 4px solid transparent;
    border-left: 6px solid rgba(139, 92, 246, 0.7);
  }

  .parallel-block-label {
    font-size: 0.64rem;
    font-weight: 700;
    color: #c4b5fd;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    align-self: center;
    white-space: nowrap;
  }

  /* --------------------------------------------------------------------------
     MOBILE VERTICAL TIMELINE
     -------------------------------------------------------------------------- */
  .mobile-vertical-timeline {
    display: none;
    flex-direction: column;
    gap: 8px;
  }

  .mobile-timeline-card {
    display: flex;
    align-items: stretch;
    gap: 12px;
    padding: 12px 14px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 10px;
    transition: all 0.2s ease;
  }

  .mobile-timeline-card.status-done {
    border-color: rgba(16, 185, 129, 0.35);
    background: rgba(16, 185, 129, 0.06);
  }

  .mobile-timeline-card.status-in_progress {
    border-color: rgba(139, 92, 246, 0.45);
    background: rgba(139, 92, 246, 0.1);
  }

  .mobile-timeline-card.status-rework {
    border-color: rgba(245, 158, 11, 0.4);
    background: rgba(245, 158, 11, 0.08);
  }

  .mobile-timeline-card.status-available {
    border-color: rgba(59, 130, 246, 0.35);
    background: rgba(59, 130, 246, 0.06);
  }

  .card-timeline-left {
    display: flex;
    flex-direction: column;
    align-items: center;
    width: 24px;
    flex-shrink: 0;
  }

  .timeline-step-bubble {
    width: 22px;
    height: 22px;
    border-radius: 50%;
    background: rgba(139, 92, 246, 0.2);
    border: 1px solid rgba(139, 92, 246, 0.4);
    color: #c4b5fd;
    font-size: 0.72rem;
    font-weight: 700;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .timeline-step-bubble.final {
    background: rgba(16, 185, 129, 0.2);
    border-color: rgba(16, 185, 129, 0.4);
    color: #34d399;
  }

  .timeline-vertical-spine {
    width: 2px;
    flex: 1;
    background: rgba(255, 255, 255, 0.08);
    margin-top: 4px;
  }

  .card-timeline-content {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .timeline-card-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .timeline-stage-title {
    font-size: 0.9rem;
    font-weight: 600;
    color: #fff;
  }

  .timeline-status-tag {
    font-size: 0.7rem;
    font-weight: 600;
    padding: 2px 7px;
    border-radius: 4px;
    background: rgba(255, 255, 255, 0.08);
    color: #cbd5e1;
  }

  .status-done .timeline-status-tag {
    background: rgba(16, 185, 129, 0.2);
    color: #34d399;
  }

  .status-in_progress .timeline-status-tag {
    background: rgba(139, 92, 246, 0.25);
    color: #c4b5fd;
  }

  .status-rework .timeline-status-tag {
    background: rgba(245, 158, 11, 0.2);
    color: #fcd34d;
  }

  .status-available .timeline-status-tag {
    background: rgba(59, 130, 246, 0.2);
    color: #93c5fd;
  }

  .timeline-card-assignee {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 0.78rem;
    color: #94a3b8;
  }

  .mobile-parallel-container {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 8px;
    background: rgba(139, 92, 246, 0.04);
    border: 1px dashed rgba(139, 92, 246, 0.25);
    border-radius: 10px;
  }

  .parallel-spine-indicator {
    padding-left: 6px;
  }

  .parallel-spine-tag {
    font-size: 0.68rem;
    font-weight: 700;
    color: #a78bfa;
    text-transform: uppercase;
    letter-spacing: 0.03em;
  }

  .mobile-parallel-subcards {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .mobile-timeline-card.sub-parallel {
    background: rgba(255, 255, 255, 0.02);
  }

  /* --------------------------------------------------------------------------
     DELIVERABLES PANEL
     -------------------------------------------------------------------------- */
  .overview-deliverables-panel {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 18px 20px;
    background: rgba(18, 18, 28, 0.75);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 12px;
  }

  .deliverables-panel-title {
    margin: 0;
    font-size: 0.98rem;
    font-weight: 600;
    color: #f1f5f9;
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .deliverables-list-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 260px), 1fr));
    gap: 12px;
  }

  .stale-badge {
    display: inline-flex;
    align-items: center;
    padding: 1px 6px;
    border-radius: 4px;
    font-size: 0.68rem;
    font-weight: 700;
    background: rgba(251, 191, 36, 0.16);
    border: 1px solid rgba(251, 191, 36, 0.4);
    color: #fde68a;
  }

  .composer-mention-hint {
    font-size: 0.74rem;
    font-weight: 400;
    color: var(--scan-text-muted, #94a3b8);
    margin-left: 6px;
  }

  .deliverable-file-card {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 10px 14px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 8px;
  }

  .file-icon-box {
    width: 34px;
    height: 34px;
    border-radius: 7px;
    background: rgba(139, 92, 246, 0.12);
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }

  .file-meta-col {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    flex: 1;
  }

  .file-card-name {
    font-size: 0.82rem;
    font-weight: 500;
    color: #fff;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .file-card-tags {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 0.72rem;
    color: #94a3b8;
  }

  .stage-tag {
    color: #a78bfa;
    font-weight: 500;
  }

  .btn-file-download {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 6px 10px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 6px;
    color: #e2e8f0;
    font-size: 0.78rem;
    font-weight: 500;
    text-decoration: none;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .btn-file-download:hover {
    background: rgba(139, 92, 246, 0.2);
    border-color: rgba(139, 92, 246, 0.4);
    color: #fff;
  }

  .empty-deliverables-box {
    padding: 24px;
    text-align: center;
    color: #94a3b8;
    font-size: 0.85rem;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
  }

  /* --------------------------------------------------------------------------
     TAB 2: CRÉDITOS E EQUIPE (EDITORIAL TECHNICAL SHEET)
     -------------------------------------------------------------------------- */
  .tab-pane-team {
    display: flex;
    flex-direction: column;
    gap: 24px;
  }

  .team-sheet-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
  }

  .team-heading {
    margin: 0;
    font-size: 1.15rem;
    font-weight: 600;
    color: #fff;
  }

  .team-subheading {
    margin: 0;
    font-size: 0.85rem;
    color: #94a3b8;
  }

  .btn-copy-credits {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 8px 16px;
    background: rgba(139, 92, 246, 0.15);
    border: 1px solid rgba(139, 92, 246, 0.35);
    border-radius: 8px;
    color: #c4b5fd;
    font-size: 0.85rem;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .btn-copy-credits:hover {
    background: rgba(139, 92, 246, 0.25);
    border-color: rgba(139, 92, 246, 0.5);
    color: #fff;
  }

  .team-roles-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 260px), 1fr));
    gap: 14px;
  }

  .role-sheet-card {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 16px;
    background: rgba(18, 18, 28, 0.75);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 12px;
    transition: all 0.2s ease;
  }

  .role-sheet-card.has-assignee {
    border-color: rgba(139, 92, 246, 0.25);
  }

  .role-top-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .role-name-tag {
    font-size: 0.85rem;
    font-weight: 700;
    color: #a78bfa;
    text-transform: uppercase;
    letter-spacing: 0.02em;
  }

  .role-status-badge {
    font-size: 0.72rem;
    font-weight: 600;
    padding: 2px 8px;
    border-radius: 4px;
    background: rgba(255, 255, 255, 0.06);
    color: #cbd5e1;
  }

  .role-status-badge.status-done {
    background: rgba(16, 185, 129, 0.18);
    color: #34d399;
  }

  .role-status-badge.status-in_progress {
    background: rgba(139, 92, 246, 0.22);
    color: #c4b5fd;
  }

  .role-member-row {
    display: flex;
    align-items: center;
    gap: 12px;
  }

  .role-member-info {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  .member-display-name {
    font-size: 0.95rem;
    font-weight: 600;
    color: #fff;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .member-role-desc {
    font-size: 0.75rem;
    color: #94a3b8;
  }

  .team-history-section {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 18px 20px;
    background: rgba(18, 18, 28, 0.75);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 12px;
  }

  .team-history-title {
    margin: 0;
    font-size: 0.95rem;
    font-weight: 600;
    color: #f1f5f9;
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .timeline-events-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .timeline-event-item {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 0.8rem;
    padding: 6px 10px;
    background: rgba(255, 255, 255, 0.02);
    border-radius: 6px;
    color: #cbd5e1;
  }

  .event-time {
    color: var(--scan-text-muted, #94a3b8);
    font-size: 0.75rem;
    min-width: 90px;
  }

  .event-type-badge {
    font-size: 0.68rem;
    font-weight: 700;
    padding: 1px 6px;
    border-radius: 4px;
    background: rgba(139, 92, 246, 0.15);
    color: #c4b5fd;
  }

  .event-desc strong {
    color: #fff;
  }

  .empty-history-box {
    padding: 16px;
    text-align: center;
    font-size: 0.85rem;
    color: var(--scan-text-muted, #94a3b8);
  }

  /* --------------------------------------------------------------------------
     TAB 3: COMENTÁRIOS INTERNOS
     -------------------------------------------------------------------------- */
  .tab-pane-comments {
    max-width: 860px;
    margin: 0 auto;
    width: 100%;
    display: flex;
    flex-direction: column;
    gap: 16px;
    padding-bottom: 24px;
  }

  .comments-section-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }

  .comments-heading {
    margin: 0;
    font-size: 1.15rem;
    font-weight: 600;
    color: #fff;
  }

  .comments-subheading {
    margin: 0;
    font-size: 0.85rem;
    color: #94a3b8;
  }

  .comment-alert-banner {
    padding: 10px 14px;
    border-radius: 8px;
    font-size: 0.85rem;
    display: flex;
    align-items: center;
    justify-content: space-between;
  }

  .comment-alert-banner.error {
    background: rgba(239, 68, 68, 0.15);
    border: 1px solid rgba(239, 68, 68, 0.3);
    color: #fca5a5;
  }

  .btn-close-alert {
    background: transparent;
    border: none;
    color: inherit;
    font-size: 1.1rem;
    cursor: pointer;
  }

  .comments-thread-container {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .comment-card {
    position: relative;
    display: flex;
    align-items: flex-start;
    gap: 12px;
    padding: 11px 14px;
    background: rgba(18, 18, 28, 0.75);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 10px;
    transition: all 0.2s ease;
    height: auto;
    min-height: 0;
    box-sizing: border-box;
  }

  .comment-card.has-comment-banner {
    border-color: rgba(139, 92, 246, 0.28);
  }

  .note-banner-backdrop-wrap {
    position: absolute;
    inset: 0;
    border-radius: 10px;
    overflow: hidden;
    pointer-events: none;
    z-index: 0;
  }

  .note-comment-banner-bg {
    position: absolute;
    inset: 0;
    background-size: cover;
    background-position: center;
    opacity: 0.2;
    overflow: hidden;
    pointer-events: none;
  }

  .note-comment-banner-img {
    width: 100%;
    height: 100%;
    display: block;
    pointer-events: none;
  }

  .note-comment-banner-mask {
    position: absolute;
    inset: 0;
    background: linear-gradient(180deg, rgba(12, 14, 24, 0.36) 0%, rgba(12, 14, 24, 0.92) 100%);
    pointer-events: none;
  }

  .comment-author-avatar,
  .comment-body-wrapper {
    position: relative;
    z-index: 1;
  }

  .comment-card.is-pinned {
    border-color: rgba(139, 92, 246, 0.4);
    background: rgba(139, 92, 246, 0.08);
  }

  .comment-card.kind-important {
    border-left: 3px solid #f59e0b;
  }

  .comment-card.kind-pending {
    border-left: 3px solid #ef4444;
  }

  .comment-author-avatar {
    flex-shrink: 0;
    padding-top: 1px;
  }

  .comment-body-wrapper {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
    height: auto;
    min-height: 0;
  }

  .comment-card-topline {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    flex-wrap: wrap;
  }

  .comment-meta-left {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  .comment-author-name {
    font-size: 0.88rem;
    font-weight: 600;
    color: #fff;
    line-height: 1.2;
  }

  .comment-stage-tag {
    font-size: 0.68rem;
    font-weight: 500;
    padding: 1px 5px;
    border-radius: 4px;
    background: rgba(139, 92, 246, 0.18);
    color: #c4b5fd;
  }

  .comment-badge-pinned {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    font-size: 0.66rem;
    font-weight: 700;
    padding: 1px 5px;
    border-radius: 4px;
    background: rgba(139, 92, 246, 0.25);
    color: #e9d5ff;
  }

  .comment-badge-important {
    font-size: 0.66rem;
    font-weight: 700;
    padding: 1px 5px;
    border-radius: 4px;
    background: rgba(245, 158, 11, 0.2);
    color: #fcd34d;
  }

  .comment-badge-pending {
    font-size: 0.66rem;
    font-weight: 700;
    padding: 1px 5px;
    border-radius: 4px;
    background: rgba(239, 68, 68, 0.2);
    color: #fca5a5;
  }

  .comment-timestamp {
    font-size: 0.72rem;
    color: var(--scan-text-muted, #94a3b8);
  }

  .comment-text-content {
    font-size: 0.86rem;
    color: #e2e8f0;
    line-height: 1.42;
    white-space: pre-wrap;
    word-break: break-word;
    margin: 2px 0 0 0;
    padding: 0;
  }

  .comment-actions-bar {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 0 !important;
    margin: 4px 0 0 0;
    background: transparent !important;
    border: none !important;
    min-height: 0 !important;
  }

  .inline-action-form {
    margin: 0;
    padding: 0;
    display: inline-flex;
  }

  .btn-note-action {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 3px 5px;
    margin: -2px -3px;
    background: transparent;
    border: none;
    color: #94a3b8;
    font-size: 0.74rem;
    font-weight: 500;
    cursor: pointer;
    border-radius: 4px;
    transition: color 0.15s ease, background 0.15s ease;
  }

  .btn-note-action:hover {
    color: #fff;
    background: rgba(255, 255, 255, 0.06);
  }

  .btn-note-action.delete-action:hover {
    color: #f87171;
    background: rgba(248, 113, 113, 0.1);
  }

  .comment-edit-form {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 8px 0;
  }

  .edit-kind-select {
    padding: 4px 8px;
    background: #1e1e2d;
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 6px;
    color: #fff;
    font-size: 0.78rem;
  }

  .edit-body-textarea {
    width: 100%;
    min-height: 80px;
    padding: 8px 12px;
    background: #14141e;
    border: 1px solid rgba(139, 92, 246, 0.3);
    border-radius: 8px;
    color: #fff;
    font-size: 0.85rem;
    font-family: inherit;
    resize: vertical;
    box-sizing: border-box;
  }

  .edit-form-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .btn-edit-save {
    padding: 5px 12px;
    background: #8b5cf6;
    border: 1px solid #7c3aed;
    border-radius: 6px;
    color: #fff;
    font-size: 0.78rem;
    font-weight: 600;
    cursor: pointer;
  }

  .btn-edit-cancel {
    padding: 5px 12px;
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 6px;
    color: #cbd5e1;
    font-size: 0.78rem;
    cursor: pointer;
  }

  .empty-comments-card {
    padding: 36px 20px;
    text-align: center;
    background: rgba(18, 18, 28, 0.5);
    border: 1px dashed rgba(255, 255, 255, 0.1);
    border-radius: 12px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
  }

  .empty-comments-card h3 {
    margin: 0;
    font-size: 1rem;
    color: #f1f5f9;
  }

  .empty-comments-card p {
    margin: 0;
    font-size: 0.85rem;
    color: #94a3b8;
    max-width: 480px;
  }

  /* --------------------------------------------------------------------------
     BOTTOM COMPOSER DOCK
     -------------------------------------------------------------------------- */
  .comment-composer-dock {
    margin-top: 10px;
    padding: 16px 20px;
    background: #14141e;
    border: 1px solid rgba(139, 92, 246, 0.25);
    border-radius: 12px;
    box-shadow: 0 4px 20px rgba(0, 0, 0, 0.35);
  }

  .chapter-note-form {
    display: flex;
    flex-direction: column;
    gap: 10px;
    margin: 0;
  }

  .composer-top-controls {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }

  .composer-label {
    font-size: 0.85rem;
    font-weight: 600;
    color: #f1f5f9;
  }

  .kind-select {
    padding: 4px 10px;
    background: #1f1f2e;
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 6px;
    color: #e2e8f0;
    font-size: 0.78rem;
    cursor: pointer;
  }

  .composer-input-row {
    width: 100%;
  }

  .composer-textarea {
    width: 100%;
    min-height: 80px;
    padding: 10px 14px;
    background: #0d0d14;
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 8px;
    color: #fff;
    font-size: 0.88rem;
    font-family: inherit;
    line-height: 1.45;
    box-sizing: border-box;
    resize: vertical;
    transition: border-color 0.2s ease;
  }

  .composer-textarea:focus {
    outline: none;
    border-color: #8b5cf6;
    box-shadow: 0 0 0 2px rgba(139, 92, 246, 0.25);
  }

  .composer-bottom-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }

  .composer-hint {
    font-size: 0.75rem;
    color: var(--scan-text-muted, #94a3b8);
  }

  .btn-send-note {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 8px 18px;
    background: #8b5cf6;
    border: 1px solid #7c3aed;
    border-radius: 8px;
    color: #fff;
    font-size: 0.85rem;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .btn-send-note:hover:not(:disabled) {
    background: #7c3aed;
    box-shadow: 0 2px 10px rgba(139, 92, 246, 0.4);
  }

  .btn-send-note:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  .spinner-xs {
    width: 12px;
    height: 12px;
    border: 2px solid rgba(255, 255, 255, 0.3);
    border-top-color: #fff;
    border-radius: 50%;
    animation: spin 0.7s linear infinite;
  }

  @keyframes spin {
    to { transform: rotate(360deg); }
  }

  /* --------------------------------------------------------------------------
     RESPONSIVE BREAKPOINTS (ANDROID & MOBILE VIEWPORTS)
     -------------------------------------------------------------------------- */
  @media (max-width: 1024px) {
    .chapter-details-root {
      padding: 10px 12px calc(110px + env(safe-area-inset-bottom, 24px)) 12px;
      gap: 10px;
    }

    .desktop-pipeline-flow-scroll,
    .desktop-pipeline-flow {
      display: none;
    }

    .mobile-vertical-timeline {
      display: flex;
    }

    .hero-series-title {
      font-size: 0.72rem;
      margin-bottom: 1px;
    }

    .hero-chapter-title {
      font-size: 1.05rem;
      line-height: 1.25;
    }

    .chapter-hero-card {
      padding: 10px 12px;
      gap: 10px;
      border-radius: 10px;
    }

    .hero-cover-wrap {
      width: 44px;
      height: 62px;
      border-radius: 6px;
    }

    .hero-badges-row {
      gap: 4px;
      margin-top: 4px;
    }

    .badge-item {
      font-size: 0.7rem;
      padding: 2px 6px;
      border-radius: 4px;
    }

    .chapter-details-tabs {
      width: 100%;
      justify-content: space-between;
      padding: 3px;
      gap: 4px;
      border-radius: 8px;
      margin-top: 2px;
    }

    .details-tab-btn {
      flex: 1;
      justify-content: center;
      padding: 7px 6px;
      font-size: 0.78rem;
      min-height: 38px;
      white-space: nowrap;
      min-width: 0;
    }

    @media (max-width: 380px) {
      .chapter-details-tabs {
        gap: 2px;
        padding: 2px;
        box-sizing: border-box;
      }

      .details-tab-btn {
        font-size: 0.67rem;
        padding: 6px 3px;
        gap: 3px;
      }

      .details-tab-btn :global(svg) {
        width: 12px;
        height: 12px;
        flex-shrink: 0;
      }
    }

    .tab-label-full {
      display: none;
    }

    .tab-label-short {
      display: inline;
    }

    .tab-pane-comments {
      padding-bottom: calc(110px + env(safe-area-inset-bottom, 24px)); /* Virtual keyboard clearance & safe area */
    }

    .comment-composer-dock {
      /* Android keyboard safety clearance */
      padding-bottom: calc(16px + env(safe-area-inset-bottom, 0px));
    }
  }

  @media (max-width: 640px) {
    .header-breadcrumbs {
      display: none;
    }

    .btn-back-text-full {
      display: none;
    }

    .btn-back-text-short {
      display: inline;
    }

    .btn-preview-text-full {
      display: none;
    }

    .btn-preview-text-short {
      display: inline;
    }

    .icon-preview-external {
      display: none;
    }

    .btn-back-stage,
    .btn-action-preview {
      min-height: 38px;
      padding: 6px 12px;
      font-size: 0.82rem;
    }

    .hero-badges-row {
      gap: 4px;
    }

    .badge-item {
      font-size: 0.7rem;
      padding: 2px 6px;
    }

    .deliverables-list-grid {
      grid-template-columns: 1fr;
    }

    .team-roles-grid {
      grid-template-columns: 1fr;
    }
  }
</style>
