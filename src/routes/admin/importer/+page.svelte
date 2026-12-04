<script lang="ts">
  import { coverFallback } from '$lib/cover-fallback';
  /* eslint-disable */
  import { onMount } from 'svelte';
  import { page } from '$app/state';
  import { pushState } from '$app/navigation';
  import { enhance } from '$app/forms';
  import {
    Activity,
    Clock,
    CheckCircle2,
    AlertTriangle,
    Shield,
    RotateCw,
    X,
    Flame,
    Zap,
    Cpu,
    Link2,
    Search,
    ExternalLink,
    RefreshCw,
    GitCompare,
    Layers,
    FileText,
    Check,
    HelpCircle,
    AlertOctagon,
    MoreVertical,
    Pause,
    Play,
    Ban,
    Snowflake,
    Info,
    Gauge,
    Radio,
    Compass,
    ListOrdered
  } from '@lucide/svelte';
  import { relativeTime } from '$lib/types';
  import ImporterSourcesPanel from '$lib/components/admin/ImporterSourcesPanel.svelte';
  import ImporterActivityPanel from '$lib/components/admin/ImporterActivityPanel.svelte';
  import ImporterErrorsPanel from '$lib/components/admin/ImporterErrorsPanel.svelte';

  let { data, form } = $props();

  const importerTabs = new Set([
    'resumo',
    'fontes',
    'atividade',
    'erros',
    'cap-min',
    'prioridades',
    'proximas-obras',
    'proximos-capitulos',
    'capitulos-faltando'
  ]);
  const normalizeTab = (tab: string | null) => importerTabs.has(tab || '') ? tab! : 'resumo';
  let currentTab = $state(normalizeTab(page.url.searchParams.get('tab')));
  let snapshotRefreshing = $state(false);
  // Real gaps come from Importer V3 lite tasks; loaded only when the tab is opened (heavy query).
  let liteGaps = $state<any>(null);
  let liteGapsError = $state('');
  let liteGapsLoading = $state(false);
  async function loadLiteGaps() {
    liteGapsLoading = true;
    liteGapsError = '';
    try {
      const res = await fetch('/api/internal/importer/gaps');
      const body = await res.json().catch(() => ({}));
      if (!res.ok) liteGapsError = body.error || `Falha ao calcular lacunas (HTTP ${res.status}).`;
      else liteGaps = body;
    } catch {
      liteGapsError = 'Sem conexão com o servidor. Tente novamente.';
    } finally {
      liteGapsLoading = false;
    }
  }
  $effect(() => {
    // B-088: the summary shows the same gap totals as the gaps tab (same endpoint, cached 5 min on the server)
    if ((currentTab === 'capitulos-faltando' || currentTab === 'resumo') && !liteGaps && !liteGapsLoading && !liteGapsError) loadLiteGaps();
  });
  // M11: period filter — one window drives the series and the numbers beside it
  let periodo = $state<'1h' | '24h' | '7d'>('24h');
  let periodData = $state<any>(null);
  let periodError = $state('');
  let periodLoading = $state(false);
  async function loadPeriod(janela: '1h' | '24h' | '7d') {
    periodLoading = true;
    periodError = '';
    try {
      const res = await fetch(`/api/internal/importer/periodo?janela=${janela}`);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) periodError = body.error || `Falha ao carregar o período (HTTP ${res.status}).`;
      else if (janela === periodo) periodData = body;
    } catch {
      periodError = 'Sem conexão com o servidor. Tente novamente.';
    } finally {
      periodLoading = false;
    }
  }
  $effect(() => {
    if (currentTab === 'resumo') loadPeriod(periodo);
  });
  const periodMax = $derived(Math.max(1, ...((periodData?.series ?? []) as any[]).map((b) => b.n)));
  let snapshotUpdatedAt = $state(Date.now());
  let snapshotError = $state('');
  // B-087: throughput bands come from the snapshot (heartbeat or the Importer's code defaults), not from literals here
  const bands = $derived({
    floor: data.adaptiveCapacity?.targetFloor ?? 5,
    low: data.adaptiveCapacity?.optimalLow ?? 7,
    high: data.adaptiveCapacity?.optimalHigh ?? 9,
    preferred: data.adaptiveCapacity?.preferredHigh ?? 10,
    ceiling: data.adaptiveCapacity?.ceiling ?? 12,
    source: data.adaptiveCapacity?.thresholdsReported ? 'informadas pelo heartbeat' : 'padrão do Importer (heartbeat não informa a configuração em uso)'
  });
  // B-043: these job controls write to importer_queue/importer_work_health, tables of the retired engine that the
  // Importer V3 (importer_lite_tasks) never reads, so they could only fail. Hidden until V3 controls exist.
  const LEGACY_QUEUE_CONTROLS = false;
  const UNAVAILABLE_PART_LABELS: Record<string, string> = {
    cap_min: 'Cap/min (telemetria de publicação)',
    heartbeat: 'heartbeat do worker',
    staff_aux: 'pedidos da Staff e saúde das obras',
    ysql_sources: 'fontes',
    running_tasks: 'jobs em execução',
    retry_tasks: 'jobs em retry',
    ready_tasks: 'fila de prontos',
    blocked_tasks: 'jobs bloqueados',
    catalog_works: 'catálogo de obras',
    job_works: 'obras dos jobs',
    reltuples_estimates: 'estimativas de tamanho',
  };

  /**
   * A tab is presentation state over one secured snapshot. Shallow history keeps
   * deep links/back-forward working without rerunning the page server load.
   */
  function revealActiveTab() {
    requestAnimationFrame(() =>
      document.querySelector('.importer-tab-link.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }),
    );
  }

  function selectTab(tab: string) {
    const nextTab = normalizeTab(tab);
    if (nextTab === currentTab) return;
    currentTab = nextTab;
    const url = new URL(window.location.href);
    if (nextTab === 'resumo') url.searchParams.delete('tab');
    else url.searchParams.set('tab', nextTab);
    pushState(`${url.pathname}${url.search}`, page.state);
    window.dispatchEvent(new CustomEvent('nox:importer-tab', { detail: nextTab }));
    revealActiveTab();
  }

  async function refreshSnapshot(force = false) {
    if (snapshotRefreshing) return;
    snapshotRefreshing = true;
    try {
      const endpoint = force
        ? '/api/internal/importer/snapshot?refresh=1'
        : '/api/internal/importer/snapshot';
      const res = await fetch(endpoint);
      const body = res.ok ? await res.json().catch(() => null) : null;
      if (body?.success && body.data) {
        data = body.data;
        snapshotUpdatedAt = Date.now();
        snapshotError = '';
      } else snapshotError = `Falha ao atualizar (HTTP ${res.status}); exibindo dados de ${new Date(snapshotUpdatedAt).toLocaleTimeString('pt-BR')}.`;
    } catch (error) {
      console.warn('Não foi possível atualizar o painel do Importer', error);
      snapshotError = `Sem conexão; exibindo dados de ${new Date(snapshotUpdatedAt).toLocaleTimeString('pt-BR')}.`;
    } finally {
      snapshotRefreshing = false;
    }
  }

  // Chart computation for Cap/min view
  const chartBuckets = $derived.by(() => {
    const bucketsMap = new Map<string, { visible: number; completed: number }>();
    for (const b of (data.rateBuckets || [])) {
      if (b.bucket_minute) {
        const minKey = new Date(b.bucket_minute).toISOString().slice(0, 16);
        bucketsMap.set(minKey, {
          // Cap/min is canonical visibility, not fresh-only releases nor
          // pipeline completion. The latter remains a diagnostic overlay.
          visible: Number(b.visible_published || 0),
          completed: Number(b.completed_jobs || 0)
        });
      }
    }

    const result = [];
    const now = Date.now();
    for (let i = 59; i >= 0; i--) {
      const t = new Date(now - i * 60 * 1000);
      const key = t.toISOString().slice(0, 16);
      const timeLabel = t.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
      const val = bucketsMap.get(key) || { visible: 0, completed: 0 };
      result.push({
        time: timeLabel,
        visible: val.visible,
        completed: val.completed
      });
    }
    // Keep the displayed peak truthful: a floor of 1 is only for bar scaling,
    // never for the telemetry value shown to operators.
    const maxVal = Math.max(0, ...result.map((r) => Math.max(r.visible, r.completed)));
    const scaleMax = Math.max(1, maxVal);
    const totalVisible60m = result.reduce((acc, r) => acc + r.visible, 0);
    const totalCompleted60m = result.reduce((acc, r) => acc + r.completed, 0);
    return { buckets: result, maxVal, scaleMax, totalVisible60m, totalCompleted60m };
  });

  function formatPublishedAt(value: string | null | undefined): string {
    if (!value) return 'nenhuma na janela';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return 'indisponível';
    return date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  // Catalog Health & Manifest state
  let healthSearchQuery = $state('');
  let healthFilter = $state<'ALL' | 'INCOMPLETE' | 'HEALTHY' | 'RECONCILING' | 'UNRESOLVED'>('ALL');
  let showManifestModal = $state(false);
  let selectedManifestWork = $state<any>(null);
  let manifestLoading = $state(false);
  let manifestChapters = $state<any[]>([]);
  let reconcilingWorkId = $state<string | null>(null);

  async function openManifestModal(workHealthItem: any) {
    selectedManifestWork = workHealthItem;
    showManifestModal = true;
    manifestLoading = true;
    try {
      const res = await fetch(`/api/internal/importer/manifest?workId=${workHealthItem.work_id}`);
      if (res.ok) {
        const json = await res.json();
        manifestChapters = json.chapters || [];
      } else {
        manifestChapters = (data.chapterManifest || []).filter((m: any) => m.work_id === workHealthItem.work_id);
      }
    } catch {
      manifestChapters = (data.chapterManifest || []).filter((m: any) => m.work_id === workHealthItem.work_id);
    } finally {
      manifestLoading = false;
    }
  }

  const filteredWorkHealth = $derived(
    (data.workHealth || []).filter((item: any) => {
      const matchesSearch =
        !healthSearchQuery.trim() ||
        (item.work?.title || '').toLowerCase().includes(healthSearchQuery.toLowerCase()) ||
        (item.work?.slug || '').toLowerCase().includes(healthSearchQuery.toLowerCase());

      if (!matchesSearch) return false;

      if (healthFilter === 'HEALTHY') return item.health_status === 'HEALTHY';
      if (healthFilter === 'INCOMPLETE') return item.health_status === 'INCOMPLETE' || item.missing_start || (item.gaps && item.gaps.length > 0);
      if (healthFilter === 'RECONCILING') return item.health_status === 'RECONCILING';
      if (healthFilter === 'UNRESOLVED') return Array.isArray(item.unresolved_gaps) && item.unresolved_gaps.length > 0;

      return true;
    })
  );

  let showAllHealthRows = $state(false);
  const visibleWorkHealth = $derived(
    showAllHealthRows
      ? filteredWorkHealth
      : filteredWorkHealth.slice(0, currentTab === 'capitulos-faltando' ? 20 : 8)
  );

  let showPrioritizeModal = $state(false);
  let selectedWorkId = $state('');
  let reasonText = $state('');
  let showConflictModal = $state(false);
  let showCancelConfirmModal = $state(false);
  let submitting = $state(false);

  // Search & Candidate state
  let searchQuery = $state('');
  let candidateResults = $state<any[]>([]);
  let searchLoading = $state(false);
  let searchDone = $state(false);
  let searchError = $state('');
  let searchAbort: AbortController | null = null;
  let isUrlQuery = $state(false);
  let detectedProvider = $state<string | null>(null);
  let searchDebounceTimeout: any = null;

  function detectProvider(val: string): string | null {
    const lower = val.toLowerCase();
    if (lower.includes('nexus')) return 'nexus';
    if (lower.includes('mangaflix')) return 'mangaflix';
    if (lower.includes('manhastro')) return 'manhastro';
    if (lower.includes('mangotoons')) return 'mangotoons';
    return null;
  }

  function handleSearchInput(e: Event) {
    const val = (e.target as HTMLInputElement).value;
    searchQuery = val;
    clearTimeout(searchDebounceTimeout);
    detectedProvider = detectProvider(val);
    isUrlQuery = val.trim().startsWith('http') || val.includes('.com') || val.includes('.org');

    searchAbort?.abort();
    searchError = '';
    if (val.trim().length < 2) {
      candidateResults = [];
      searchLoading = false;
      searchDone = false;
      return;
    }

    searchLoading = true;
    searchDebounceTimeout = setTimeout(async () => {
      try {
        const controller = new AbortController();
        searchAbort = controller;
        const res = await fetch(`/api/internal/importer/search-candidates?q=${encodeURIComponent(val.trim())}`, {
          signal: controller.signal,
        });
        if (res.ok) {
          const json = await res.json();
          candidateResults = json.candidates || [];
          isUrlQuery = Boolean(json.isUrl);
        } else {
          candidateResults = [];
          searchError =
            res.status === 403
              ? 'Seu cargo não tem permissão para priorizar obras no Importer.'
              : `Falha na busca (HTTP ${res.status}). Tente novamente.`;
        }
      } catch (err: any) {
        // A newer keystroke aborted this request; its own fetch owns the state now.
        if (err?.name === 'AbortError') return;
        candidateResults = [];
        searchError = 'Sem conexão com o servidor. Tente novamente.';
      }
      searchLoading = false;
      searchDone = true;
    }, isUrlQuery ? 100 : 300);
  }

  function clearSearch() {
    searchQuery = '';
    candidateResults = [];
    searchLoading = false;
    searchDone = false;
    isUrlQuery = false;
    detectedProvider = null;
  }

  $effect(() => {
    if (form?.conflict) {
      showConflictModal = true;
    }
  });

  // UX State: Importing Now, Retries & Forensics
  let selectedJobForDetails = $state<any | null>(null);
  let activeMenuJobId = $state<string | null>(null);
  let retryFilterGroup = $state<{ source: string; pattern: string; label: string } | null>(null);

  function toggleMenu(jobId: string, event: MouseEvent) {
    event.stopPropagation();
    activeMenuJobId = activeMenuJobId === jobId ? null : jobId;
  }

  function formatAttempts(attempts: number | null | undefined): string {
    const count = attempts || 0;
    return `${count} ${count === 1 ? 'tentativa total' : 'tentativas totais'}`;
  }

  function formatCountdown(nextRunAt: string | null | undefined): string {
    if (!nextRunAt) return 'em breve';
    const diffMs = new Date(nextRunAt).getTime() - Date.now();
    if (diffMs <= 0) return 'agora';
    const mins = Math.ceil(diffMs / 60000);
    if (mins < 1) return 'em instantes';
    if (mins === 1) return 'em 1 min';
    if (mins < 60) return `em ${mins} min`;
    const hours = Math.floor(mins / 60);
    return `em ${hours}h ${mins % 60}m`;
  }

  function summarizeError(raw: string | null | undefined): string {
    if (!raw) return 'Falha transitória na operação';
    const clean = raw.replace(/<[^>]*>?/gm, '').replace(/\s+/g, ' ').trim();

    if (clean.includes('Cloudflare') || clean.includes('403') || clean.includes('cf-chl')) {
      return 'Cloudflare 403 (Proteção ativa)';
    }
    if (clean.includes('session expired') || clean.includes('invalid credentials') || clean.includes('authentication')) {
      return 'Credenciais expiradas (Requer autenticação)';
    }
    if (clean.includes('404') || clean.includes('Not Found')) {
      const pageMatch = clean.match(/page\s*(\d+)/i) || clean.match(/página\s*(\d+)/i);
      return pageMatch ? `Página ${pageMatch[1]} indisponível (HTTP 404)` : 'Recurso ou página indisponível (HTTP 404)';
    }
    if (clean.includes('Lease expirado') || clean.includes('stalled') || clean.includes('lease_expires_at')) {
      return 'Lease expirado (recuperado automaticamente)';
    }
    if (clean.includes('ETIMEDOUT') || clean.includes('ECONNRESET') || clean.includes('timed out') || clean.includes('Timeout')) {
      return 'Timeout de conexão com o provider';
    }
    if (clean.includes('429') || clean.includes('rate limit') || clean.includes('RateLimit')) {
      return 'Rate limit atingido (Cooldown ativado)';
    }
    if (clean.includes('0 pages') || clean.includes('returned 0 pages')) {
      return 'Fonte retornou 0 páginas';
    }
    if (clean.includes('Verification failed') || clean.includes('integrity check')) {
      return 'Falha na validação de integridade';
    }
    if (clean.includes('Cancelado manualmente')) {
      return 'Cancelado manualmente via painel';
    }

    return clean.length > 85 ? clean.slice(0, 82) + '…' : clean;
  }

  interface RetryGroup {
    source: string;
    patternName: string;
    patternKey: string;
    jobsCount: number;
    affectedWorksCount: number;
    jobs: any[];
  }

  const groupedRetries = $derived.by(() => {
    const jobs = data.retryJobs || [];
    if (jobs.length === 0) return [];

    const groupsMap = new Map<string, {
      source: string;
      patternName: string;
      patternKey: string;
      works: Set<string>;
      jobs: any[];
    }>();

    for (const job of jobs) {
      const src = (job.source || 'desconhecido').toLowerCase();
      const raw = (job.last_error || '').toLowerCase();
      let patternKey = 'outros';
      let patternName = 'Falha transitória';

      if (raw.includes('403') || raw.includes('cloudflare')) {
        patternKey = '403';
        patternName = 'Cloudflare 403';
      } else if (raw.includes('404')) {
        patternKey = '404';
        patternName = 'Páginas 404';
      } else if (raw.includes('lease') || raw.includes('stalled')) {
        patternKey = 'lease';
        patternName = 'Lease expirado';
      } else if (raw.includes('timeout') || raw.includes('timed out') || raw.includes('etimedout') || raw.includes('econnreset')) {
        patternKey = 'timeout';
        patternName = 'Timeout de conexão';
      } else if (raw.includes('429') || raw.includes('rate limit')) {
        patternKey = '429';
        patternName = 'Rate limit (429)';
      } else if (raw.includes('credentials') || raw.includes('session expired') || raw.includes('authentication')) {
        patternKey = 'auth';
        patternName = 'Credenciais expiradas';
      }

      const groupKey = `${src}::${patternKey}`;
      let group = groupsMap.get(groupKey);
      if (!group) {
        group = {
          source: job.source,
          patternName,
          patternKey,
          works: new Set<string>(),
          jobs: []
        };
        groupsMap.set(groupKey, group);
      }
      group.jobs.push(job);
      const wId = (job.payload as any)?.workId;
      if (wId) group.works.add(wId);
    }

    const result: RetryGroup[] = [];
    for (const g of groupsMap.values()) {
      result.push({
        source: g.source,
        patternName: g.patternName,
        patternKey: g.patternKey,
        jobsCount: g.jobs.length,
        affectedWorksCount: g.works.size,
        jobs: g.jobs
      });
    }

    return result.sort((a, b) => b.jobsCount - a.jobsCount);
  });

  const filteredRetryJobs = $derived(
    (data.retryJobs || []).filter((job: any) => {
      if (!retryFilterGroup) return true;
      if (retryFilterGroup.source && job.source.toLowerCase() !== retryFilterGroup.source.toLowerCase()) {
        return false;
      }
      if (retryFilterGroup.pattern) {
        const err = (job.last_error || '').toLowerCase();
        if (retryFilterGroup.pattern === '403' && !err.includes('403') && !err.includes('cloudflare')) return false;
        if (retryFilterGroup.pattern === '404' && !err.includes('404')) return false;
        if (retryFilterGroup.pattern === 'lease' && !err.includes('lease') && !err.includes('stalled')) return false;
        if (retryFilterGroup.pattern === 'timeout' && !err.includes('timeout') && !err.includes('etimedout') && !err.includes('econnreset')) return false;
        if (retryFilterGroup.pattern === '429' && !err.includes('429') && !err.includes('rate limit')) return false;
        if (retryFilterGroup.pattern === 'auth' && !err.includes('credentials') && !err.includes('session') && !err.includes('authentication')) return false;
      }
      return true;
    })
  );

  let pollInterval: ReturnType<typeof setTimeout> | null = null;

  // One background refresh keeps operational data current without coupling it
  // to a tab change or issuing duplicate full-page invalidations.
  onMount(() => {
    revealActiveTab();
    const handleGlobalClick = () => {
      activeMenuJobId = null;
    };
    window.addEventListener('click', handleGlobalClick);

    let disposed = false;
    const onTabRequest = (event: Event) => {
      selectTab((event as CustomEvent<string>).detail);
    };
    const onHistoryChange = () => {
      currentTab = normalizeTab(new URL(window.location.href).searchParams.get('tab'));
    };
    const poll = async () => {
      if (disposed) return;
      if (document.visibilityState === 'visible') {
        await refreshSnapshot();
        if (!disposed) pollInterval = setTimeout(poll, 20_000);
      }
    };
    const onVisibilityChange = () => {
      if (disposed) return;
      if (document.visibilityState === 'visible') {
        if (pollInterval) clearTimeout(pollInterval);
        void refreshSnapshot();
        pollInterval = setTimeout(poll, 20_000);
      } else if (pollInterval) {
        clearTimeout(pollInterval);
        pollInterval = null;
      }
    };
    window.addEventListener('nox:importer-tab', onTabRequest);
    window.addEventListener('popstate', onHistoryChange);
    document.addEventListener('visibilitychange', onVisibilityChange);
    if (document.visibilityState === 'visible') {
      pollInterval = setTimeout(poll, 20_000);
    }

    return () => {
      window.removeEventListener('click', handleGlobalClick);
      window.removeEventListener('nox:importer-tab', onTabRequest);
      window.removeEventListener('popstate', onHistoryChange);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      disposed = true;
      if (pollInterval) clearTimeout(pollInterval);
    };
  });

  // Calculate worker health
  let isWorkerActive = $derived(() => {
    if (!data.telemetry?.created_at) return false;
    const diffMs = Date.now() - new Date(data.telemetry.created_at).getTime();
    return diffMs < 180_000; // < 3 minutes
  });
</script>

<svelte:head>
  <title>Monitor do Importer | Project Nox Admin</title>
</svelte:head>

<div class="importer-dashboard">
  {#if (data.unavailableParts?.length ?? 0) > 0}
    <p class="snapshot-partial-alert" role="alert">
      Dados parciais: não foi possível ler {data.unavailableParts.map((part: string) => UNAVAILABLE_PART_LABELS[part] ?? part).join(', ')}.
      Os números dessas áreas podem aparecer zerados ou vazios sem refletir a realidade.
    </p>
  {/if}
  <!-- Header: Live Worker Status & Action -->
  <header class="importer-header">
    <div class="header-main-info">
      <div class="header-badge-row">
        <span class="importer-tag">PROJECT NOX IMPORTER</span>
        <span class="header-sep">·</span>
        <div class="worker-status-badge" class:online={isWorkerActive()} class:offline={!isWorkerActive()}>
          <div class="status-dot" class:pulsing={isWorkerActive()}></div>
          <span>{isWorkerActive() ? 'Worker Online' : 'Worker Offline / Aguardando'}</span>
        </div>
        {#if data.telemetry?.worker_id}
          <span class="worker-id-tag">({data.telemetry.worker_id})</span>
        {/if}
      </div>

      <h1 class="importer-title">Central de Operações do Importer</h1>
      <p class="importer-subtitle">
        Monitoramento em tempo real do processamento contínuo 24/7 e gestão de prioridades da Staff.
      </p>

      <!-- Telemetry Quick Pills -->
      {#if data.telemetry}
        <div class="telemetry-pills-row">
          <div class="telemetry-pill">
            <Cpu size={12} />
            <span>RSS: <strong>{data.telemetry.rss_mb != null ? `${data.telemetry.rss_mb} MB` : 'não reportado'}</strong></span>
          </div>
          <div class="telemetry-pill">
            <Zap size={12} />
            <span>Lag: <strong>{data.telemetry.event_loop_lag_ms != null ? `${data.telemetry.event_loop_lag_ms} ms` : 'não reportado'}</strong></span>
          </div>
          <div class="telemetry-pill">
            <Activity size={12} />
            <span>Concorrência: <strong>{data.telemetry.concurrency ?? 'não reportada'}</strong></span>
          </div>
          <div class="telemetry-pill">
            <Clock size={12} />
            <span>Heartbeat: <strong>{data.telemetry.created_at ? relativeTime(data.telemetry.created_at) : 'sem horário (vida não comprovada)'}</strong></span>
          </div>
        </div>
      {/if}
    </div>

    <!-- Header Actions -->
    <div class="header-action-wrap">
      <button
        type="button"
        class="btn-refresh"
        onclick={() => refreshSnapshot(true)}
        disabled={snapshotRefreshing}
        aria-label="Atualizar dados do Importer"
        title={`Última atualização local: ${new Date(snapshotUpdatedAt).toLocaleTimeString('pt-BR')}`}
      >
        <RotateCw size={15} class={snapshotRefreshing ? 'spin' : ''} />
        <span>{snapshotRefreshing ? 'Atualizando…' : 'Atualizar'}</span>
      </button>
      <span class="snapshot-stamp" class:snapshot-error={!!snapshotError} role="status">
        {snapshotError || `Dados de ${new Date(snapshotUpdatedAt).toLocaleTimeString('pt-BR')}`}
      </span>
      <button
        type="button"
        class="btn-prioritize"
        onclick={() => (showPrioritizeModal = true)}
      >
        <Flame size={15} />
        <span>Priorizar Obra</span>
      </button>
    </div>
  </header>

  <!-- Horizontal Subtabs Navigation -->
  <nav class="importer-tabs-nav" aria-label="Abas do Importer">
    <button type="button" class="importer-tab-link" class:active={currentTab === 'resumo'} onclick={() => selectTab('resumo')}>
      <Activity size={15} />
      <span>Resumo</span>
    </button>
    <button type="button" class="importer-tab-link" class:active={currentTab === 'fontes'} onclick={() => selectTab('fontes')}>
      <Radio size={15} />
      <span>Fontes</span>
    </button>
    <button type="button" class="importer-tab-link" class:active={currentTab === 'atividade'} onclick={() => selectTab('atividade')}>
      <Compass size={15} />
      <span>Atividade</span>
    </button>
    <button type="button" class="importer-tab-link" class:active={currentTab === 'erros'} onclick={() => selectTab('erros')}>
      <AlertOctagon size={15} />
      <span>Erros</span>
      {#if (data.counts?.retry ?? 0) + (data.counts?.failed ?? 0) > 0}
        <span class="tab-badge warning">{(data.counts?.retry ?? 0) + (data.counts?.failed ?? 0)}</span>
      {/if}
    </button>
    <button type="button" class="importer-tab-link" class:active={currentTab === 'cap-min'} onclick={() => selectTab('cap-min')}>
      <Gauge size={15} />
      <span>Cap/min</span>
      <span class="tab-badge rate">{data.rateTelemetry?.rate1m ?? 0}/m</span>
    </button>
    <button type="button" class="importer-tab-link" class:active={currentTab === 'prioridades'} onclick={() => selectTab('prioridades')}>
      <Flame size={15} />
      <span>Prioridades</span>
      {#if (data.staffRequests || []).length > 0}
        <span class="tab-badge gold">{(data.staffRequests || []).length}</span>
      {/if}
    </button>
    <button type="button" class="importer-tab-link" class:active={currentTab === 'proximas-obras'} onclick={() => selectTab('proximas-obras')}>
      <Layers size={15} />
      <span>Próximas Obras</span>
    </button>
    <button type="button" class="importer-tab-link" class:active={currentTab === 'proximos-capitulos'} onclick={() => selectTab('proximos-capitulos')}>
      <ListOrdered size={15} />
      <span>Próximos Capítulos</span>
      {#if (data.counts?.queued ?? 0) > 0}
        <span class="tab-badge neutral">{(data.counts?.queued ?? 0).toLocaleString('pt-BR')}</span>
      {/if}
    </button>
    <button type="button" class="importer-tab-link" class:active={currentTab === 'capitulos-faltando'} onclick={() => selectTab('capitulos-faltando')}>
      <AlertTriangle size={15} />
      <span>Capítulos Faltando</span>
      {#if (data.healthMetrics?.incompleteCount ?? 0) > 0}
        <span class="tab-badge alert">{data.healthMetrics?.incompleteCount}</span>
      {/if}
    </button>
  </nav>

  <!-- Notification Banner -->
  {#if form?.error}
    <div class="alert-banner error">
      <AlertTriangle size={16} />
      <span>{form.error}</span>
    </div>
  {:else if form?.message}
    <div class="alert-banner success">
      <CheckCircle2 size={16} />
      <span>{form.message}</span>
    </div>
  {/if}

  <!-- Manual Stop Banner (Distinct from automated operations) -->
  {#if data.adaptiveCapacity?.manualStopActive || data.telemetry?.protective_stop}
    <div class="alert-banner warning manual-stop-banner" role="alert">
      <AlertOctagon size={20} class="manual-stop-icon" />
      <div class="manual-stop-info">
        <div class="manual-stop-title">PAUSA MANUAL DA STAFF ATIVA</div>
        <p class="manual-stop-desc">
          O processamento automático do Importer está pausado por comando direto da Staff. Na arquitetura Always-On, paradas automáticas foram eliminadas (pressão de sistema apenas downscala capacidade até 1 permit sem interromper).
        </p>
        {#if data.telemetry?.protective_stop_reason}
          <div class="manual-stop-meta">
            <strong>Motivo registrado:</strong> {data.telemetry.protective_stop_reason}
          </div>
        {/if}
      </div>
    </div>
  {/if}

  <!-- DEDICATED CAP/MIN VIEW -->
  {#if currentTab === 'cap-min'}
    <div class="cap-min-view">
      <!-- Catastrophic Auto-Emergency Pause Banner (if active) -->
      {#if data.adaptiveCapacity?.autoEmergencyPause?.active}
        <div class="emergency-pause-alert">
          <AlertOctagon size={20} class="text-rose-400" />
          <div class="emergency-pause-content">
            <span class="emergency-pause-title">🚨 AUTO-EMERGENCY PAUSE ATIVO (GATE DE NOVOS CAPÍTULOS)</span>
            <p class="emergency-pause-desc">
              {data.adaptiveCapacity.autoEmergencyPause.reason || 'Latência severa do site detectada. Claims de novos capítulos pausadas sem derrubar processo. Retomada automática garantida quando latência retornar a níveis saudáveis (< 1500ms por 2 minutos).'}
            </p>
          </div>
        </div>
      {/if}

      <!-- 4 Primary KPI Cards -->
      <div class="cap-kpis-grid">
        <div class="cap-kpi-card highlight-rate">
          <div class="cap-kpi-header">
            <span class="cap-kpi-label">CAP/MIN CANÔNICO — AGORA (1 MIN)</span>
            <span class="pulse-indicator" class:unavailable={data.rateTelemetry?.source !== 'YSQL_CANONICAL'}>
              <span class="pulse-dot" class:green={data.rateTelemetry?.source === 'YSQL_CANONICAL'}></span>
              {data.rateTelemetry?.source === 'YSQL_CANONICAL' ? 'LIVE' : 'YSQL indisponível'}
            </span>
          </div>
          <div class="cap-kpi-val-row">
            <span class="cap-kpi-number">{data.rateTelemetry?.rate1m ?? 0}</span>
            <span class="cap-kpi-unit">cap/min</span>
            {#if (data.rateTelemetry?.rate1m ?? 0) >= bands.ceiling}
              <span class="status-pill status-ceiling">TETO {bands.ceiling}</span>
            {:else if (data.rateTelemetry?.rate1m ?? 0) >= bands.preferred}
              <span class="status-pill status-preferred">PREFERIDO {bands.preferred}</span>
            {:else if (data.rateTelemetry?.rate1m ?? 0) >= bands.low}
              <span class="status-pill status-optimal">IDEAL {bands.low}–{bands.high}</span>
            {:else if (data.rateTelemetry?.rate1m ?? 0) >= bands.floor}
              <span class="status-pill status-floor">PISO {bands.floor}</span>
            {:else}
              <span class="status-pill status-subfloor">SUB-PISO &lt;{bands.floor}</span>
            {/if}
          </div>
          <div class="cap-kpi-details">
            <span class="detail-fresh"><strong>{data.rateTelemetry?.fresh1m ?? 0}</strong> inéditos visíveis</span>
            <span class="detail-sep">·</span>
            <span class="detail-pipeline">5m: {data.rateTelemetry?.rate5m ?? 0}/min</span>
            <span class="detail-sep">·</span>
            <span class="detail-published">Última publicação: {formatPublishedAt(data.rateTelemetry?.latestPublishedAt)}</span>
          </div>
          <div class="cap-kpi-targets">
            <span class="target-tick">Piso: {bands.floor}</span>
            <span class="target-tick">Ideal: {bands.low}-{bands.high}</span>
            <span class="target-tick">Preferido: {bands.preferred}</span>
            <span class="target-tick">Teto: {bands.ceiling}</span>
            <span class="target-tick" title="Origem das faixas">Faixas: {bands.source}</span>
          </div>
        </div>

        <div class="cap-kpi-card">
          <div class="cap-kpi-header">
            <span class="cap-kpi-label">TENDÊNCIA CANÔNICA</span>
            <Clock size={15} class="text-zinc-400" />
          </div>
          <div class="cap-kpi-val-row">
            <span class="cap-kpi-number">{data.rateTelemetry?.rate5m ?? 0}</span>
            <span class="cap-kpi-unit">cap/min</span>
          </div>
          <div class="cap-kpi-details">
            <span class="detail-fresh">10m: <strong>{data.rateTelemetry?.rate10m ?? 0}</strong>/min</span>
            <span class="detail-sep">·</span>
            <span class="detail-pipeline">30m: {data.rateTelemetry?.rate30m ?? 0}/min</span>
          </div>
          {#if data.adaptiveCapacity?.limitingFactor && (data.rateTelemetry?.rate5m ?? 0) < 5}
            <div class="limiting-factor-row" title={data.adaptiveCapacity.limitingFactor}>
              <AlertTriangle size={12} class="text-amber-400 shrink-0" />
              <span class="limiting-factor-text">Gargalo: {data.adaptiveCapacity.limitingFactor}</span>
            </div>
          {/if}
        </div>

        <div class="cap-kpi-card">
          <div class="cap-kpi-header">
            <span class="cap-kpi-label">CAPACIDADE ADAPTATIVA</span>
            <Zap size={15} class="text-amber-400" />
          </div>
          <div class="cap-kpi-val-row">
            <span class="cap-kpi-number">{data.adaptiveCapacity?.concurrency ?? data.telemetry?.concurrency ?? "—"}</span>
            <span class="cap-kpi-unit">/ {data.adaptiveCapacity?.maxConcurrency ?? "—"} permits</span>
          </div>
          <div class="cap-kpi-details">
            <span class="capacity-status-pill status-{(data.adaptiveCapacity?.state || 'unknown').toLowerCase()}">
              {data.adaptiveCapacity?.state ?? 'estado não reportado'}
            </span>
            {#if data.pipelineCapacity?.slots}
              <span class="detail-sep">·</span>
              <span class="detail-pipeline">Úteis: {data.pipelineCapacity.slots.productiveSlots}/{data.pipelineCapacity.slots.effectiveSlots ?? data.pipelineCapacity.slots.configuredSlots} efetivos</span>
            {/if}
            {#if data.eligibleBacklog > 0}
              <span class="detail-sep">·</span>
              <span class="detail-pipeline">Elegíveis: {data.eligibleBacklog.toLocaleString('pt-BR')}</span>
            {/if}
          </div>
        </div>

        <div class="cap-kpi-card">
          <div class="cap-kpi-header">
            <span class="cap-kpi-label">SAÚDE & PRESSÃO</span>
            <Shield size={15} class="text-green" />
          </div>
          <div class="cap-kpi-val-row">
            <span class="cap-kpi-number text-site-health health-{(data.adaptiveCapacity?.siteHealth || 'unknown').toLowerCase()}">
              Site {data.adaptiveCapacity?.siteHealth ?? 'não reportado'}
            </span>
          </div>
          <div class="cap-kpi-details">
            <span class="detail-reason" title={data.adaptiveCapacity?.reason || 'Operação contínua Always-On'}>
              {data.adaptiveCapacity?.reason || 'Operação contínua Always-On'}
            </span>
          </div>
        </div>
      </div>

      <!-- 60-Minute Throughput Histogram Chart -->
      <section class="chart-section-card">
        <div class="chart-header">
          <div>
            <h3 class="chart-title">Vazão Minuto a Minuto (Últimos 60 Minutos)</h3>
            <p class="chart-sub">Publicações canônicas visíveis no site vs execuções do pipeline</p>
          </div>
          <div class="chart-legend">
            <div class="legend-item">
              <span class="legend-color-box color-fresh"></span>
              <span>Canônico visível (Site)</span>
            </div>
            <div class="legend-item">
              <span class="legend-color-box color-completed"></span>
              <span>Pipeline Concluído</span>
            </div>
          </div>
        </div>

        <div class="chart-bars-wrap">
          <div class="chart-bars-container">
            {#each chartBuckets.buckets as b}
              {@const visiblePct = Math.min(100, Math.round((b.visible / chartBuckets.scaleMax) * 100))}
              {@const compPct = Math.min(100, Math.round((b.completed / chartBuckets.scaleMax) * 100))}
              <div class="bar-col" title="{b.time} — Canônico: {b.visible} cap | Pipeline: {b.completed} jobs">
                <div class="bar-track">
                  {#if b.completed > 0}
                    <div class="bar-fill comp-fill" style="height: {compPct}%;"></div>
                  {/if}
                  {#if b.visible > 0}
                    <div class="bar-fill fresh-fill" style="height: {visiblePct}%;"></div>
                  {/if}
                </div>
                <span class="bar-time-tick">{b.time.slice(3)}</span>
              </div>
            {/each}
          </div>
        </div>

        <div class="chart-footer-metrics">
          <div class="footer-metric">
            <span class="f-label">Acumulado 60m (canônico):</span>
            <span class="f-val text-gold">{chartBuckets.totalVisible60m} capítulos</span>
          </div>
          <div class="footer-metric">
            <span class="f-label">Acumulado 60m (Pipeline):</span>
            <span class="f-val text-purple">{chartBuckets.totalCompleted60m} jobs</span>
          </div>
          <div class="footer-metric">
            <span class="f-label">Pico de Vazão:</span>
            <span class="f-val font-mono">{chartBuckets.maxVal} cap/min</span>
          </div>
          <div class="footer-metric">
            <span class="f-label">Intervalo de Atualização:</span>
            <span class="f-val">20s (Always-On SWR)</span>
          </div>
        </div>
      </section>

      <!-- Architecture Governance Summary -->
      <section class="governance-card">
        <div class="gov-icon-box">
          <Info size={22} class="text-gold" />
        </div>
        <div class="gov-text">
          <h4 class="gov-title">Princípios da Arquitetura Always-On</h4>
          <div class="gov-bullets">
            <div class="gov-bullet">
              <strong>Faixas Operacionais de Vazão:</strong> Piso operacional de <strong>{bands.floor} cap/min</strong>, faixa de cruzeiro ideal entre <strong>{bands.low}–{bands.high} cap/min</strong>, throughput preferido de <strong>{bands.preferred} cap/min</strong> e teto máximo de segurança de <strong>{bands.ceiling} cap/min</strong> (proteção do Yugabyte e site) — {bands.source}.
            </div>
            <div class="gov-bullet">
              <strong>Throughput Governor (AIMD):</strong> A concorrência escala se a vazão estiver abaixo do piso e a infraestrutura estiver verde. Se houver gargalo de memória, lag ou fila, o status expõe <code>THROUGHPUT_CONSTRAINED</code> com o fator limitante.
            </div>
            <div class="gov-bullet">
              <strong>Auto-Emergency Pause & Auto-Resume:</strong> Sob latência catastrófica sustentada do site (P95 &ge; 10s por &ge;3 ciclos), novos claims são pausados sem derrubar o processo. A retomada ocorre automaticamente quando o site estabilizar (&lt;1500ms por 2 min).
            </div>
          </div>
        </div>
      </section>
    </div>
  {/if}

  <!-- Always-On Adaptive Capacity & Rate Telemetry Overview -->
  {#if currentTab === 'resumo' || currentTab === ''}
  <section class="adaptive-capacity-section" aria-label="Capacidade Adaptativa e Vazão">
    <div class="adaptive-cards-grid">
      <!-- Card 1: Throughput / Rate Telemetry -->
      <div class="adaptive-card rate-card">
        <div class="card-header">
          <div class="card-title-group">
            <Activity size={17} class="text-blue" />
            <span class="card-title">CAPÍTULOS / MIN (VAZÃO)</span>
          </div>
          <span class="rate-badge">Real-Time Telemetry</span>
        </div>
        <div class="card-body">
          <div class="rate-metrics-row">
            <div class="metric-block">
              <span class="metric-label">Agora (1 min)</span>
              <div class="metric-value-row">
                <span class="metric-value">{data.rateTelemetry?.rate1m ?? 0}</span>
                <span class="metric-unit">cap/min</span>
              </div>
              <span class="metric-sub">5m: {data.rateTelemetry?.rate5m ?? 0}/min</span>
            </div>

            <div class="metric-block">
              <span class="metric-label">Tendência canônica</span>
              <div class="metric-value-row">
                <span class="metric-value">{data.rateTelemetry?.rate10m ?? 0}</span>
                <span class="metric-unit">cap/min</span>
              </div>
              <span class="metric-sub">30m: {data.rateTelemetry?.rate30m ?? 0}/min</span>
            </div>

            <div class="metric-block">
              <span class="metric-label">Processados</span>
              <div class="metric-value-row">
                <span class="metric-value">{data.rateTelemetry?.completedRate5m ?? 0}</span>
                <span class="metric-unit">jobs/min</span>
              </div>
              <span class="metric-sub">{data.rateTelemetry?.completed5m ?? 0} jobs em 5m</span>
            </div>
          </div>
          <p class="rate-footnote">
            <Info size={13} />
            Throughput é resultado da capacidade disponível; sem metas artificiais (prioridade é site estável).
          </p>
        </div>
      </div>

      <!-- Card 2: Adaptive Capacity Controller -->
      <div class="adaptive-card capacity-card">
        <div class="card-header">
          <div class="card-title-group">
            <Cpu size={17} class="text-purple" />
            <span class="card-title">CAPACIDADE ADAPTATIVA</span>
          </div>
          <div class="state-badge-wrap">
            <span class="state-badge state-{(data.adaptiveCapacity?.state || 'unknown').toLowerCase()}">
              {data.adaptiveCapacity?.state || 'estado não reportado'}
            </span>
          </div>
        </div>
        <div class="card-body">
          <div class="capacity-metrics-row">
            <div class="capacity-block">
              <span class="metric-label">Concorrência Global</span>
              <div class="metric-value-row">
                <span class="metric-value">{data.adaptiveCapacity?.concurrency ?? '—'}</span>
                <span class="metric-unit">/ {data.adaptiveCapacity?.maxConcurrency ?? data.telemetry?.concurrency ?? '—'} permits</span>
              </div>
              <span class="metric-sub">Piso mínimo = 1 (nunca 0 automático)</span>
            </div>

            <div class="capacity-block">
              <span class="metric-label">Pressão do Sistema</span>
              <div class="metric-value-row">
                <span class="metric-value">{data.adaptiveCapacity?.pressureScore ?? '—'}</span>
                <span class="metric-unit">/ 100</span>
              </div>
              <span class="metric-sub">Saúde: <strong class="health-pill health-{(data.adaptiveCapacity?.siteHealth || 'unknown').toLowerCase()}">{data.adaptiveCapacity?.siteHealth || 'não reportada'}</strong></span>
            </div>
          </div>

          <div class="capacity-reason-row">
            <span class="reason-label">Decisão do Autotuner:</span>
            <span class="reason-text">{data.adaptiveCapacity?.reason || 'Nenhuma decisão reportada pelo heartbeat.'}</span>
          </div>

          {#if data.pipelineCapacity}
            <div class="capacity-reason-row">
              <span class="reason-label">Pipeline:</span>
              <span class="reason-text">
                Slots úteis {data.pipelineCapacity.slots?.productiveSlots ?? 0}/{data.pipelineCapacity.slots?.effectiveSlots ?? data.pipelineCapacity.slots?.configuredSlots ?? 0} efetivos
                · mídia {data.pipelineCapacity.media?.active ?? 0}/{data.pipelineCapacity.media?.configuredCapacity ?? 0}
                · download {data.pipelineCapacity.downloads?.active ?? 0}/{data.pipelineCapacity.downloads?.configuredCapacity ?? 0}
                · backlog elegível {data.eligibleBacklog.toLocaleString('pt-BR')}
              </span>
            </div>
          {/if}

          {#if data.adaptiveCapacity?.noProgressReason}
            <div class="progress-diagnostic-row">
              <span class="diag-label">Diagnóstico de Avanço:</span>
              <span class="diag-text">{data.adaptiveCapacity.noProgressReason}</span>
            </div>
          {/if}
        </div>
      </div>
    </div>
  </section>
  {/if}

  {#if currentTab === 'resumo' || currentTab === '' || currentTab === 'prioridades'}
  <!-- Hero: Prioridade Absoluta Ativa (Modo Foco) -->
  {#if data.activeFocus}
    <section class="priority-hero-card" aria-label="Prioridade Absoluta Ativa">
      <div class="hero-left-accent"></div>
      <div class="hero-content">
        <div class="hero-work-row">
          <div class="hero-cover-wrap">
            {#if data.activeFocus.works?.cover_id}
              <img onerror={coverFallback} src="/media/{data.activeFocus.works.cover_id}?size=thumb&v=3" alt="" loading="lazy" decoding="async" class="hero-cover-img" />
            {:else}
              <div class="hero-cover-placeholder">NOX</div>
            {/if}
            <div class="hero-flame-badge" title="Foco Total">
              <Flame size={14} />
            </div>
          </div>

          <div class="hero-meta">
            <div class="hero-badge-line">
              {#if data.activeFocus.status === 'RETRYING'}
                <span class="focus-pill retrying">
                  <RotateCw size={13} class="spin-icon" />
                  PRIORIDADE ABSOLUTA (RETRYING)
                </span>
                <span class="focus-pause-badge retry-badge">
                  Aguardando retry técnico · P0 e fila regular seguem com orçamento seguro
                </span>
              {:else if data.activeFocus.status === 'BLOCKED'}
                <span class="focus-pill blocked">
                  <AlertTriangle size={13} />
                  PRIORIDADE BLOQUEADA
                </span>
                <span class="focus-pause-badge error-badge">
                  Falha persistente na ingestão
                </span>
              {:else}
                <span class="focus-pill">
                  <span class="focus-pulse-dot"></span>
                  PRIORIDADE ABSOLUTA ATIVA
                </span>
                <span class="focus-pause-badge">
                  Recebe prioridade de seleção · P0 mantém oportunidade limitada
                </span>
              {/if}
            </div>

            <h2 class="hero-work-title">
              {#if data.activeFocus.works?.slug}
                <a href="/obra/{data.activeFocus.works.slug}" class="hero-work-link">
                  {data.activeFocus.works?.title || 'Obra Priorizada'}
                </a>
              {:else}
                {data.activeFocus.works?.title || 'Obra Priorizada'}
              {/if}
            </h2>

            {#if data.activeFocus.reason}
              <p class="hero-reason">
                <strong>Motivo:</strong> {data.activeFocus.reason}
              </p>
            {/if}

            <div class="hero-requester">
              Solicitado por @{data.activeFocus.requester?.username || 'staff'} · {relativeTime(data.activeFocus.created_at)}
            </div>
          </div>

          <!-- Hero Action -->
          <div class="hero-actions">
            {#if data.activeFocus.status === 'BLOCKED'}
              <form method="POST" action="?/retryBlocked" use:enhance={() => {
                submitting = true;
                return async ({ update }) => {
                  submitting = false;
                  await update();
                };
              }}>
                <input type="hidden" name="request_id" value={data.activeFocus.id} />
                <input type="hidden" name="work_id" value={data.activeFocus.work_id} />
                <button type="submit" class="btn-retry-priority" disabled={submitting}>
                  <RotateCw size={14} />
                  <span>Tentar Novamente</span>
                </button>
              </form>
            {/if}
            <button
              type="button"
              class="btn-cancel-priority"
              onclick={() => (showCancelConfirmModal = true)}
            >
              <X size={14} />
              <span>Cancelar prioridade</span>
            </button>
          </div>
        </div>

        {#if data.activeFocus.status === 'RETRYING' || data.activeFocus.last_error}
          <div class="hero-retry-info-card">
            <div class="retry-header">
              <AlertTriangle size={15} class="retry-icon" />
              <span class="retry-label">Status da Prioridade:</span>
              <strong class="status-badge-val {data.activeFocus.status.toLowerCase()}">{data.activeFocus.status}</strong>
            </div>
            <div class="retry-details-grid">
              <div class="retry-detail-item wide">
                <span class="detail-label">Motivo do Erro:</span>
                <span class="detail-value error-text">{data.activeFocus.last_error || 'Aguardando recuperação técnica'}</span>
              </div>
              <div class="retry-detail-item">
                <span class="detail-label">Tentativas:</span>
                <span class="detail-value">{data.activeFocus.attempt_count || 1}</span>
              </div>
              <div class="retry-detail-item">
                <span class="detail-label">Última tentativa:</span>
                <span class="detail-value">{relativeTime(data.activeFocus.last_attempt_at || data.activeFocus.updated_at)}</span>
              </div>
              <div class="retry-detail-item">
                <span class="detail-label">Próxima tentativa:</span>
                <span class="detail-value highlight">{data.activeFocus.next_attempt_at ? relativeTime(data.activeFocus.next_attempt_at) : 'Em instantes'}</span>
              </div>
            </div>
          </div>
        {/if}

        {#if data.activeFocus.status === 'BLOCKED' && data.activeFocus.failure}
          <div class="hero-blocker-alert">
            <div class="blocker-alert-header">
              <AlertTriangle size={15} class="blocker-icon" />
              <strong>Motivo do Bloqueio:</strong>
              <span class="blocker-error-msg">{data.activeFocus.failure.lastError || 'Falha persistente na fonte remota.'}</span>
            </div>
            <div class="blocker-meta-row">
              {#if data.activeFocus.failure.source}<span><strong>Fonte:</strong> {data.activeFocus.failure.source.toUpperCase()}</span>{/if}
              {#if data.activeFocus.failure.chapterNumber}<span><strong>Capítulo:</strong> {data.activeFocus.failure.chapterNumber}</span>{/if}
              {#if data.activeFocus.failure.attempts}<span><strong>Tentativas:</strong> {data.activeFocus.failure.attempts}</span>{/if}
              {#if data.activeFocus.failure.updatedAt}<span><strong>Última tentativa:</strong> {relativeTime(data.activeFocus.failure.updatedAt)}</span>{/if}
            </div>
          </div>
        {/if}

        <!-- Progress Bar & Stats -->
        {#if data.activeFocus.stats}
          <div class="hero-progress-section">
            <div class="hero-progress-labels">
              <span class="progress-left-label">
                {#if data.activeFocus.stats.currentChapter}
                  <strong>Processando:</strong> Capítulo {data.activeFocus.stats.currentChapter}
                {:else if data.activeFocus.stats.pending > 0}
                  <strong>Sincronizando capítulos...</strong>
                {:else}
                  <strong>Finalizando sincronização...</strong>
                {/if}
              </span>
              <span class="progress-right-label">
                {data.activeFocus.stats.completed} de {data.activeFocus.stats.totalDiscovered} capítulos ({data.activeFocus.stats.percent}%)
              </span>
            </div>

            <div class="hero-progress-track">
              <div class="hero-progress-fill" style="width: {Math.max(4, Math.min(100, data.activeFocus.stats.percent))}%;"></div>
            </div>

            <div class="hero-stats-chips">
              <span class="hero-chip done">
                <CheckCircle2 size={12} />
                {data.activeFocus.stats.completed} concluídos
              </span>
              {#if data.activeFocus.stats.staged > 0}
                <span class="hero-chip staged">
                  <Shield size={12} />
                  {data.activeFocus.stats.staged} em STAGED
                </span>
              {/if}
              {#if data.activeFocus.stats.pending > 0}
                <span class="hero-chip pending">
                  <RotateCw size={12} class="spin-icon" />
                  {data.activeFocus.stats.pending} pendentes
                </span>
              {/if}
              <span class="hero-chip info">
                {data.activeFocus.stats.published} publicados no catálogo
              </span>
            </div>
          </div>
        {/if}
      </div>
    </section>
  {/if}

  <!-- Card Principal: Busca e Entrada da Prioridade Absoluta -->
  <section class="priority-entry-card" aria-label="Iniciar Prioridade Absoluta">
    <div class="priority-entry-header">
      <div class="priority-entry-title-wrap">
        <div class="flame-pulse-icon">
          <Flame size={18} />
        </div>
        <div>
          <h2 class="priority-entry-heading">Prioridade Absoluta</h2>
          <p class="priority-entry-desc">
            Cole a URL da obra numa fonte suportada (Nexus, MangaFlix, Manhastro, MangoToons) ou busque pelo título. A obra recebe prioridade Staff: passa à frente da fila de rotina (P1/P2) e fica abaixo apenas do P0 de manutenção crítica.
          </p>
        </div>
      </div>
    </div>

    <div class="priority-search-box">
      <div class="search-input-wrap">
        {#if isUrlQuery}
          <Link2 size={18} class="input-mode-icon link-mode" />
        {:else}
          <Search size={18} class="input-mode-icon" />
        {/if}
        <input
          type="text"
          class="priority-search-input"
          placeholder="Cole o link da obra ou digite o nome (ex: Vingança do Cão de Caça)..."
          bind:value={searchQuery}
          oninput={handleSearchInput}
        />
        {#if searchLoading}
          <RotateCw size={16} class="search-spin-icon" />
        {:else if searchQuery}
          <button type="button" class="btn-clear-search" onclick={clearSearch} aria-label="Limpar busca">
            <X size={16} />
          </button>
        {/if}
      </div>

      {#if detectedProvider}
        <div class="provider-detected-tag">
          <span>Fonte detectada:</span>
          <strong class="provider-name">{detectedProvider.toUpperCase()}</strong>
        </div>
      {/if}
    </div>

    <!-- Candidate Results / Preview -->
    {#if candidateResults.length > 0}
      <div class="candidates-container">
        <div class="candidates-header-line">
          <span class="candidates-count-tag">
            {candidateResults.length} {candidateResults.length === 1 ? 'obra encontrada' : 'obras encontradas'}
          </span>
          {#if isUrlQuery}
            <span class="url-mode-badge">Resolução de URL Direta</span>
          {/if}
        </div>

        <div class="candidates-grid">
          {#each candidateResults as candidate (candidate.sourceWorkId || candidate.slug)}
            <div class="candidate-card" class:is-direct-url={isUrlQuery}>
              <div class="candidate-cover-box">
                {#if candidate.coverId}
                  <img src="/media/{candidate.coverId}?size=thumb&v=3" alt="" loading="lazy" decoding="async" class="candidate-cover-img" />
                {:else}
                  <div class="candidate-cover-placeholder">NOX</div>
                {/if}
                <span class="candidate-provider-badge provider-{candidate.provider}">
                  {candidate.provider}
                </span>
              </div>

              <div class="candidate-info">
                <strong class="candidate-title">{candidate.title}</strong>
                <div class="candidate-sub-tags">
                  {#if candidate.existsInNox}
                    <span class="status-pill in-nox">No Catálogo Nox</span>
                  {:else}
                    <span class="status-pill new-work">Nova Obra</span>
                  {/if}

                  {#if candidate.chapterCount}
                    <span class="status-pill ch-count">{candidate.chapterCount} capítulos</span>
                  {/if}
                </div>

                {#if candidate.sourceUrl}
                  <span class="candidate-source-url" title={candidate.sourceUrl}>
                    {candidate.sourceUrl}
                  </span>
                {/if}
              </div>

              <div class="candidate-action-wrap">
                <form method="POST" action="?/prioritize" use:enhance={() => {
                  submitting = true;
                  return async ({ update }) => {
                    submitting = false;
                    clearSearch();
                    await update();
                  };
                }}>
                  {#if candidate.workId}
                    <input type="hidden" name="work_id" value={candidate.workId} />
                  {:else}
                    <input type="hidden" name="candidate_title" value={candidate.title} />
                    <input type="hidden" name="source" value={candidate.provider} />
                    <input type="hidden" name="source_work_id" value={candidate.sourceWorkId} />
                    {#if candidate.sourceUrl}
                      <input type="hidden" name="source_url" value={candidate.sourceUrl} />
                    {/if}
                  {/if}
                  <input type="hidden" name="reason" value="Prioridade Absoluta solicitada via Central do Importer" />

                  <button type="submit" class="btn-prioritize-card" disabled={submitting}>
                    <Flame size={14} />
                    <span>Priorizar Obra</span>
                  </button>
                </form>
              </div>
            </div>
          {/each}
        </div>
      </div>
    {:else if searchError && !searchLoading}
      <div class="search-empty-state" role="alert">
        <AlertTriangle size={18} />
        <span>{searchError}</span>
      </div>
    {:else if searchQuery && !searchLoading && searchDone}
      <div class="search-empty-state">
        <AlertTriangle size={18} />
        <span>Nenhuma obra correspondente encontrada para "{searchQuery}". Tente colar o link direto da obra na fonte de origem.</span>
      </div>
    {/if}
  </section>
  {/if}

  {#if currentTab === 'resumo' || currentTab === ''}
  <!-- Metric Summary Pills -->
  <section class="counts-pills-bar" aria-label="Métricas da Fila">
    <div class="count-pill">
      <div class="dot blue pulse"></div>
      <span class="label">Importando:</span>
      <strong class="value">{data.counts.importing}</strong>
    </div>

    <div class="count-pill">
      <div class="dot gold"></div>
      <span class="label">Na Fila:</span>
      <strong class="value">{data.counts.queued}</strong>
    </div>

    <div class="count-pill">
      <div class="dot amber"></div>
      <span class="label">Aguardando nova tentativa:</span>
      <strong class="value">{data.counts.retry != null ? Number(data.counts.retry).toLocaleString('pt-BR') : 'indisponível'}</strong>
    </div>

    {#if data.counts.paused > 0}
      <div class="count-pill">
        <div class="dot amber"></div>
        <span class="label">Pausados (Staff):</span>
        <strong class="value">{data.counts.paused}</strong>
      </div>
    {/if}

    {#if data.counts.cancelled > 0}
      <div class="count-pill">
        <div class="dot gray"></div>
        <span class="label">Cancelados (Staff):</span>
        <strong class="value">{data.counts.cancelled}</strong>
      </div>
    {/if}

    <div class="count-pill" class:staged-alert={data.counts.staged > 0}>
      <div class="dot purple"></div>
      <span class="label">STAGED (Barreira):</span>
      <strong class="value">{data.counts.staged}</strong>
    </div>

    <div class="count-pill">
      <div class="dot green"></div>
      <span class="label">Concluídos (total histórico{data.counts.completedEstimated ? ', estimativa' : ''}):</span>
      <strong class="value" title={data.counts.completedEstimated ? 'Estimativa do catálogo do PostgreSQL (pg_class), não contagem exata' : 'Contagem informada pelo heartbeat'}>{data.counts.completedEstimated ? '≈ ' : ''}{Number(data.counts.completed).toLocaleString('pt-BR')}</strong>
    </div>

    <div class="count-pill" class:has-failures={data.counts.failed1h > 0}>
      <div class="dot red"></div>
      <span class="label">Bloqueadas (1h / 24h):</span>
      <strong class="value">{data.counts.failed1h != null ? `${Number(data.counts.failed1h).toLocaleString('pt-BR')} / ${Number(data.counts.failed24h).toLocaleString('pt-BR')}` : 'indisponível'}</strong>
      {#if data.counts.failed > 0}
        <span class="sub-val" title="Tarefas bloqueadas no total (exigem ação)">({Number(data.counts.failed).toLocaleString('pt-BR')} no total)</span>
      {/if}
    </div>
  </section>
  {/if}

  <!-- 3. Saúde do Catálogo & Reconciliação Multi-Fonte -->
  {#if currentTab === 'capitulos-faltando'}
  <section class="lite-gaps" aria-label="Capítulos faltando (Importer V3)">
    <header class="lite-gaps-head">
      <div>
        <h2>Capítulos faltando</h2>
        <p>Capítulos conhecidos pelo Importer V3 que ficam atrás do último capítulo publicado da obra — o leitor vê um buraco na sequência. Já publicados por outra fonte não contam.</p>
      </div>
      <button type="button" class="lite-gaps-refresh" onclick={loadLiteGaps} disabled={liteGapsLoading}>
        <RefreshCw size={14} /> {liteGapsLoading ? 'Calculando…' : 'Recalcular'}
      </button>
    </header>
    {#if liteGapsError}
      <p class="lite-gaps-alert" role="alert">{liteGapsError}</p>
    {:else if liteGapsLoading && !liteGaps}
      <p class="lite-gaps-muted">Calculando lacunas a partir da fila do Importer…</p>
    {:else if liteGaps}
      <div class="lite-gaps-kpis">
        <div><strong>{liteGaps.worksWithGaps.toLocaleString('pt-BR')}</strong><span>obras com lacunas</span></div>
        <div><strong>{liteGaps.totalGaps.toLocaleString('pt-BR')}</strong><span>capítulos faltando</span></div>
        <div class="is-blocked"><strong>{liteGaps.totalBlocked.toLocaleString('pt-BR')}</strong><span>bloqueados (exigem ação)</span></div>
      </div>
      <p class="lite-gaps-muted">Calculado em {new Date(liteGaps.computedAt).toLocaleString('pt-BR')} · mostrando as {liteGaps.works.length} obras mais afetadas (bloqueados primeiro).</p>
      {#if liteGaps.works.length === 0}
        <p class="lite-gaps-muted">Nenhuma lacuna: toda obra está contínua até o último capítulo publicado.</p>
      {:else}
        <ul class="lite-gaps-list">
          {#each liteGaps.works as w (w.work_id)}
            <li>
              <div class="lite-gaps-title">
                <a href={`/obra/${w.slug}`} target="_blank" rel="noopener">{w.title} <ExternalLink size={12} /></a>
                <span class="lite-gaps-total">{w.total} faltando</span>
              </div>
              <div class="lite-gaps-states">
                {#if w.blocked}<span class="st-blocked">{w.blocked} bloqueados</span>{/if}
                {#if w.recovering}<span class="st-recovering">{w.recovering} em recuperação</span>{/if}
                {#if w.queued}<span class="st-queued">{w.queued} na fila</span>{/if}
              </div>
              {#if w.top_reason}<p class="lite-gaps-reason">Motivo principal: <code>{w.top_reason}</code></p>{/if}
              <p class="lite-gaps-first">Primeiros: {(w.first_missing || []).join(', ')}{w.total > 8 ? '…' : ''}</p>
            </li>
          {/each}
        </ul>
      {/if}
    {/if}
  </section>
  {/if}

  {#if currentTab === 'resumo'}
  <section class="resumo-gaps" aria-label="Saúde do catálogo">
    <h3>Saúde do catálogo <small>(mesma fonte da aba Capítulos faltando)</small></h3>
    {#if liteGapsLoading}
      <p class="lite-gaps-muted">Calculando lacunas…</p>
    {:else if liteGapsError}
      <p class="lite-gaps-muted" role="alert">{liteGapsError}</p>
    {:else if liteGaps}
      <div class="resumo-gaps-row">
        <span><strong>{liteGaps.worksWithGaps.toLocaleString('pt-BR')}</strong> obras com lacunas</span>
        <span><strong>{liteGaps.totalGaps.toLocaleString('pt-BR')}</strong> capítulos faltando</span>
        <span class="is-blocked"><strong>{liteGaps.totalBlocked.toLocaleString('pt-BR')}</strong> bloqueados</span>
        <a href="?tab=capitulos-faltando">Ver obras</a>
      </div>
      <p class="lite-gaps-muted">Calculado em {new Date(liteGaps.computedAt).toLocaleString('pt-BR')}</p>
    {/if}
  </section>
  {/if}

  {#if currentTab === 'resumo'}
  <section class="resumo-period" aria-label="Produção por período">
    <div class="period-head">
      <h3>Produção do Importer por período</h3>
      <div class="period-choices" role="radiogroup" aria-label="Período">
        {#each [['1h', '1 hora'], ['24h', '24 horas'], ['7d', '7 dias']] as [value, text] (value)}
          <button type="button" role="radio" aria-checked={periodo === value} class:active={periodo === value}
            onclick={() => (periodo = value as '1h' | '24h' | '7d')} disabled={periodLoading}>{text}</button>
        {/each}
      </div>
    </div>
    {#if periodError}
      <p class="lite-gaps-muted" role="alert">{periodError}</p>
    {:else if periodData && periodData.janela === periodo}
      <div class="resumo-gaps-row">
        <span><strong>{periodData.published.toLocaleString('pt-BR')}</strong> capítulos publicados</span>
        <span><strong>{periodData.perMinute.toLocaleString('pt-BR')}</strong> cap/min em média</span>
        <span><strong>{Number(periodData.tasks.done).toLocaleString('pt-BR')}</strong> tarefas concluídas</span>
        <span><strong>{Number(periodData.tasks.retry).toLocaleString('pt-BR')}</strong> aguardando nova tentativa</span>
        <span class="is-blocked"><strong>{Number(periodData.tasks.blocked).toLocaleString('pt-BR')}</strong> bloqueadas</span>
      </div>
      <div class="period-bars" role="img" aria-label={`Capítulos publicados pelo Importer, ${periodData.label}`}>
        {#each periodData.series as b (b.at)}
          <span class="period-bar" style={`height: ${Math.max(2, Math.round((b.n / periodMax) * 100))}%`}
            class:zero={b.n === 0} title={`${new Date(b.at).toLocaleString('pt-BR')}: ${b.n}`}></span>
        {/each}
      </div>
      <p class="lite-gaps-muted">{periodData.label}; tarefas contadas pela última atualização dentro da janela. Calculado em {new Date(periodData.computedAt).toLocaleTimeString('pt-BR')}.</p>
    {:else}
      <p class="lite-gaps-muted">Carregando período…</p>
    {/if}
  </section>
  {/if}

  <!-- Legacy reconciliation audit: its tables are no longer written by Importer V3, so it only renders when it has rows. -->
  {#if (currentTab === 'resumo' || currentTab === '' || currentTab === 'capitulos-faltando') && (data.workHealth?.length ?? 0) > 0}
  <section class="catalog-health-panel" aria-label="Saúde do Catálogo & Reconciliação Multi-Fonte">
    <div class="health-header">
      <div class="health-title-group">
        <div class="health-icon-box">
          <GitCompare size={22} class="text-crimson" />
        </div>
        <div>
          <h2 class="health-title">Saúde do Catálogo & Reconciliação Multi-Fonte</h2>
          <p class="health-subtitle">
            Auditoria contínua de completude, descoberta cross-provider (Nexus, MangaFlix, MangoToons, Manhastro) e eliminação determinística de lacunas sem duplicações.
          </p>
        </div>
      </div>
      <div class="health-actions-top">
        <span class="coverage-badge">
          <Layers size={13} />
          {data.healthMetrics?.totalImportedChapters || 0} / {data.healthMetrics?.totalKnownChapters || 0} Capítulos Sincronizados
        </span>
      </div>
    </div>

    <!-- 4 KPI Health Cards -->
    <div class="health-kpi-grid">
      <div class="kpi-card card-healthy">
        <div class="kpi-top">
          <span class="kpi-label">100% Saudáveis</span>
          <CheckCircle2 size={18} class="text-emerald" />
        </div>
        <div class="kpi-value text-emerald">{data.healthMetrics?.healthyCount || 0}</div>
        <div class="kpi-sub">Obras sem lacunas nem início ausente</div>
      </div>

      <div class="kpi-card card-incomplete">
        <div class="kpi-top">
          <span class="kpi-label">Com Lacunas Detectadas</span>
          <AlertTriangle size={18} class="text-amber" />
        </div>
        <div class="kpi-value text-amber">{data.healthMetrics?.incompleteCount || 0}</div>
        <div class="kpi-sub">{data.healthMetrics?.totalGaps || 0} lacunas identificadas para backfill</div>
      </div>

      <div class="kpi-card card-reconciling">
        <div class="kpi-top">
          <span class="kpi-label">Em Reconciliação Ativa</span>
          <RotateCw size={18} class="text-cyan animate-spin-slow" />
        </div>
        <div class="kpi-value text-cyan">{data.healthMetrics?.reconcilingCount || 0}</div>
        <div class="kpi-sub">Cruzando provedores e baixando gaps</div>
      </div>

      <div class="kpi-card card-unresolved">
        <div class="kpi-top">
          <span class="kpi-label">Gaps Irresolvíveis</span>
          <AlertOctagon size={18} class="text-purple" />
        </div>
        <div class="kpi-value text-purple">{data.healthMetrics?.totalUnresolvedGaps || 0}</div>
        <div class="kpi-sub">Nenhum provedor possui esses capítulos</div>
      </div>
    </div>

    <!-- Filter & Search Toolbar -->
    <div class="health-toolbar">
      <div class="health-search-wrap">
        <Search size={16} class="health-search-icon" />
        <input
          type="text"
          placeholder="Filtrar obras auditadas por título ou slug..."
          value={healthSearchQuery}
          oninput={(e) => (healthSearchQuery = (e.target as HTMLInputElement).value)}
          class="health-search-input"
        />
        {#if healthSearchQuery}
          <button type="button" class="btn-clear-search" onclick={() => (healthSearchQuery = '')}>
            <X size={14} />
          </button>
        {/if}
      </div>

      <div class="health-filter-chips">
        <button
          type="button"
          class="filter-chip"
          class:active={healthFilter === 'ALL'}
          onclick={() => (healthFilter = 'ALL')}
        >
          Todas ({data.workHealth?.length || 0})
        </button>
        <button
          type="button"
          class="filter-chip chip-incomplete"
          class:active={healthFilter === 'INCOMPLETE'}
          onclick={() => (healthFilter = 'INCOMPLETE')}
        >
          Com Lacunas ({data.healthMetrics?.incompleteCount || 0})
        </button>
        <button
          type="button"
          class="filter-chip chip-healthy"
          class:active={healthFilter === 'HEALTHY'}
          onclick={() => (healthFilter = 'HEALTHY')}
        >
          Saudáveis ({data.healthMetrics?.healthyCount || 0})
        </button>
        <button
          type="button"
          class="filter-chip chip-reconciling"
          class:active={healthFilter === 'RECONCILING'}
          onclick={() => (healthFilter = 'RECONCILING')}
        >
          Reconciliando ({data.healthMetrics?.reconcilingCount || 0})
        </button>
        {#if (data.healthMetrics?.totalUnresolvedGaps || 0) > 0}
          <button
            type="button"
            class="filter-chip chip-unresolved"
            class:active={healthFilter === 'UNRESOLVED'}
            onclick={() => (healthFilter = 'UNRESOLVED')}
          >
            Gaps Irresolvíveis ({data.healthMetrics?.totalUnresolvedGaps || 0})
          </button>
        {/if}
      </div>
    </div>

    <!-- Works Health Table / Grid -->
    {#if filteredWorkHealth.length > 0}
      <div class="health-works-table-wrap">
        <table class="health-table">
          <thead>
            <tr>
              <th>Obra</th>
              <th>Status de Saúde</th>
              <th>Início</th>
              <th>Cobertura de Capítulos</th>
              <th>Fontes Mapeadas (Cross-Provider)</th>
              <th>Lacunas Detectadas</th>
              <th class="th-actions">Ações</th>
            </tr>
          </thead>
          <tbody>
            {#each visibleWorkHealth as item (item.work_id)}
              <tr class="health-row">
                <!-- Obra -->
                <td class="td-work">
                  <div class="health-work-info">
                    <div class="health-cover-box">
                      {#if item.work?.cover_id}
                        <img onerror={coverFallback} src="/media/{item.work.cover_id}?size=thumb&v=3" alt="" width="34" height="48" loading="lazy" decoding="async" class="health-cover-img" />
                      {:else}
                        <div class="health-cover-fallback">NOX</div>
                      {/if}
                    </div>
                    <div class="health-work-text">
                      <a href="/obra/{item.work?.slug || ''}" target="_blank" class="health-work-link">
                        {item.work?.title || 'Obra Desconhecida'}
                        <ExternalLink size={12} />
                      </a>
                      <span class="health-work-slug">slug: {item.work?.slug || item.work_id.slice(0, 8)}</span>
                    </div>
                  </div>
                </td>

                <!-- Status de Saúde -->
                <td class="td-status">
                  {#if item.health_status === 'HEALTHY'}
                    <span class="health-status-badge status-healthy">
                      <CheckCircle2 size={13} />
                      100% Saudável
                    </span>
                  {:else if item.health_status === 'RECONCILING' || reconcilingWorkId === item.work_id}
                    <span class="health-status-badge status-reconciling">
                      <RotateCw size={13} class="animate-spin" />
                      Reconciliando
                    </span>
                  {:else if item.health_status === 'INCOMPLETE'}
                    <span class="health-status-badge status-incomplete">
                      <AlertTriangle size={13} />
                      Lacunas Detectadas
                    </span>
                  {:else}
                    <span class="health-status-badge status-unverified">
                      <HelpCircle size={13} />
                      Pendente Auditoria
                    </span>
                  {/if}
                </td>

                <!-- Início -->
                <td class="td-start">
                  {#if item.missing_start}
                    <span class="start-badge badge-missing-start" title="Faltam capítulos anteriores ao primeiro conhecido">
                      <AlertTriangle size={12} />
                      Inicia no Cap. {item.first_chapter_number}
                    </span>
                  {:else}
                    <span class="start-badge badge-start-ok">
                      <Check size={12} />
                      Início OK (Cap. {item.first_chapter_number || 1})
                    </span>
                  {/if}
                </td>

                <!-- Cobertura -->
                <td class="td-coverage">
                  <div class="coverage-cell">
                    <div class="coverage-bar-track">
                      <div
                        class="coverage-bar-fill"
                        class:fill-complete={item.total_imported_chapters >= item.total_known_chapters && item.total_known_chapters > 0}
                        style="width: {Math.min(100, Math.round((item.total_imported_chapters / Math.max(1, item.total_known_chapters)) * 100))}%"
                      ></div>
                    </div>
                    <div class="coverage-text">
                      <strong>{item.total_imported_chapters}</strong> / {item.total_known_chapters} caps
                      <span class="coverage-percent">
                        ({Math.round((item.total_imported_chapters / Math.max(1, item.total_known_chapters)) * 100)}%)
                      </span>
                    </div>
                  </div>
                </td>

                <!-- Fontes Mapeadas -->
                <td class="td-providers">
                  <div class="provider-badges-list">
                    {#if Array.isArray(item.providers_summary) && item.providers_summary.length > 0}
                      {#each item.providers_summary as prov}
                        <span class="prov-tag prov-{prov.provider.toLowerCase()}" class:inactive={!prov.active}>
                          <span class="prov-dot"></span>
                          <span class="prov-name">{prov.provider}</span>
                          <span class="prov-count">{prov.chaptersAvailable}c</span>
                        </span>
                      {/each}
                    {:else}
                      <span class="prov-empty">1 fonte</span>
                    {/if}
                  </div>
                </td>

                <!-- Lacunas Detectadas -->
                <td class="td-gaps">
                  <div class="gaps-list">
                    {#if Array.isArray(item.gaps) && item.gaps.length > 0}
                      {#each item.gaps.slice(0, 8) as gap}
                        <span class="gap-pill" class:gap-start={gap.type === 'MISSING_START'}>
                          {#if gap.type === 'MISSING_START'}
                            Falta 1..{gap.to}
                          {:else}
                            Falta {gap.from}..{gap.to}
                          {/if}
                        </span>
                      {/each}
                      {#if item.gapCount > 8}
                        <span class="gap-pill">+{item.gapCount - 8} lacunas</span>
                      {/if}
                    {/if}
                    {#if Array.isArray(item.unresolved_gaps) && item.unresolved_gaps.length > 0}
                      <span class="gap-pill gap-unresolved" title="Nenhum provedor disponível possui estes capítulos">
                        Irresolvível: {item.unresolved_gaps.slice(0, 3).join(', ')}{item.unresolvedGapCount > 3 ? ` (+${item.unresolvedGapCount - 3})` : ''}
                      </span>
                    {/if}
                    {#if (!item.gaps || item.gaps.length === 0) && (!item.unresolved_gaps || item.unresolved_gaps.length === 0) && !item.missing_start}
                      <span class="gaps-none text-emerald">
                        <Check size={12} />
                        Sem lacunas
                      </span>
                    {/if}
                  </div>
                </td>

                <!-- Ações -->
                <td class="td-actions">
                  <div class="action-btn-group">
                    {#if LEGACY_QUEUE_CONTROLS}
                    <form
                      method="POST"
                      action="?/reconcile"
                      use:enhance={() => {
                        reconcilingWorkId = item.work_id;
                        return async ({ update }) => {
                          await update();
                          reconcilingWorkId = null;
                        };
                      }}
                    >
                      <input type="hidden" name="work_id" value={item.work_id} />
                      <button
                        type="submit"
                        class="btn-reconcile-action"
                        disabled={reconcilingWorkId === item.work_id || item.health_status === 'RECONCILING'}
                        title="Executar reconciliação imediata em todas as fontes (Nexus, MangaFlix, Manhastro, MangoToons)"
                      >
                        <RotateCw size={13} class={reconcilingWorkId === item.work_id || item.health_status === 'RECONCILING' ? 'animate-spin' : ''} />
                        <span>{reconcilingWorkId === item.work_id ? 'Reconciliando...' : 'Reconciliar'}</span>
                      </button>
                    </form>
                    {/if}

                    <button
                      type="button"
                      class="btn-manifest-action"
                      onclick={() => openManifestModal(item)}
                      title="Abrir manifesto canônico unificado e proveniência de capítulos"
                    >
                      <FileText size={13} />
                      <span>Manifesto</span>
                    </button>
                  </div>
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
      {#if filteredWorkHealth.length > visibleWorkHealth.length || showAllHealthRows}
        <div style="display: flex; justify-content: center; padding: 12px 0 4px;">
          <button
            type="button"
            class="filter-chip"
            onclick={() => (showAllHealthRows = !showAllHealthRows)}
          >
            {showAllHealthRows
              ? 'Mostrar resumo enxuto'
              : `Mostrar todas (${filteredWorkHealth.length})`}
          </button>
        </div>
      {/if}
    {:else}
      <div class="health-empty-state">
        <GitCompare size={36} class="text-zinc-500" />
        <p class="empty-title">Nenhuma obra encontrada para este filtro</p>
        <p class="empty-sub">Tente ajustar o termo de pesquisa ou selecionar a categoria "Todas".</p>
      </div>
    {/if}
  </section>
  {/if}

  {#if currentTab === 'proximas-obras'}
    <section class="panel-card" style="margin-top: 16px;">
      <div class="panel-header">
        <div>
          <div class="title-with-badge">
            <h2 class="panel-title">Próximas Obras · Pipeline de Ingestão</h2>
            <span class="badge-accent">{data.pendingNewWorksTotal == null ? '—' : data.pendingNewWorksTotal.toLocaleString('pt-BR')} aguardando admissão</span>
          </div>
          <!-- B-047: this tab used to list the 32 most recently updated published works, unrelated to the pipeline. -->
          <p class="panel-sub">Obras descobertas nas fontes e ainda não admitidas no catálogo, das mais antigas para as mais novas. O título só existe depois da primeira leitura do catálogo da fonte.</p>
        </div>
      </div>

      {#if (data.pendingNewWorks || []).length === 0}
        <p class="panel-sub">{data.pendingNewWorksTotal == null ? 'Não foi possível ler o pipeline agora.' : 'Nenhuma obra nova aguardando admissão.'}</p>
      {:else}
        <div class="proximas-obras-grid">
          {#each data.pendingNewWorks as task (task.id)}
            <div class="work-pipeline-card">
              <div class="work-pipeline-info">
                <strong class="work-pipe-title">{task.source} · {task.source_work_id}</strong>
                <span class="work-pipe-slug">
                  {task.priority === 0 ? 'P0' : task.priority === 1 ? 'Staff' : task.priority === 2 ? 'P1' : 'P2'} · descoberta em {new Date(task.created_at).toLocaleDateString('pt-BR')}
                </span>
              </div>
            </div>
          {/each}
        </div>
      {/if}
    </section>
  {/if}

  {#if currentTab === 'resumo' || currentTab === '' || currentTab === 'fontes' || currentTab === 'atividade' || currentTab === 'erros' || currentTab === 'prioridades' || currentTab === 'proximos-capitulos'}
  <!-- Main Grid Layout -->
  <div class="importer-grid" class:single-col={currentTab !== 'resumo' && currentTab !== ''}>
    <!-- Left Column: Active Jobs, Staff Priorities, STAGED Blockers -->
    <div class="grid-primary-col">
      <!-- 1. Importando Agora (Apenas jobs status === 'IMPORTING') -->
      {#if currentTab === 'resumo' || currentTab === '' || currentTab === 'atividade'}
      <section class="panel-card" id="sec-importing-now">
        <div class="panel-header">
          <div>
            <div class="title-with-badge">
              <h2 class="panel-title">Importando Agora</h2>
              <span class="badge-accent">{data.counts?.importing ?? (data.importingJobs || []).length} ativos</span>
            </div>
            <p class="panel-sub">Capítulos em execução concorrente no worker (download, validação e storage)</p>
          </div>
          <span class="live-tag">
            <span class="live-dot"></span>
            LIVE
          </span>
        </div>

        {#if (data.importingJobs || []).length > 0}
          <div class="active-jobs-list">
            {#each (data.importingJobs || []) as job (job.id)}
              <div class="active-job-card">
                <!-- Work Thumb -->
                <div class="job-thumb">
                  {#if job.work?.cover_id}
                    <img onerror={coverFallback} src="/media/{job.work.cover_id}?size=thumb&v=3" alt="" width="38" height="52" loading="lazy" decoding="async" class="thumb-img" />
                  {:else}
                    <div class="thumb-placeholder">NOX</div>
                  {/if}
                </div>

                <!-- Job Info -->
                <div class="job-info">
                  <div class="job-line-top">
                    <strong class="job-work-title" title={job.work?.title || (job.payload as any)?.workTitle || 'Obra'}>
                      {job.work?.title || (job.payload as any)?.workTitle || 'Obra Sincronizando'}
                    </strong>
                    <span class="job-status-chip status-importing">
                      <span class="live-dot-inline"></span>
                      IMPORTING
                    </span>
                  </div>

                  <div class="job-line-sub">
                    <span class="job-source-tag">{job.source}</span>
                    {#if job.chapter_sort_key}
                      <span class="job-chapter-num">Cap. {job.chapter_sort_key}</span>
                    {/if}
                    <span class="job-priority-pill" class:boosted={job.priority >= 100}>
                      {job.priority >= 1000 ? 'STAFF' : job.priority >= 100 ? 'P0 FRESH' : job.priority >= 90 ? 'P1 GAP' : job.priority >= 70 ? 'P1 BACKFILL' : job.priority >= 40 ? 'P2 NOVA' : job.priority >= 20 ? 'P3 DISCOVERY' : 'P:' + job.priority}
                    </span>
                  </div>

                  <!-- Real-time Progress Bar & Stage -->
                  <div class="job-progress-block">
                    {#if job.progress_total && job.progress_total > 0}
                      <div class="progress-bar-track">
                        <div
                          class="progress-bar-fill"
                          style="width: {Math.min(100, Math.max(5, Math.round(((job.progress_current || 0) / job.progress_total) * 100)))}%"
                        ></div>
                      </div>
                      <div class="progress-meta-row">
                        <span class="progress-page-count">
                          Página {job.progress_current || 0} / {job.progress_total}
                        </span>
                        <span class="progress-stage-pill stage-{(job.progress_stage || 'UPLOADING').toLowerCase()}">
                          {job.progress_stage || 'UPLOADING'}
                        </span>
                      </div>
                    {:else}
                      <div class="progress-meta-row">
                        <span class="progress-stage-pill stage-{(job.progress_stage || 'DOWNLOADING').toLowerCase()}">
                          <span class="pulse-stage-dot"></span>
                          {job.progress_stage === 'DOWNLOADING' ? 'Baixando páginas…' : (job.progress_stage || 'Processando capítulo…')}
                        </span>
                      </div>
                    {/if}
                  </div>

                  <!-- Discrete Neutral Note for Recovered Incident (NEVER RED!) -->
                  {#if job.last_recovered_error}
                    <button
                      type="button"
                      class="job-recovered-badge"
                      onclick={() => (selectedJobForDetails = job)}
                      title="Incidente anterior superado com sucesso. Clique para detalhes."
                    >
                      <CheckCircle2 size={12} class="recovered-icon-check" />
                      <span class="recovered-text">Incidente anterior recuperado</span>
                      <Info size={11} class="recovered-icon-info" />
                    </button>
                  {/if}
                </div>

                <!-- Action Menu ⋮ -->
                <div class="job-actions-wrap">
                  <button
                    type="button"
                    class="btn-icon-dots"
                    onclick={(e) => toggleMenu(job.id, e)}
                    title="Menu de opções"
                    aria-label="Opções"
                  >
                    <MoreVertical size={16} />
                  </button>

                  {#if activeMenuJobId === job.id}
                    <!-- svelte-ignore a11y_click_events_have_key_events -->
                    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
                    <!-- svelte-ignore a11y_no_static_element_interactions -->
                    <div
                      class="job-dropdown-menu"
                      role="menu"
                      tabindex="-1"
                      onclick={(e) => e.stopPropagation()}
                      onkeydown={(e) => { if (e.key === 'Escape') activeMenuJobId = null; }}
                    >
                      <button
                        type="button"
                        class="dropdown-item"
                        onclick={() => { activeMenuJobId = null; selectedJobForDetails = job; }}
                      >
                        <Info size={13} class="icon-sky" />
                        <span>Ver detalhes</span>
                      </button>

                      {#if job.status === 'PAUSED_BY_STAFF'}
                        {#if LEGACY_QUEUE_CONTROLS}
                        <form method="POST" action="?/resumeJob" use:enhance={() => { activeMenuJobId = null; }}>
                          <input type="hidden" name="job_id" value={job.id} />
                          <button type="submit" class="dropdown-item item-success">
                            <Play size={13} class="icon-emerald" />
                            <span>Retomar job</span>
                          </button>
                        </form>
                        {/if}
                      {:else}
                        {#if LEGACY_QUEUE_CONTROLS}
                        <form method="POST" action="?/pauseJob" use:enhance={() => { activeMenuJobId = null; }}>
                          <input type="hidden" name="job_id" value={job.id} />
                          <button type="submit" class="dropdown-item">
                            <Pause size={13} class="icon-amber" />
                            <span>Pausar (Staff)</span>
                          </button>
                        </form>
                        {/if}
                      {/if}

                      <div class="dropdown-submenu-header">Adiar execução:</div>
                      <div class="dropdown-btn-group">
                        {#if LEGACY_QUEUE_CONTROLS}
                        <form method="POST" action="?/postponeJob" use:enhance={() => { activeMenuJobId = null; }}>
                          <input type="hidden" name="job_id" value={job.id} />
                          <input type="hidden" name="hours" value="1" />
                          <button type="submit" class="dropdown-mini-btn" title="Adiar por 1 hora">+1h</button>
                        </form>
                        {/if}
                        {#if LEGACY_QUEUE_CONTROLS}
                        <form method="POST" action="?/postponeJob" use:enhance={() => { activeMenuJobId = null; }}>
                          <input type="hidden" name="job_id" value={job.id} />
                          <input type="hidden" name="hours" value="6" />
                          <button type="submit" class="dropdown-mini-btn" title="Adiar por 6 horas">+6h</button>
                        </form>
                        {/if}
                        {#if LEGACY_QUEUE_CONTROLS}
                        <form method="POST" action="?/postponeJob" use:enhance={() => { activeMenuJobId = null; }}>
                          <input type="hidden" name="job_id" value={job.id} />
                          <input type="hidden" name="hours" value="24" />
                          <button type="submit" class="dropdown-mini-btn" title="Adiar por 24 horas">+24h</button>
                        </form>
                        {/if}
                      </div>

                      {#if LEGACY_QUEUE_CONTROLS}
                      <form method="POST" action="?/cancelJob" use:enhance={() => { activeMenuJobId = null; }}>
                        <input type="hidden" name="job_id" value={job.id} />
                        <button type="submit" class="dropdown-item item-danger">
                          <Ban size={13} class="icon-rose" />
                          <span>Cancelar job</span>
                        </button>
                      </form>
                      {/if}

                      {#if (job.payload as any)?.workId}
                        <div class="dropdown-divider"></div>
                        <form method="POST" action="?/prioritize" use:enhance={() => { activeMenuJobId = null; }}>
                          <input type="hidden" name="work_id" value={(job.payload as any).workId} />
                          <button type="submit" class="dropdown-item">
                            <Flame size={13} class="icon-flame" />
                            <span>Priorizar obra</span>
                          </button>
                        </form>

                        {#if LEGACY_QUEUE_CONTROLS}
                        <form method="POST" action="?/freezeWork" use:enhance={() => { activeMenuJobId = null; }}>
                          <input type="hidden" name="work_id" value={(job.payload as any).workId} />
                          <button type="submit" class="dropdown-item item-warning">
                            <Snowflake size={13} class="icon-cyan" />
                            <span>Congelar obra</span>
                          </button>
                        </form>
                        {/if}
                      {/if}
                    </div>
                  {/if}
                </div>
              </div>
            {/each}
          </div>
        {:else}
          <div class="empty-panel-notice">
            <CheckCircle2 size={24} class="empty-icon" />
            <p>Nenhum job em importação ativa no exato momento. O worker consulta a fila continuamente.</p>
          </div>
        {/if}
      </section>
      {/if}

      <!-- 1b. Área Dedicada: Erros & Retries -->
      {#if currentTab === 'atividade'}
        <!-- M13: task history with filters, details, auto refresh and CSV -->
        <section class="panel-card" style="margin-top: 24px;"><ImporterActivityPanel /></section>
      {/if}
      {#if currentTab === 'erros'}
        <!-- M14: every V3 error (filters, patterns, paging) with retries that follow the Importer's own rules -->
        <section class="panel-card" style="margin-top: 24px;"><ImporterErrorsPanel /></section>
      {/if}
      {#if currentTab === 'resumo' || currentTab === ''}
      <section class="panel-card" style="margin-top: 24px;" id="sec-retries">
        <div class="panel-header">
          <div>
            <div class="title-with-badge">
              <h2 class="panel-title">Erros & Retries</h2>
              <span class="badge-amber">{(data.retryJobs || []).length} aguardando retry</span>
            </div>
            <p class="panel-sub">
              Incidentes ativos com backoff progressivo gerenciados automaticamente pelo Importer
            </p>
          </div>
          {#if (data.retryJobs || []).length > 0}
            {#if LEGACY_QUEUE_CONTROLS}
            <form method="POST" action="?/retryAll" use:enhance>
              <input type="hidden" name="source" value="ALL" />
              <button type="submit" class="btn-retry-all-header" title="Reenfileirar todos os jobs em retry para agora">
                <RotateCw size={13} />
                <span>Retry todos ({(data.retryJobs || []).length})</span>
              </button>
            </form>
            {:else}
              <span class="legacy-controls-note" title="Retry, pausa, adiamento e cancelamento por job ainda não existem para o Importer V3; o Importer reprocessa os retries automaticamente.">Retry automático pelo Importer V3</span>
            {/if}
          {/if}
        </div>

        <!-- Grouped Retries Summary -->
        {#if groupedRetries.length > 0}
          <div class="retry-groups-container">
            <span class="retry-groups-title">Padrões de Incidentes Detectados:</span>
            <div class="retry-groups-grid">
              {#each groupedRetries as gr}
                <div class="retry-group-pill" class:active-filter={retryFilterGroup?.source === gr.source && retryFilterGroup?.pattern === gr.patternKey}>
                  <div class="group-pill-left">
                    <strong class="group-source">{gr.source}</strong>
                    <span class="group-sep">—</span>
                    <span class="group-pattern">{gr.patternName}</span>
                    <span class="group-counts">({gr.jobsCount} {gr.jobsCount === 1 ? 'job' : 'jobs'}, {gr.affectedWorksCount} {gr.affectedWorksCount === 1 ? 'obra' : 'obras'})</span>
                  </div>
                  <div class="group-pill-actions">
                    <button
                      type="button"
                      class="btn-group-filter"
                      onclick={() => {
                        if (retryFilterGroup?.source === gr.source && retryFilterGroup?.pattern === gr.patternKey) {
                          retryFilterGroup = null;
                        } else {
                          retryFilterGroup = { source: gr.source, pattern: gr.patternKey, label: `${gr.source} — ${gr.patternName}` };
                        }
                      }}
                    >
                      {retryFilterGroup?.source === gr.source && retryFilterGroup?.pattern === gr.patternKey ? 'Ver todos' : 'Ver jobs'}
                    </button>
                  </div>
                </div>
              {/each}
            </div>

            {#if retryFilterGroup}
              <div class="active-filter-bar">
                <span>Filtrando por: <strong>{retryFilterGroup.label}</strong></span>
                <button type="button" class="btn-clear-filter" onclick={() => (retryFilterGroup = null)}>
                  Limpar filtro
                </button>
              </div>
            {/if}
          </div>
        {/if}

        {#if (filteredRetryJobs || []).length > 0}
          <div class="retry-jobs-list">
            {#each filteredRetryJobs as job (job.id)}
              <div class="retry-job-card">
                <!-- Work Thumb -->
                <div class="job-thumb">
                  {#if job.work?.cover_id}
                    <img onerror={coverFallback} src="/media/{job.work.cover_id}?size=thumb&v=3" alt="" width="38" height="52" loading="lazy" decoding="async" class="thumb-img" />
                  {:else}
                    <div class="thumb-placeholder">NOX</div>
                  {/if}
                </div>

                <!-- Job Info -->
                <div class="job-info">
                  <div class="job-line-top">
                    <strong class="job-work-title" title={job.work?.title || (job.payload as any)?.workTitle || 'Obra'}>
                      {job.work?.title || (job.payload as any)?.workTitle || 'Obra Sincronizando'}
                    </strong>
                    <span class="job-status-chip status-retry">RETRY</span>
                  </div>

                  <div class="job-line-sub">
                    <span class="job-source-tag">{job.source}</span>
                    {#if job.chapter_sort_key}
                      <span class="job-chapter-num">Cap. {job.chapter_sort_key}</span>
                    {/if}
                    <span class="retry-countdown-badge">
                      <Clock size={11} />
                      <span>Retry {formatCountdown(job.next_run_at)}</span>
                    </span>
                    <span class="retry-attempts-count" title="Total de tentativas executadas sem teto artificial">
                      {formatAttempts(job.attempts)}
                    </span>
                  </div>

                  <!-- Clean Summarized Error Badge (NO HTML, NO STACK TRACE) -->
                  <div class="retry-error-summary-box" title={job.last_error || ''}>
                    <AlertTriangle size={13} class="summary-warn-icon" />
                    <span class="summary-error-text">{summarizeError(job.last_error)}</span>
                  </div>
                </div>

                <!-- Card Actions -->
                <div class="retry-card-actions">
                  {#if LEGACY_QUEUE_CONTROLS}
                  <form method="POST" action="?/retryJob" use:enhance>
                    <input type="hidden" name="job_id" value={job.id} />
                    <button type="submit" class="btn-action-retry-now" title="Executar retry agora">
                      <RotateCw size={12} />
                      <span>Retry agora</span>
                    </button>
                  </form>
                  {/if}

                  <button
                    type="button"
                    class="btn-action-details"
                    onclick={() => (selectedJobForDetails = job)}
                    title="Ver diagnóstico completo"
                  >
                    Detalhes
                  </button>

                  <!-- Overflow Menu ⋮ -->
                  <div class="job-actions-wrap">
                    <button
                      type="button"
                      class="btn-icon-dots"
                      onclick={(e) => toggleMenu(job.id, e)}
                      title="Mais opções"
                      aria-label="Mais opções"
                    >
                      <MoreVertical size={16} />
                    </button>

                    {#if activeMenuJobId === job.id}
                      <!-- svelte-ignore a11y_click_events_have_key_events -->
                      <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
                      <!-- svelte-ignore a11y_no_static_element_interactions -->
                      <div
                        class="job-dropdown-menu"
                        role="menu"
                        tabindex="-1"
                        onclick={(e) => e.stopPropagation()}
                        onkeydown={(e) => { if (e.key === 'Escape') activeMenuJobId = null; }}
                      >
                        <button
                          type="button"
                          class="dropdown-item"
                          onclick={() => { activeMenuJobId = null; selectedJobForDetails = job; }}
                        >
                          <Info size={13} class="icon-sky" />
                          <span>Ver detalhes</span>
                        </button>

                        {#if LEGACY_QUEUE_CONTROLS}
                        <form method="POST" action="?/pauseJob" use:enhance={() => { activeMenuJobId = null; }}>
                          <input type="hidden" name="job_id" value={job.id} />
                          <button type="submit" class="dropdown-item">
                            <Pause size={13} class="icon-amber" />
                            <span>Pausar (Staff)</span>
                          </button>
                        </form>
                        {/if}

                        <div class="dropdown-submenu-header">Adiar execução:</div>
                        <div class="dropdown-btn-group">
                          {#if LEGACY_QUEUE_CONTROLS}
                          <form method="POST" action="?/postponeJob" use:enhance={() => { activeMenuJobId = null; }}>
                            <input type="hidden" name="job_id" value={job.id} />
                            <input type="hidden" name="hours" value="1" />
                            <button type="submit" class="dropdown-mini-btn" title="Adiar por 1 hora">+1h</button>
                          </form>
                          {/if}
                          {#if LEGACY_QUEUE_CONTROLS}
                          <form method="POST" action="?/postponeJob" use:enhance={() => { activeMenuJobId = null; }}>
                            <input type="hidden" name="job_id" value={job.id} />
                            <input type="hidden" name="hours" value="6" />
                            <button type="submit" class="dropdown-mini-btn" title="Adiar por 6 horas">+6h</button>
                          </form>
                          {/if}
                          {#if LEGACY_QUEUE_CONTROLS}
                          <form method="POST" action="?/postponeJob" use:enhance={() => { activeMenuJobId = null; }}>
                            <input type="hidden" name="job_id" value={job.id} />
                            <input type="hidden" name="hours" value="24" />
                            <button type="submit" class="dropdown-mini-btn" title="Adiar por 24 horas">+24h</button>
                          </form>
                          {/if}
                        </div>

                        {#if LEGACY_QUEUE_CONTROLS}
                        <form method="POST" action="?/cancelJob" use:enhance={() => { activeMenuJobId = null; }}>
                          <input type="hidden" name="job_id" value={job.id} />
                          <button type="submit" class="dropdown-item item-danger">
                            <Ban size={13} class="icon-rose" />
                            <span>Cancelar job</span>
                          </button>
                        </form>
                        {/if}

                        {#if (job.payload as any)?.workId}
                          <div class="dropdown-divider"></div>
                          <form method="POST" action="?/prioritize" use:enhance={() => { activeMenuJobId = null; }}>
                            <input type="hidden" name="work_id" value={(job.payload as any).workId} />
                            <button type="submit" class="dropdown-item">
                              <Flame size={13} class="icon-flame" />
                              <span>Priorizar obra</span>
                            </button>
                          </form>

                          {#if LEGACY_QUEUE_CONTROLS}
                          <form method="POST" action="?/freezeWork" use:enhance={() => { activeMenuJobId = null; }}>
                            <input type="hidden" name="work_id" value={(job.payload as any).workId} />
                            <button type="submit" class="dropdown-item item-warning">
                              <Snowflake size={13} class="icon-cyan" />
                              <span>Congelar obra</span>
                            </button>
                          </form>
                          {/if}
                        {/if}
                      </div>
                    {/if}
                  </div>
                </div>
              </div>
            {/each}
          </div>
        {:else}
          <div class="empty-panel-notice">
            <CheckCircle2 size={24} class="empty-icon text-emerald-400" />
            <p>Nenhum job aguardando retry no momento. Todos os jobs em fila estão saudáveis ou importando.</p>
          </div>
        {/if}
      </section>
      {/if}

      <!-- Jobs Pausados pela Staff -->
      {#if (currentTab === 'resumo' || currentTab === '') && (data.pausedJobs || []).length > 0}
        <section class="panel-card" style="margin-top: 24px; border-color: rgba(245, 158, 11, 0.3);">
          <div class="panel-header">
            <div>
              <div class="title-with-badge">
                <h2 class="panel-title">Jobs Pausados pela Staff</h2>
                <span class="badge-amber">{(data.pausedJobs || []).length} retidos</span>
              </div>
              <p class="panel-sub">Jobs paralisados voluntariamente pela Staff até que sejam explicitamente retomados</p>
            </div>
          </div>

          <div class="active-jobs-list">
            {#each (data.pausedJobs || []) as job (job.id)}
              <div class="active-job-card" style="border-left: 3px solid #fbbf24;">
                <div class="job-thumb">
                  {#if job.work?.cover_id}
                    <img onerror={coverFallback} src="/media/{job.work.cover_id}?size=thumb&v=3" alt="" width="38" height="52" loading="lazy" decoding="async" class="thumb-img" />
                  {:else}
                    <div class="thumb-placeholder">NOX</div>
                  {/if}
                </div>

                <div class="job-info">
                  <div class="job-line-top">
                    <strong class="job-work-title" title={job.work?.title || (job.payload as any)?.workTitle || 'Obra'}>
                      {job.work?.title || (job.payload as any)?.workTitle || 'Obra'}
                    </strong>
                    <span class="job-status-chip" style="background: rgba(245, 158, 11, 0.15); color: #fbbf24; border-color: rgba(245, 158, 11, 0.3);">
                      PAUSED_BY_STAFF
                    </span>
                  </div>

                  <div class="job-line-sub">
                    <span class="job-source-tag">{job.source}</span>
                    {#if job.chapter_sort_key}
                      <span class="job-chapter-num">Cap. {job.chapter_sort_key}</span>
                    {/if}
                    {#if job.pause_reason}
                      <span style="font-size: 11px; color: #94a3b8;">Motivo: {job.pause_reason}</span>
                    {/if}
                  </div>
                </div>

                <div class="job-actions-wrap" style="display: flex; align-items: center; gap: 8px;">
                  {#if LEGACY_QUEUE_CONTROLS}
                  <form method="POST" action="?/resumeJob" use:enhance={() => { activeMenuJobId = null; }}>
                    <input type="hidden" name="job_id" value={job.id} />
                    <button type="submit" class="btn-action-retry" style="background: rgba(16, 185, 129, 0.15); color: #34d399; border-color: rgba(16, 185, 129, 0.3);">
                      <Play size={12} />
                      <span>Retomar</span>
                    </button>
                  </form>
                  {/if}

                  <button
                    type="button"
                    class="btn-icon-dots"
                    onclick={(e) => toggleMenu(job.id, e)}
                    title="Menu de opções"
                    aria-label="Opções"
                  >
                    <MoreVertical size={16} />
                  </button>

                  {#if activeMenuJobId === job.id}
                    <div
                      class="job-dropdown-menu"
                      role="menu"
                      tabindex="-1"
                      onclick={(e) => e.stopPropagation()}
                      onkeydown={(e) => { if (e.key === 'Escape') activeMenuJobId = null; }}
                    >
                      <button
                        type="button"
                        class="dropdown-item"
                        onclick={() => { activeMenuJobId = null; selectedJobForDetails = job; }}
                      >
                        <Info size={13} class="icon-sky" />
                        <span>Ver detalhes</span>
                      </button>

                      {#if LEGACY_QUEUE_CONTROLS}
                      <form method="POST" action="?/resumeJob" use:enhance={() => { activeMenuJobId = null; }}>
                        <input type="hidden" name="job_id" value={job.id} />
                        <button type="submit" class="dropdown-item item-success">
                          <Play size={13} class="icon-emerald" />
                          <span>Retomar job</span>
                        </button>
                      </form>
                      {/if}

                      {#if LEGACY_QUEUE_CONTROLS}
                      <form method="POST" action="?/cancelJob" use:enhance={() => { activeMenuJobId = null; }}>
                        <input type="hidden" name="job_id" value={job.id} />
                        <button type="submit" class="dropdown-item item-danger">
                          <Ban size={13} class="icon-rose" />
                          <span>Cancelar job</span>
                        </button>
                      </form>
                      {/if}
                    </div>
                  {/if}
                </div>
              </div>
            {/each}
          </div>
        </section>
      {/if}

      <!-- 2. Prioridades da Staff -->
      {#if currentTab === 'resumo' || currentTab === '' || currentTab === 'prioridades'}
      <section class="panel-card" style="margin-top: 24px;">
        <div class="panel-header">
          <div>
            <div class="title-with-badge">
              <h2 class="panel-title">Prioridades da Staff</h2>
              <span class="badge-accent">{(data.staffRequests || []).length} registradas</span>
            </div>
            <p class="panel-sub">Obras com boost de prioridade manual atribuído por editores e administradores</p>
          </div>
        </div>

        {#if (data.staffRequests || []).length > 0}
          <div class="staff-requests-list">
            {#each (data.staffRequests || []) as req (req.id)}
              <div class="staff-request-row">
                <div class="req-work-thumb">
                  {#if req.works?.cover_id}
                    <img onerror={coverFallback} src="/media/{req.works.cover_id}?size=thumb&v=3" alt="" width="34" height="46" loading="lazy" decoding="async" class="thumb-img" />
                  {:else}
                    <div class="thumb-placeholder">NOX</div>
                  {/if}
                </div>

                <div class="req-main-meta">
                  <div class="req-header-line">
                    <strong class="req-work-title">{req.works?.title || 'Obra'}</strong>
                    <span class="req-status-pill status-{req.status.toLowerCase()}">{req.status}</span>
                    {#if req.cancel_reason}
                      <span class="req-cancel-reason-tag">
                        {req.cancel_reason === 'STAFF_CANCELLED' ? 'Cancelado pela Staff' : req.cancel_reason === 'REPLACED_BY_STAFF' ? 'Substituído pela Staff' : req.cancel_reason}
                      </span>
                    {/if}
                    {#if req.status === 'RETRYING' && req.last_error}
                      <span class="req-error-tag" title={req.last_error}>Retry: {req.last_error}</span>
                    {/if}
                  </div>
                  <div class="req-details-line">
                    <span class="req-operator">Solicitado por: <strong>{req.requester?.display_name || req.requester?.username || 'Staff'}</strong></span>
                    <span class="req-date">· {relativeTime(req.created_at)}</span>
                    <span class="req-boost-tag">Boost +{req.priority_boost}</span>
                  </div>
                  {#if req.reason}
                    <p class="req-reason">"{req.reason}"</p>
                  {/if}
                </div>

                {#if req.status === 'QUEUED'}
                  <form method="POST" action="?/cancel" use:enhance>
                    <input type="hidden" name="request_id" value={req.id} />
                    <button type="submit" class="btn-cancel-req" title="Cancelar priorização">
                      Cancelar
                    </button>
                  </form>
                {/if}
              </div>
            {/each}
          </div>
        {:else}
          <div class="empty-panel-notice">
            <p>Nenhuma priorização manual ativa no momento. Use o botão <strong>Priorizar Obra</strong> para acelerar uma série.</p>
          </div>
        {/if}
      </section>
      {/if}

      <!-- 3. STAGED / Barreira Canônica -->
      {#if currentTab === 'resumo' || currentTab === ''}
      <section class="panel-card" style="margin-top: 24px;">
        <div class="panel-header">
          <div>
            <div class="title-with-badge">
              <h2 class="panel-title">STAGED · Barreira Canônica</h2>
              {#if data.counts.staged > 0}
                <span class="badge-purple">{data.counts.staged} capítulos retidos</span>
              {/if}
            </div>
            <p class="panel-sub">
              Capítulos baixados e verificados aguardando publicação sequencial de seus predecessores
            </p>
          </div>
        </div>

        {#if (data.stagedChapters || []).length > 0}
          <div class="staged-chapters-list">
            {#each (data.stagedChapters || []) as staged (staged.id)}
              <div class="staged-row">
                <div class="staged-info">
                  <strong class="staged-work">{staged.works?.title || 'Obra'}</strong>
                  <span class="staged-ch">Capítulo {staged.chapter_sort_key}</span>
                  <span class="staged-source-chip">{staged.source}</span>
                </div>
                <div class="staged-barrier-tag">
                  <Shield size={12} />
                  <span>Aguardando antecessor</span>
                </div>
              </div>
            {/each}
          </div>
        {:else}
          <div class="empty-panel-notice">
            <p>Nenhum capítulo retido na Barreira Canônica. Todas as publicações estão em ordem contínua.</p>
          </div>
        {/if}
      </section>
      {/if}
    </div>

    <!-- Right Column: Próximos na Fila & Saúde das Fontes -->
    <div class="grid-secondary-col">
      <!-- 1. Próximos da Fila -->
      {#if currentTab === 'resumo' || currentTab === '' || currentTab === 'proximos-capitulos'}
      <section class="panel-card">
        <div class="panel-header">
          <div>
            <h2 class="panel-title">Próximos da Fila</h2>
            <p class="panel-sub">Na ordem em que o Importer escolhe: prioridade (P0, Staff, P1, P2) e horário previsto</p>
          </div>
        </div>

        {#if (data.queuedJobs || []).length > 0}
          <div class="queued-jobs-list">
            {#each (data.queuedJobs || []) as q (q.id)}
              <div class="queued-row">
                <div class="queued-meta">
                  <strong class="queued-title">{q.work?.title || (q.payload as any)?.workTitle || q.task_type}</strong>
                  <div class="queued-sub">
                    <span class="source-tag">{q.source}</span>
                    {#if q.chapter_sort_key}
                      <span class="ch-tag">Cap. {q.chapter_sort_key}</span>
                    {/if}
                    <span class="prio-tag" class:high={q.priority >= 100}>
                      {q.priority >= 1000 ? 'STAFF' : q.priority >= 100 ? 'P0 FRESH' : q.priority >= 90 ? 'P1 GAP' : q.priority >= 70 ? 'P1 BACKFILL' : q.priority >= 40 ? 'P2 NOVA' : q.priority >= 20 ? 'P3 DISCOVERY' : 'P:' + q.priority}
                    </span>
                  </div>
                </div>
                <span class="queued-badge">Aguardando</span>
              </div>
            {/each}
          </div>
        {:else}
          <p class="empty-simple-text">Fila de jobs vazia no momento.</p>
        {/if}
      </section>
      {/if}

      <!-- 2. Saúde das Fontes -->
      {#if currentTab === 'resumo' || currentTab === '' || currentTab === 'fontes'}
      <section class="panel-card" style="margin-top: 24px;">
        <div class="panel-header">
          <div>
            <h2 class="panel-title">Saúde das Fontes Operacionais</h2>
            <p class="panel-sub">
              Provedores:
              {#if data.sourcesQueryFailed}
                <span role="alert" style="color:#ef4444;font-weight:600;">Falha ao consultar as fontes — contagem indisponível</span>
              {:else if data.sourceHealthSummary}
                {@const h = data.sourceHealthSummary}
                <span style="color: #22c55e; font-weight: 600;">{h.operational} operacionais de {h.enabled} habilitadas</span>
                <span style="color: #64748b;">· {h.healthy} saudáveis · {h.degraded} degradadas{#if h.rateLimited > 0} · {h.rateLimited} com limite{/if}{#if h.broken > 0} · {h.broken} quebradas{/if}{#if h.cooldown > 0} · {h.cooldown} em cooldown{/if}{#if h.unmeasured > 0} · {h.unmeasured} sem medição{/if}</span>
              {:else}
                <span style="color: #22c55e; font-weight: 600;">{data.activeSourcesCount ?? 0} operacionais ativos</span>
              {/if}
              {#if (data.upstreamBlockedSourcesCount ?? 0) > 0}
                <span style="color: #64748b; margin: 0 4px;">•</span>
                <span style="color: #f59e0b;">{data.upstreamBlockedSourcesCount} pausadas por upstream ({data.counts?.blockedByUpstream ?? 0} jobs retidos no total)</span>
              {/if}
              {#if (data.excludedByPolicySourcesCount ?? 0) > 0}
                <span style="color: #64748b; margin: 0 4px;">•</span>
                <span style="color: #ef4444;">{data.excludedByPolicySourcesCount} excluídas por diretriz</span>
              {/if}
            </p>
          </div>
        </div>

        {#if data.providerBlockers && data.providerBlockers.length > 0}
          <div class="provider-blockers-container">
            {#each data.providerBlockers as blocker (blocker.sourceId)}
              <div class="provider-blocker-card">
                <div class="blocker-header">
                  <div class="blocker-title-line">
                    <AlertTriangle size={14} class="blocker-icon" />
                    <strong class="blocker-name">{blocker.sourceName}</strong>
                    <span class="blocker-badge">UPSTREAM BLOCKED</span>
                  </div>
                  <span class="blocker-jobs-tag {blocker.affectedJobsCount === 0 ? 'tag-zero' : ''}">
                    {blocker.affectedJobsCount === 0 ? '0 jobs retidos' : `${blocker.affectedJobsCount} ${blocker.affectedJobsCount === 1 ? 'job retido' : 'jobs retidos'}`}
                  </span>
                </div>
                <p class="blocker-lead-text">
                  Cloudflare bloqueia o ambiente atual do Importer (DIScloud / OVH ASN 16276).
                </p>
                <div class="blocker-env-grid">
                  <span class="env-pill env-local">Local/Mihon: HTTP {blocker.localStatus} (funcional)</span>
                  <span class="env-pill env-discloud">DIScloud: HTTP {blocker.remoteStatus} (bloqueado)</span>
                </div>
              </div>
            {/each}
          </div>
        {/if}

        {#if currentTab === 'fontes'}
          <!-- M12: full list (enabled and disabled), filters, details and per-source retry -->
          <ImporterSourcesPanel />
        {:else}
        <div class="sources-list">
          {#each (data.operationalSources || data.sources) as src (src.id)}
            <div class="source-card {src.status === 'DEGRADED' ? 'source-card-degraded' : ''}">
              <div class="source-top">
                <div class="source-ident-col" style="display: flex; flex-direction: column; gap: 2px;">
                  <strong class="source-name">{src.name}</strong>
                  {#if src.base_url}
                    <span class="source-domain-tag" style="font-size: 0.68rem; color: #a1a1aa; font-family: monospace;">
                      {src.base_url.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '')}
                    </span>
                  {/if}
                </div>
                <span class="source-status-tag status-{src.status.toLowerCase()}">
                  {src.status.replace('_', ' ')}
                </span>
                {#if src.health_state && src.health_state !== src.status}
                  <span class="source-status-tag status-{src.health_state.toLowerCase()}">{src.health_state}</span>
                {/if}
              </div>
              <div class="source-details">
                <span class="source-rate">Taxa: {src.rate_limit_per_second} req/s</span>
                <span class="source-sync">Ciclo: {src.sync_interval_minutes}m</span>
              </div>
              {#if src.last_sync_at}
                <div class="source-time">
                  <Clock size={11} />
                  <span>Último sync {relativeTime(src.last_sync_at)}</span>
                </div>
              {/if}
            </div>
          {/each}
        </div>

        {/if}

        {#if data.cooldownSources?.length && currentTab !== 'fontes'}
          <div class="policy-group" style="margin-top: 16px;">
            <h4 style="font-size: 0.8rem; color: #fbbf24; margin-bottom: 8px; display: flex; align-items: center; gap: 6px; font-weight: 600;">
              <Clock size={13} />
              Em cooldown ({data.cooldownSources.length})
            </h4>
            <div style="display: flex; flex-direction: column; gap: 6px;">
              {#each data.cooldownSources as s (s.id)}
                <div style="background: rgba(245, 158, 11, 0.06); border: 1px solid rgba(245, 158, 11, 0.2); border-radius: 6px; padding: 6px 10px; font-size: 0.75rem; display: flex; justify-content: space-between; align-items: center;">
                  <strong style="color: #f3f4f6;">{s.name}</strong>
                  <span style="font-size: 0.7rem; color: #94a3b8; font-family: monospace;">{s.cooldown_until ? `Próxima tentativa ${new Date(s.cooldown_until).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}` : 'Sem horário de retorno'}</span>
                </div>
              {/each}
            </div>
          </div>
        {/if}

        {#if (data.upstreamBlockedSources && data.upstreamBlockedSources.length > 0) || (data.excludedByPolicySources && data.excludedByPolicySources.length > 0)}
          <div class="policy-sources-wrapper" style="margin-top: 20px; border-top: 1px solid rgba(255,255,255,0.08); padding-top: 16px;">
            <div style="display: flex; gap: 16px; flex-wrap: wrap;">
              {#if data.upstreamBlockedSources && data.upstreamBlockedSources.length > 0}
                <div class="policy-group" style="flex: 1; min-width: min(280px, 100%);">
                  <h4 style="font-size: 0.8rem; color: #f59e0b; margin-bottom: 8px; display: flex; align-items: center; gap: 6px; font-weight: 600;">
                    <AlertTriangle size={13} />
                    Fontes Bloqueadas Upstream ({data.upstreamBlockedSources.length})
                  </h4>
                  <div style="display: flex; flex-direction: column; gap: 6px;">
                    {#each data.upstreamBlockedSources as s}
                      <div style="background: rgba(245, 158, 11, 0.06); border: 1px solid rgba(245, 158, 11, 0.2); border-radius: 6px; padding: 6px 10px; font-size: 0.75rem; display: flex; justify-content: space-between; align-items: center;">
                        <div>
                          <strong style="color: #f3f4f6;">{s.name}</strong>
                          <span style="opacity: 0.6; margin-left: 6px; font-family: monospace;">{s.base_url?.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '')}</span>
                        </div>
                        <div style="display: flex; align-items: center; gap: 8px;">
                          <span style="font-size: 0.7rem; color: #94a3b8; font-family: monospace;">
                            {(s.blockedJobsCount ?? 0) === 0 ? '0 jobs retidos' : `${s.blockedJobsCount} ${(s.blockedJobsCount === 1) ? 'job retido' : 'jobs retidos'}`}
                          </span>
                          <span style="color: #f59e0b; font-size: 0.68rem; font-weight: 700; letter-spacing: 0.5px;">BLOCKED</span>
                        </div>
                      </div>
                    {/each}
                  </div>
                </div>
              {/if}

              {#if data.excludedByPolicySources && data.excludedByPolicySources.length > 0}
                <div class="policy-group" style="flex: 1; min-width: min(280px, 100%);">
                  <h4 style="font-size: 0.8rem; color: #ef4444; margin-bottom: 8px; display: flex; align-items: center; gap: 6px; font-weight: 600;">
                    <Shield size={13} />
                    Fontes Excluídas por Diretriz do Projeto ({data.excludedByPolicySources.length})
                  </h4>
                  <div style="display: flex; flex-direction: column; gap: 6px;">
                    {#each data.excludedByPolicySources as s}
                      <div style="background: rgba(239, 68, 68, 0.06); border: 1px solid rgba(239, 68, 68, 0.2); border-radius: 6px; padding: 6px 10px; font-size: 0.75rem; display: flex; justify-content: space-between; align-items: center;">
                        <div>
                          <strong style="color: #f3f4f6;">{s.name}</strong>
                          <span style="opacity: 0.6; margin-left: 6px; font-family: monospace;">{s.base_url?.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '')}</span>
                        </div>
                        <span style="color: #ef4444; font-size: 0.68rem; font-weight: 700; letter-spacing: 0.5px;">EXCLUDED</span>
                      </div>
                    {/each}
                  </div>
                </div>
              {/if}
            </div>
          </div>
        {/if}
      </section>
      {/if}

      <!-- 3. Diagnóstico Avançado & Falhas Recentes -->
      {#if currentTab === 'resumo' || currentTab === '' || currentTab === 'atividade' || currentTab === 'erros'}
      <section class="panel-card" style="margin-top: 24px;">
        <details class="diagnosis-accordion">
          <summary class="diagnosis-summary">
            <div class="diag-header-wrap">
              <Activity size={16} />
              <h2 class="panel-title-inline">Diagnóstico Avançado & Falhas</h2>
            </div>
            {#if data.counts.failed1h == null}
              <span class="badge-red-mini">Contagem de falhas indisponível</span>
            {:else if data.counts.failed1h > 0}
              <span class="badge-red-mini">{data.counts.failed1h} bloqueadas na última hora</span>
            {:else}
              <span class="badge-green-mini">Sem bloqueios na última hora</span>
            {/if}
          </summary>

          <div class="diagnosis-body">
            <!-- Telemetry Stats -->
            {#if data.telemetry}
              <div class="diag-meta-grid">
                <div class="diag-stat">
                  <span class="diag-label">Heap Usado</span>
                  <strong class="diag-val">{data.telemetry.heap_used_mb != null ? `${data.telemetry.heap_used_mb} MB / ${data.telemetry.heap_total_mb ?? '?'} MB` : 'não reportado'}</strong>
                </div>
                <div class="diag-stat">
                  <span class="diag-label">Array Buffers</span>
                  <strong class="diag-val">{data.telemetry.array_buffers_mb} MB</strong>
                </div>
                <div class="diag-stat">
                  <span class="diag-label">Ação do Ciclo</span>
                  <strong class="diag-val">{data.telemetry.cycle_action}</strong>
                </div>
                <div class="diag-stat">
                  <span class="diag-label">Jobs Ativos</span>
                  <strong class="diag-val">{data.telemetry.active_jobs}</strong>
                </div>
              </div>
            {/if}

            <!-- Recent Failures List -->
            {#if data.recentFailures?.length > 0}
              <h4 class="diag-sub-heading">Últimas Falhas Registradas</h4>
              <div class="recent-failures-list">
                {#each data.recentFailures as fail (fail.id)}
                  <div class="recent-failure-item">
                    <div class="fail-top">
                      <span class="fail-source">{fail.source}</span>
                      {#if fail.chapter_sort_key}
                        <span class="fail-ch">Cap. {fail.chapter_sort_key}</span>
                      {/if}
                      <span class="fail-time">{relativeTime(fail.updated_at)}</span>
                    </div>
                    {#if fail.last_error}
                      <code class="fail-err-msg">{fail.last_error}</code>
                    {/if}
                  </div>
                {/each}
              </div>
            {:else}
              <p class="diag-empty">Nenhuma falha recente registrada no sistema.</p>
            {/if}

            <!-- Staff Audit Log -->
            {#if data.recentAudit?.length > 0}
              <h4 class="diag-sub-heading" style="margin-top: 24px;">Auditoria de Intervenções da Staff</h4>
              <div class="recent-failures-list">
                {#each data.recentAudit as audit (audit.id)}
                  <div class="recent-failure-item" style="border-left-color: #38bdf8;">
                    <div class="fail-top">
                      <span class="fail-source" style="background: rgba(56, 189, 248, 0.15); color: #38bdf8;">{audit.action}</span>
                      <span class="fail-ch">{audit.target_type} {audit.target_id.slice(0, 8)}...</span>
                      <span class="fail-time">
                        {audit.actor?.display_name || audit.actor?.username || 'Staff'} · {relativeTime(audit.created_at)}
                      </span>
                    </div>
                    {#if audit.reason}
                      <code class="fail-err-msg" style="color: #94a3b8;">Motivo: {audit.reason} ({audit.old_state || 'N/A'} &rarr; {audit.new_state})</code>
                    {/if}
                  </div>
                {/each}
              </div>
            {/if}
          </div>
        </details>
      </section>
      {/if}
    </div>
  </div>
  {/if}
</div>

<!-- Modal: Detalhes e Diagnóstico do Job -->
{#if selectedJobForDetails}
  <div
    class="modal-backdrop"
    role="dialog"
    aria-modal="true"
    tabindex="-1"
    onclick={() => (selectedJobForDetails = null)}
    onkeydown={(e) => { if (e.key === 'Escape') selectedJobForDetails = null; }}
  >
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div
      class="modal-card modal-card-lg"
      role="document"
      onclick={(e) => e.stopPropagation()}
    >
      <div class="modal-header">
        <div class="modal-title-wrap">
          <Info size={18} class="flame-icon" />
          <div>
            <h3 class="modal-title">
              {selectedJobForDetails.work?.title || (selectedJobForDetails.payload as any)?.workTitle || 'Detalhes do Job'}
            </h3>
            <p class="modal-sub">
              Fonte: <strong>{selectedJobForDetails.source.toUpperCase()}</strong> · Capítulo {selectedJobForDetails.chapter_sort_key || (selectedJobForDetails.payload as any)?.chapterNumber || '—'}
            </p>
          </div>
        </div>
        <button
          type="button"
          class="modal-close-btn"
          onclick={() => (selectedJobForDetails = null)}
        >
          <X size={18} />
        </button>
      </div>

      <div class="diagnostic-body">
        <!-- Operational Status Box -->
        <div class="diagnostic-status-box status-{selectedJobForDetails.status.toLowerCase()}">
          {#if selectedJobForDetails.status === 'IMPORTING'}
            <div class="diag-status-header">
              <div class="live-dot"></div>
              <strong class="diag-status-title">IMPORTANDO NORMALMENTE</strong>
              <span class="diag-status-badge-ok">Worker Concorrente Ativo</span>
            </div>

            {#if selectedJobForDetails.last_recovered_error}
              <div class="diag-incident-box recovered">
                <div class="incident-box-head">
                  <CheckCircle2 size={15} class="text-emerald-400" />
                  <strong>Incidente Anterior Recuperado</strong>
                </div>
                <div class="incident-meta-row">
                  <span>Recuperado em: <strong>{selectedJobForDetails.recovered_at ? new Date(selectedJobForDetails.recovered_at).toLocaleString() : 'Recentemente'}</strong></span>
                </div>
                <div class="incident-pre-wrap">
                  {selectedJobForDetails.last_recovered_error}
                </div>
              </div>
            {/if}
          {:else if selectedJobForDetails.status === 'RETRY'}
            <div class="diag-status-header">
              <Clock size={16} class="text-amber-400" />
              <strong class="diag-status-title">AGUARDANDO RETRY</strong>
              <span class="diag-status-badge-retry">{formatAttempts(selectedJobForDetails.attempts)}</span>
            </div>

            <div class="diag-retry-countdown-line">
              Próxima tentativa em: <strong>{formatCountdown(selectedJobForDetails.next_run_at)}</strong>
              ({selectedJobForDetails.next_run_at ? new Date(selectedJobForDetails.next_run_at).toLocaleString() : 'em instantes'})
            </div>

            {#if selectedJobForDetails.last_error}
              <div class="diag-incident-box active-error">
                <div class="incident-box-head">
                  <AlertTriangle size={15} class="text-rose-400" />
                  <strong>Erro Ativo do Incidente</strong>
                </div>
                <div class="incident-pre-wrap">
                  {selectedJobForDetails.last_error}
                </div>
              </div>
            {/if}
          {/if}
        </div>

        <!-- Telemetry Attributes Grid -->
        <div class="diag-attributes-grid">
          <div class="diag-attr">
            <span class="attr-label">Job ID</span>
            <code class="attr-code">{selectedJobForDetails.id}</code>
          </div>
          <div class="diag-attr">
            <span class="attr-label">Prioridade</span>
            <span class="attr-val font-semibold">{selectedJobForDetails.priority}</span>
          </div>
          <div class="diag-attr">
            <span class="attr-label">Worker / Locked By</span>
            <span class="attr-val">{selectedJobForDetails.locked_by || 'Aguardando worker'}</span>
          </div>
          <div class="diag-attr">
            <span class="attr-label">Lease Expira Em</span>
            <span class="attr-val">{selectedJobForDetails.lease_expires_at ? new Date(selectedJobForDetails.lease_expires_at).toLocaleTimeString() : 'N/A'}</span>
          </div>
          <div class="diag-attr">
            <span class="attr-label">Progresso Atual</span>
            <span class="attr-val">
              {selectedJobForDetails.progress_current || 0} / {selectedJobForDetails.progress_total || 0} páginas ({selectedJobForDetails.progress_stage || 'N/A'})
            </span>
          </div>
          <div class="diag-attr">
            <span class="attr-label">Tentativas Totais</span>
            <span class="attr-val font-semibold">{formatAttempts(selectedJobForDetails.attempts)}</span>
          </div>
        </div>

        <!-- Payload JSON -->
        <div class="diag-payload-wrap">
          <span class="attr-label">Payload Completo do Job</span>
          <pre class="payload-json-pre">{JSON.stringify(selectedJobForDetails.payload, null, 2)}</pre>
        </div>
      </div>

      <!-- Modal Actions -->
      <div class="modal-actions">
        {#if selectedJobForDetails.status === 'RETRY'}
          {#if LEGACY_QUEUE_CONTROLS}
          <form method="POST" action="?/retryJob" use:enhance={() => { selectedJobForDetails = null; }}>
            <input type="hidden" name="job_id" value={selectedJobForDetails.id} />
            <button type="submit" class="btn-modal-submit">
              <RotateCw size={14} />
              <span>Retry Agora</span>
            </button>
          </form>
          {/if}
        {/if}

        {#if selectedJobForDetails.status === 'PAUSED_BY_STAFF'}
          {#if LEGACY_QUEUE_CONTROLS}
          <form method="POST" action="?/resumeJob" use:enhance={() => { selectedJobForDetails = null; }}>
            <input type="hidden" name="job_id" value={selectedJobForDetails.id} />
            <button type="submit" class="btn-modal-submit">
              <Play size={14} />
              <span>Retomar Job</span>
            </button>
          </form>
          {/if}
        {:else}
          {#if LEGACY_QUEUE_CONTROLS}
          <form method="POST" action="?/pauseJob" use:enhance={() => { selectedJobForDetails = null; }}>
            <input type="hidden" name="job_id" value={selectedJobForDetails.id} />
            <button type="submit" class="btn-modal-cancel">
              <Pause size={14} />
              <span>Pausar (Staff)</span>
            </button>
          </form>
          {/if}
        {/if}

        {#if LEGACY_QUEUE_CONTROLS}
        <form method="POST" action="?/postponeJob" use:enhance={() => { selectedJobForDetails = null; }}>
          <input type="hidden" name="job_id" value={selectedJobForDetails.id} />
          <input type="hidden" name="hours" value="6" />
          <button type="submit" class="btn-modal-cancel">
            <Clock size={14} />
            <span>Adiar (+6h)</span>
          </button>
        </form>
        {/if}

        {#if LEGACY_QUEUE_CONTROLS}
        <form method="POST" action="?/cancelJob" use:enhance={() => { selectedJobForDetails = null; }}>
          <input type="hidden" name="job_id" value={selectedJobForDetails.id} />
          <button type="submit" class="btn-modal-danger">
            <Ban size={14} />
            <span>Cancelar Job</span>
          </button>
        </form>
        {/if}

        <button
          type="button"
          class="btn-modal-cancel"
          onclick={() => (selectedJobForDetails = null)}
        >
          Fechar
        </button>
      </div>
    </div>
  </div>
{/if}

<!-- Modal: Priorizar Obra Manualmente -->
{#if showPrioritizeModal}
  <div
    class="modal-backdrop"
    role="dialog"
    aria-modal="true"
    tabindex="-1"
    onclick={() => (showPrioritizeModal = false)}
    onkeydown={(e) => { if (e.key === 'Escape') showPrioritizeModal = false; }}
  >
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div
      class="modal-card"
      role="document"
      onclick={(e) => e.stopPropagation()}
    >
      <div class="modal-header">
        <div class="modal-title-wrap">
          <Flame size={18} class="flame-icon" />
          <h3 class="modal-title">Priorizar Obra no Importer</h3>
        </div>
        <button
          type="button"
          class="modal-close-btn"
          onclick={() => (showPrioritizeModal = false)}
        >
          <X size={18} />
        </button>
      </div>

      <p class="modal-desc">
        A obra selecionada receberá prioridade operacional Staff (P: 85), ultrapassando a fila de rotina sem quebrar a Barreira Canônica.
      </p>

      <form method="POST" action="?/prioritize" use:enhance={() => {
        submitting = true;
        return async ({ update }) => {
          submitting = false;
          showPrioritizeModal = false;
          await update();
        };
      }}>
        <div class="modal-field">
          <label for="work-select" class="field-label">Selecione a Obra</label>
          <select
            id="work-select"
            name="work_id"
            class="field-select"
            required
            bind:value={selectedWorkId}
          >
            <option value="" disabled selected>Escolha uma obra do catálogo...</option>
            {#each data.catalogWorks as w (w.id)}
              <option value={w.id}>{w.title}</option>
            {/each}
          </select>
        </div>

        <div class="modal-field">
          <label for="reason-input" class="field-label">Motivo da priorização (opcional)</label>
          <input
            id="reason-input"
            name="reason"
            type="text"
            class="field-input"
            placeholder="Ex: Novo arco lançado, pedido de assinante, etc."
            bind:value={reasonText}
            maxlength="150"
          />
        </div>

        <div class="modal-actions">
          <button
            type="button"
            class="btn-modal-cancel"
            onclick={() => (showPrioritizeModal = false)}
          >
            Cancelar
          </button>
          <button
            type="submit"
            class="btn-modal-submit"
            disabled={!selectedWorkId || submitting}
          >
            {#if submitting}
              <span>Priorizando…</span>
            {:else}
              <Flame size={14} />
              <span>Priorizar Imediatamente</span>
            {/if}
          </button>
        </div>
      </form>
    </div>
  </div>
{/if}

<!-- Modal: Conflito de Prioridade Absoluta -->
{#if form?.conflict && showConflictModal}
  <div
    class="modal-backdrop"
    role="dialog"
    aria-modal="true"
    tabindex="-1"
    onclick={() => (showConflictModal = false)}
    onkeydown={(e) => { if (e.key === 'Escape') showConflictModal = false; }}
  >
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div
      class="modal-card conflict-card"
      role="document"
      onclick={(e) => e.stopPropagation()}
    >
      <div class="modal-header">
        <div class="modal-title-wrap">
          <AlertTriangle size={20} class="conflict-alert-icon" />
          <h3 class="modal-title">Substituir Prioridade Absoluta?</h3>
        </div>
        <button
          type="button"
          class="modal-close-btn"
          onclick={() => (showConflictModal = false)}
        >
          <X size={18} />
        </button>
      </div>

      <p class="modal-desc">
        Já existe uma prioridade absoluta ativa: <strong>{form.activeWorkTitle}</strong>.
      </p>

      <p class="conflict-prompt">
        Deseja substituir a prioridade atual por esta nova obra?
      </p>

      <div class="modal-actions">
        <button
          type="button"
          class="btn-modal-cancel"
          onclick={() => (showConflictModal = false)}
        >
          Não
        </button>
        <form method="POST" action="?/prioritize" use:enhance={() => {
          submitting = true;
          return async ({ update }) => {
            submitting = false;
            showConflictModal = false;
            await update();
          };
        }}>
          <input type="hidden" name="work_id" value={form.workId} />
          <input type="hidden" name="force_replace" value="true" />
          <button
            type="submit"
            class="btn-modal-submit replace-btn"
            disabled={submitting}
          >
            {#if submitting}
              <span>Substituindo…</span>
            {:else}
              <Flame size={14} />
              <span>Substituir prioridade</span>
            {/if}
          </button>
        </form>
      </div>
    </div>
  </div>
{/if}

<!-- Modal: Confirmação de Cancelamento de Prioridade Absoluta -->
{#if showCancelConfirmModal && data.activeFocus}
  <div
    class="modal-backdrop"
    role="dialog"
    aria-modal="true"
    tabindex="-1"
    onclick={() => (showCancelConfirmModal = false)}
    onkeydown={(e) => { if (e.key === 'Escape') showCancelConfirmModal = false; }}
  >
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div
      class="modal-card cancel-confirm-card"
      role="document"
      onclick={(e) => e.stopPropagation()}
    >
      <div class="modal-header">
        <div class="modal-title-wrap">
          <AlertTriangle size={20} class="cancel-alert-icon" />
          <h3 class="modal-title">Cancelar prioridade?</h3>
        </div>
        <button
          type="button"
          class="modal-close-btn"
          onclick={() => (showCancelConfirmModal = false)}
        >
          <X size={18} />
        </button>
      </div>

      <p class="modal-desc">
        A obra <strong>{data.activeFocus.works?.title || 'atual'}</strong> deixará de receber prioridade absoluta e o Importer retomará a fila normal.
      </p>

      <div class="modal-actions">
        <button
          type="button"
          class="btn-modal-cancel"
          onclick={() => (showCancelConfirmModal = false)}
        >
          Voltar
        </button>
        <form method="POST" action="?/cancel" use:enhance={() => {
          submitting = true;
          return async ({ update }) => {
            submitting = false;
            showCancelConfirmModal = false;
            await update();
          };
        }}>
          <input type="hidden" name="request_id" value={data.activeFocus.id} />
          <button
            type="submit"
            class="btn-modal-danger"
            disabled={submitting}
          >
            {#if submitting}
              <span>Cancelando…</span>
            {:else}
              <X size={14} />
              <span>Cancelar prioridade</span>
            {/if}
          </button>
        </form>
      </div>
    </div>
  </div>
{/if}

<!-- Modal: Manifesto Canônico Multi-Fonte -->
{#if showManifestModal && selectedManifestWork}
  <div
    class="modal-backdrop"
    role="dialog"
    aria-modal="true"
    tabindex="-1"
    onclick={() => (showManifestModal = false)}
    onkeydown={(e) => {
      if (e.key === 'Escape') showManifestModal = false;
    }}
  >
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div
      class="modal-card manifest-modal-card"
      role="document"
      onclick={(e) => e.stopPropagation()}
    >
      <div class="modal-header">
        <div class="manifest-modal-title-wrap">
          <div class="manifest-icon-badge">
            <FileText size={20} class="text-crimson" />
          </div>
          <div>
            <h3 class="modal-title">{selectedManifestWork.work?.title || 'Manifesto Canônico'}</h3>
            <p class="manifest-sub-text">
              Manifesto unificado de capítulos e proveniência multi-fonte (Zero duplicações na plataforma)
            </p>
          </div>
        </div>
        <button type="button" class="btn-modal-close" onclick={() => (showManifestModal = false)}>
          <X size={18} />
        </button>
      </div>

      <div class="manifest-modal-body">
        <div class="manifest-summary-strip">
          <div class="manifest-kpi">
            <span class="kpi-title">Capítulos Conhecidos:</span>
            <strong class="kpi-num">{selectedManifestWork.total_known_chapters || 0}</strong>
          </div>
          <div class="manifest-kpi">
            <span class="kpi-title">Importados:</span>
            <strong class="kpi-num text-emerald">{selectedManifestWork.total_imported_chapters || 0}</strong>
          </div>
          <div class="manifest-kpi">
            <span class="kpi-title">Status da Obra:</span>
            <span class="health-status-badge status-{selectedManifestWork.health_status?.toLowerCase()}">
              {selectedManifestWork.health_status}
            </span>
          </div>
          {#if selectedManifestWork.missing_start}
            <div class="manifest-kpi alert">
              <AlertTriangle size={13} class="text-amber" />
              <span class="text-amber">Falta início (1..{selectedManifestWork.first_chapter_number - 1})</span>
            </div>
          {/if}
        </div>

        {#if manifestLoading}
          <div class="manifest-loading-box">
            <RotateCw size={28} class="animate-spin text-crimson" />
            <p>Carregando manifesto canônico da obra...</p>
          </div>
        {:else if manifestChapters.length > 0}
          <div class="manifest-table-wrap">
            <table class="manifest-table">
              <thead>
                <tr>
                  <th>Capítulo</th>
                  <th>Status Canônico</th>
                  <th>Fonte Primária</th>
                  <th>Fontes Disponíveis (Fallback)</th>
                  <th>Páginas</th>
                  <th>Verificado</th>
                </tr>
              </thead>
              <tbody>
                {#each manifestChapters as ch}
                  <tr class="manifest-row status-{ch.status?.toLowerCase()}">
                    <td class="td-ch-num">
                      <strong>Cap. {ch.chapter_sort_key ?? ch.chapter_number}</strong>
                    </td>
                    <td class="td-ch-status">
                      <span class="ch-badge ch-{ch.status?.toLowerCase()}">
                        {#if ch.status === 'PUBLISHED'}
                          <CheckCircle2 size={12} />
                          PUBLISHED
                        {:else if ch.status === 'STAGED'}
                          <Clock size={12} />
                          STAGED
                        {:else if ch.status === 'QUEUED'}
                          <RotateCw size={12} class="animate-spin-slow" />
                          QUEUED
                        {:else if ch.status === 'UNRESOLVED_GAP'}
                          <AlertOctagon size={12} />
                          UNRESOLVED GAP
                        {:else}
                          {ch.status}
                        {/if}
                      </span>
                    </td>
                    <td class="td-ch-source">
                      {#if ch.selected_source}
                        <span class="source-tag source-{ch.selected_source}">
                          {ch.selected_source}
                        </span>
                      {:else}
                        <span class="source-none">—</span>
                      {/if}
                    </td>
                    <td class="td-ch-fallbacks">
                      <div class="fallback-sources-list">
                        {#if Array.isArray(ch.available_sources) && ch.available_sources.length > 0}
                          {#each ch.available_sources as s}
                            <span class="fallback-tag" class:is-selected={s.source === ch.selected_source}>
                              {s.source} ({s.page_count || '?'}p)
                            </span>
                          {/each}
                        {:else}
                          <span class="fallback-empty">Nenhum</span>
                        {/if}
                      </div>
                    </td>
                    <td class="td-ch-pages">
                      {ch.page_count > 0 ? ch.page_count + ' páginas' : '—'}
                    </td>
                    <td class="td-ch-time">
                      {ch.last_checked_at ? relativeTime(ch.last_checked_at) : '—'}
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {:else}
          <div class="manifest-empty-box">
            <FileText size={32} class="text-zinc-500" />
            <p>Nenhum capítulo cadastrado no manifesto desta obra ainda.</p>
            <p class="sub">Execute uma reconciliação para descobrir todos os capítulos nas fontes cadastradas.</p>
          </div>
        {/if}
      </div>

      <div class="modal-footer">
        <button type="button" class="btn-cancel" onclick={() => (showManifestModal = false)}>
          Fechar
        </button>
      </div>
    </div>
  </div>
{/if}

<style>
  /* Importer Subtabs Navigation */
  .importer-tabs-nav {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    margin-bottom: 24px;
    padding-bottom: 12px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    overflow: visible;
  }

  .importer-tab-link {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 8px 14px;
    border-radius: 9px;
    background: rgba(255, 255, 255, 0.025);
    border: 1px solid rgba(255, 255, 255, 0.06);
    color: #94a3b8;
    font-size: 13px;
    font-weight: 600;
    font-family: inherit;
    text-decoration: none;
    cursor: pointer;
    transition: all 0.15s ease;
    white-space: nowrap;
  }

  .importer-tab-link:hover {
    color: #f1f5f9;
    background: rgba(255, 255, 255, 0.05);
    border-color: rgba(255, 255, 255, 0.12);
  }

  .importer-tab-link.active {
    color: #dfc28d;
    background: rgba(223, 194, 141, 0.12);
    border-color: rgba(223, 194, 141, 0.35);
    font-weight: 700;
  }

  .importer-tab-link:focus-visible,
  .btn-refresh:focus-visible {
    outline: 2px solid #dfc28d;
    outline-offset: 2px;
  }

  .tab-badge {
    padding: 1px 6px;
    border-radius: 999px;
    font-size: 10px;
    font-weight: 750;
  }
  .tab-badge.warning { background: rgba(245, 158, 11, 0.2); color: #fbbf24; border: 1px solid rgba(245, 158, 11, 0.3); }
  .tab-badge.rate { background: rgba(56, 189, 248, 0.2); color: #38bdf8; border: 1px solid rgba(56, 189, 248, 0.3); font-family: monospace; }
  .tab-badge.gold { background: rgba(223, 194, 141, 0.2); color: #dfc28d; border: 1px solid rgba(223, 194, 141, 0.35); }
  .tab-badge.neutral { background: rgba(255, 255, 255, 0.08); color: #cbd5e1; }
  .tab-badge.alert { background: rgba(239, 68, 68, 0.2); color: #f87171; border: 1px solid rgba(239, 68, 68, 0.35); }

  /* Single Column Mode for Focused Tabs */
  .importer-grid.single-col {
    grid-template-columns: minmax(0, 1fr);
  }
  .importer-grid.single-col .grid-primary-col,
  .importer-grid.single-col .grid-secondary-col {
    display: contents;
  }

  /* Dedicated Cap/min View */
  .cap-min-view {
    display: flex;
    flex-direction: column;
    gap: 24px;
    margin-bottom: 24px;
  }

  .cap-kpis-grid {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 16px;
  }

  @media (max-width: 1024px) {
    .cap-kpis-grid {
      grid-template-columns: repeat(2, 1fr);
    }
  }

  @media (max-width: 640px) {
    /* One swipeable row: the old 2-column grid pushed content ~260px down (B-019). */
    .importer-tabs-nav {
      flex-wrap: nowrap;
      overflow-x: auto;
      scroll-snap-type: x proximity;
      scrollbar-width: none;
      gap: 8px;
      margin: 0 -12px 20px;
      padding: 0 12px 10px;
    }
    .importer-tabs-nav::-webkit-scrollbar { display: none; }

    .importer-tab-link {
      flex: 0 0 auto;
      min-height: 44px;
      padding: 8px 12px;
      white-space: nowrap;
      scroll-snap-align: start;
    }

    .importer-tab-link :global(svg) {
      flex: 0 0 auto;
    }

    .importer-tab-link .tab-badge {
      margin-left: auto;
      flex: 0 0 auto;
    }

    .cap-kpis-grid {
      grid-template-columns: 1fr;
    }
  }

  .cap-kpi-card {
    padding: 18px;
    border-radius: 12px;
    background: rgba(18, 22, 34, 0.7);
    border: 1px solid rgba(255, 255, 255, 0.08);
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .cap-kpi-card.highlight-rate {
    border-color: rgba(56, 189, 248, 0.35);
    background: linear-gradient(135deg, rgba(56, 189, 248, 0.08) 0%, rgba(18, 22, 34, 0.8) 100%);
  }

  .cap-kpi-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }

  .cap-kpi-label {
    font-size: 11px;
    font-weight: 750;
    letter-spacing: 0.05em;
    color: #94a3b8;
  }

  .cap-kpi-val-row {
    display: flex;
    align-items: baseline;
    gap: 6px;
  }

  .cap-kpi-number {
    font-size: 2rem;
    font-weight: 850;
    color: #ffffff;
    line-height: 1;
    font-family: monospace;
  }

  .cap-kpi-unit {
    font-size: 12px;
    color: #94a3b8;
    font-weight: 600;
  }

  .cap-kpi-details {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 11.5px;
    color: #cbd5e1;
    flex-wrap: wrap;
  }

  .detail-fresh {
    color: #dfc28d;
  }
  .detail-pipeline {
    color: #a78bfa;
  }
  .detail-sep {
    color: #475569;
  }
  .detail-reason {
    font-size: 11px;
    color: #94a3b8;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .capacity-status-pill {
    padding: 2px 8px;
    border-radius: 6px;
    font-size: 10.5px;
    font-weight: 750;
    font-family: monospace;
  }
  .capacity-status-pill.status-running_stable { background: rgba(34, 197, 94, 0.15); color: #4ade80; border: 1px solid rgba(34, 197, 94, 0.3); }
  .capacity-status-pill.status-recovery { background: rgba(56, 189, 248, 0.15); color: #38bdf8; border: 1px solid rgba(56, 189, 248, 0.3); }
  .capacity-status-pill.status-throttled { background: rgba(245, 158, 11, 0.15); color: #fbbf24; border: 1px solid rgba(245, 158, 11, 0.3); }
  .capacity-status-pill.status-survival { background: rgba(168, 85, 247, 0.15); color: #c084fc; border: 1px solid rgba(168, 85, 247, 0.3); }
  .capacity-status-pill.status-manual_stop { background: rgba(239, 68, 68, 0.15); color: #f87171; border: 1px solid rgba(239, 68, 68, 0.3); }
  .capacity-status-pill.status-auto_emergency_pause { background: rgba(244, 63, 94, 0.2); color: #fb7185; border: 1px solid rgba(244, 63, 94, 0.4); }
  .capacity-status-pill.status-ceiling_reached { background: rgba(56, 189, 248, 0.15); color: #38bdf8; border: 1px solid rgba(56, 189, 248, 0.3); }
  .capacity-status-pill.status-throughput_constrained { background: rgba(245, 158, 11, 0.15); color: #fbbf24; border: 1px solid rgba(245, 158, 11, 0.3); }

  /* Auto-Emergency Pause Alert Banner */
  .emergency-pause-alert {
    display: flex;
    align-items: flex-start;
    gap: 14px;
    padding: 16px 20px;
    background: rgba(244, 63, 94, 0.12);
    border: 1px solid rgba(244, 63, 94, 0.4);
    border-radius: 12px;
    margin-bottom: 4px;
  }
  .emergency-pause-content {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .emergency-pause-title {
    font-size: 13px;
    font-weight: 800;
    color: #fb7185;
    letter-spacing: 0.02em;
  }
  .emergency-pause-desc {
    font-size: 12px;
    color: #e2e8f0;
    line-height: 1.45;
    margin: 0;
  }

  .cap-kpi-targets {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
    margin-top: 6px;
  }
  .target-tick {
    font-size: 9.5px;
    font-family: monospace;
    font-weight: 600;
    color: #64748b;
    background: rgba(255, 255, 255, 0.04);
    padding: 1px 6px;
    border-radius: 4px;
    border: 1px solid rgba(255, 255, 255, 0.04);
  }

  .status-pill.status-ceiling { background: rgba(244, 63, 94, 0.15); color: #fb7185; border: 1px solid rgba(244, 63, 94, 0.3); }
  .status-pill.status-preferred { background: rgba(34, 197, 94, 0.15); color: #4ade80; border: 1px solid rgba(34, 197, 94, 0.3); }
  .status-pill.status-optimal { background: rgba(56, 189, 248, 0.15); color: #38bdf8; border: 1px solid rgba(56, 189, 248, 0.3); }
  .status-pill.status-floor { background: rgba(245, 158, 11, 0.15); color: #fbbf24; border: 1px solid rgba(245, 158, 11, 0.3); }
  .status-pill.status-subfloor { background: rgba(168, 85, 247, 0.15); color: #c084fc; border: 1px solid rgba(168, 85, 247, 0.3); }

  .limiting-factor-row {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    margin-top: 6px;
    padding: 3px 8px;
    border-radius: 6px;
    background: rgba(245, 158, 11, 0.12);
    border: 1px solid rgba(245, 158, 11, 0.25);
  }
  .limiting-factor-text {
    font-size: 11px;
    color: #fbbf24;
    font-family: monospace;
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 240px;
  }

  .text-site-health.health-green { color: #4ade80; }
  .text-site-health.health-yellow { color: #fbbf24; }
  .text-site-health.health-red { color: #f87171; }

  .pulse-indicator {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 10px;
    font-weight: 750;
    color: #22c55e;
  }
  .pulse-indicator.unavailable { color: #fbbf24; }
  .pulse-indicator .pulse-dot {
    width: 7px;
    height: 7px;
    border-radius: 999px;
    background: #fbbf24;
  }
  .pulse-indicator .pulse-dot.green { background: #22c55e; }

  /* 60m Histogram Chart */
  .chart-section-card {
    padding: 24px;
    border-radius: 14px;
    background: rgba(18, 22, 34, 0.7);
    border: 1px solid rgba(255, 255, 255, 0.08);
    display: flex;
    flex-direction: column;
    gap: 18px;
  }

  .chart-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 16px;
    flex-wrap: wrap;
  }

  .chart-title {
    font-size: 16px;
    font-weight: 750;
    color: #f1f5f9;
    margin: 0;
  }

  .chart-sub {
    font-size: 12px;
    color: #94a3b8;
    margin: 4px 0 0 0;
  }

  .chart-legend {
    display: flex;
    align-items: center;
    gap: 16px;
    font-size: 12px;
    color: #cbd5e1;
  }

  .legend-item {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }

  .legend-color-box {
    width: 12px;
    height: 12px;
    border-radius: 3px;
  }
  .color-fresh { background: #dfc28d; }
  .color-completed { background: #a78bfa; }

  .chart-bars-wrap {
    overflow-x: auto;
    padding-bottom: 6px;
  }

  .chart-bars-container {
    display: flex;
    align-items: flex-end;
    gap: 4px;
    height: 160px;
    min-width: 640px;
    padding-top: 20px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.1);
  }

  .bar-col {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    height: 100%;
    cursor: pointer;
  }

  .bar-track {
    flex: 1;
    width: 100%;
    max-width: 14px;
    background: rgba(255, 255, 255, 0.03);
    border-radius: 3px 3px 0 0;
    display: flex;
    align-items: flex-end;
    position: relative;
    overflow: hidden;
  }

  .bar-col:hover .bar-track {
    background: rgba(255, 255, 255, 0.08);
  }

  .bar-fill {
    width: 100%;
    border-radius: 2px 2px 0 0;
    transition: height 0.3s ease;
  }
  .fresh-fill {
    background: #dfc28d;
    box-shadow: 0 0 6px rgba(223, 194, 141, 0.4);
    z-index: 2;
  }
  .comp-fill {
    background: rgba(167, 139, 250, 0.45);
    position: absolute;
    bottom: 0;
    left: 0;
    z-index: 1;
  }

  .bar-time-tick {
    font-size: 9px;
    color: #64748b;
    margin-top: 6px;
    font-family: monospace;
  }

  .chart-footer-metrics {
    display: flex;
    align-items: center;
    gap: 24px;
    padding-top: 14px;
    border-top: 1px solid rgba(255, 255, 255, 0.06);
    flex-wrap: wrap;
    font-size: 12px;
  }

  .footer-metric {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .f-label { color: #94a3b8; }
  .f-val { font-weight: 700; color: #f1f5f9; }

  /* Governance Card */
  .governance-card {
    display: flex;
    align-items: flex-start;
    gap: 16px;
    padding: 18px 20px;
    border-radius: 12px;
    background: rgba(223, 194, 141, 0.05);
    border: 1px solid rgba(223, 194, 141, 0.2);
  }

  .gov-icon-box {
    margin-top: 2px;
  }

  .gov-text {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .gov-title {
    font-size: 13.5px;
    font-weight: 750;
    color: #dfc28d;
    margin: 0;
  }

  .gov-bullets {
    display: flex;
    flex-direction: column;
    gap: 6px;
    font-size: 12px;
    color: #cbd5e1;
    line-height: 1.5;
  }

  /* Próximas Obras Grid */
  .proximas-obras-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(240px, 100%), 1fr));
    gap: 14px;
    margin-top: 16px;
  }

  .work-pipeline-card {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 12px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.06);
    transition: all 0.15s ease;
  }

  .work-pipeline-card:hover {
    background: rgba(255, 255, 255, 0.06);
    border-color: rgba(223, 194, 141, 0.25);
  }

  .work-pipeline-thumb {
    width: 38px;
    height: 52px;
    border-radius: 6px;
    overflow: hidden;
    background: #111420;
    flex-shrink: 0;
  }

  .work-pipe-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .work-pipeline-info {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
  }

  .work-pipe-title {
    font-size: 12.5px;
    font-weight: 700;
    color: #ffffff;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .work-pipe-slug {
    font-size: 10.5px;
    color: #7b8396;
    font-family: monospace;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .work-pipe-link {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    color: #dfc28d;
    font-weight: 600;
    text-decoration: none;
    margin-top: 2px;
  }
  .work-pipe-link:hover {
    text-decoration: underline;
  }

  /* Hero Priority Card */
  .priority-hero-card {
    position: relative;
    display: flex;
    overflow: hidden;
    background: linear-gradient(135deg, rgba(239, 107, 74, 0.08) 0%, rgba(20, 24, 38, 0.95) 45%, rgba(139, 92, 246, 0.06) 100%);
    border: 1px solid rgba(239, 107, 74, 0.35);
    border-radius: 16px;
    box-shadow: 0 12px 36px rgba(0, 0, 0, 0.45), 0 0 24px rgba(239, 107, 74, 0.12);
  }

  .hero-left-accent {
    width: 6px;
    background: linear-gradient(180deg, #ef6b4a 0%, #dfc28d 50%, #8b5cf6 100%);
    flex-shrink: 0;
  }

  .hero-content {
    flex: 1;
    min-width: 0;
    padding: 20px 24px;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }

  .hero-work-row {
    display: flex;
    align-items: center;
    gap: 18px;
    flex-wrap: wrap;
  }

  .hero-cover-wrap {
    position: relative;
    width: 54px;
    height: 76px;
    border-radius: 8px;
    overflow: hidden;
    flex-shrink: 0;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.4);
    border: 1px solid rgba(255, 255, 255, 0.12);
  }

  .hero-cover-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }

  .hero-cover-placeholder {
    width: 100%;
    height: 100%;
    background: #1c2132;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 11px;
    font-weight: 800;
    color: #dfc28d;
  }

  .hero-flame-badge {
    position: absolute;
    bottom: 3px;
    right: 3px;
    background: #ef6b4a;
    color: #fff;
    width: 20px;
    height: 20px;
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
    box-shadow: 0 2px 6px rgba(0, 0, 0, 0.5);
  }

  .hero-meta {
    flex: 1;
    min-width: 220px;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .hero-badge-line {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .focus-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    background: rgba(239, 107, 74, 0.18);
    border: 1px solid rgba(239, 107, 74, 0.45);
    color: #ff9b82;
    font-size: 10.5px;
    font-weight: 800;
    letter-spacing: 0.08em;
    padding: 3px 10px;
    border-radius: 999px;
  }

  .focus-pill.retrying {
    background: rgba(245, 158, 11, 0.18);
    border-color: rgba(245, 158, 11, 0.45);
    color: #fbbf24;
  }

  .focus-pulse-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: #ef6b4a;
    box-shadow: 0 0 8px #ef6b4a;
    animation: pulse-dot 1.4s ease-in-out infinite alternate;
  }

  .focus-pause-badge {
    font-size: 11px;
    color: #dfc28d;
    background: rgba(223, 194, 141, 0.1);
    padding: 3px 8px;
    border-radius: 6px;
    border: 1px solid rgba(223, 194, 141, 0.2);
  }

  .focus-pause-badge.retry-badge {
    color: #fbbf24;
    background: rgba(245, 158, 11, 0.1);
    border-color: rgba(245, 158, 11, 0.25);
  }

  /* Hero Retry Info Card */
  .hero-retry-info-card {
    background: rgba(15, 18, 29, 0.85);
    border: 1px solid rgba(245, 158, 11, 0.35);
    border-radius: 10px;
    padding: 12px 16px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .retry-header {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12px;
  }

  .retry-icon {
    color: #fbbf24;
    flex-shrink: 0;
  }

  .retry-label {
    color: #94a3b8;
    font-size: 12px;
  }

  .status-badge-val {
    font-size: 11px;
    padding: 2px 8px;
    border-radius: 4px;
    font-weight: 750;
    letter-spacing: 0.04em;
    text-transform: uppercase;
  }

  .status-badge-val.retrying {
    background: rgba(245, 158, 11, 0.2);
    color: #fbbf24;
    border: 1px solid rgba(245, 158, 11, 0.4);
  }

  .retry-details-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(160px, 100%), 1fr));
    gap: 10px 16px;
  }

  .retry-detail-item {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }

  .retry-detail-item.wide {
    grid-column: 1 / -1;
  }

  .detail-label {
    font-size: 11px;
    color: #64748b;
    font-weight: 600;
  }

  .detail-value {
    font-size: 12.5px;
    color: #cbd5e1;
    font-weight: 500;
  }

  .detail-value.error-text {
    color: #f87171;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 12px;
    word-break: break-word;
    background: rgba(239, 68, 68, 0.08);
    padding: 4px 8px;
    border-radius: 6px;
    border: 1px solid rgba(239, 68, 68, 0.2);
  }

  .detail-value.highlight {
    color: #dfc28d;
    font-weight: 700;
  }

  .hero-work-title {
    margin: 0;
    font-size: 18px;
    font-weight: 750;
    color: #f1f3fa;
    line-height: 1.25;
  }

  .hero-work-link {
    color: inherit;
    text-decoration: none;
    transition: color 0.15s ease;
  }

  .hero-work-link:hover {
    color: #dfc28d;
  }

  .hero-reason {
    margin: 0;
    font-size: 12px;
    color: #a0a6be;
  }

  .hero-requester {
    font-size: 11px;
    color: #6d7592;
  }

  .hero-actions {
    display: flex;
    align-items: center;
  }

  .btn-cancel-priority {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    background: rgba(239, 68, 68, 0.12);
    border: 1px solid rgba(239, 68, 68, 0.3);
    color: #f87171;
    font-size: 12px;
    font-weight: 600;
    padding: 8px 14px;
    border-radius: 8px;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .focus-pill.blocked {
    background: rgba(239, 68, 68, 0.2);
    border-color: rgba(239, 68, 68, 0.5);
    color: #fca5a5;
  }

  .focus-pause-badge.error-badge {
    color: #f87171;
    background: rgba(239, 68, 68, 0.1);
    border-color: rgba(239, 68, 68, 0.3);
  }

  .btn-retry-priority {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    background: rgba(34, 197, 94, 0.15);
    border: 1px solid rgba(34, 197, 94, 0.4);
    color: #86efac;
    font-size: 12px;
    font-weight: 600;
    padding: 8px 14px;
    border-radius: 8px;
    cursor: pointer;
    transition: all 0.15s ease;
    margin-right: 8px;
  }

  .btn-retry-priority:hover:not(:disabled) {
    background: rgba(34, 197, 94, 0.25);
    border-color: rgba(34, 197, 94, 0.6);
    color: #ffffff;
  }

  .hero-blocker-alert {
    background: rgba(239, 68, 68, 0.08);
    border: 1px solid rgba(239, 68, 68, 0.25);
    border-radius: 10px;
    padding: 12px 16px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .blocker-alert-header {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
    color: #fca5a5;
  }

  :global(.blocker-icon) {
    color: #ef4444;
    flex-shrink: 0;
  }

  .blocker-error-msg {
    color: #fee2e2;
    font-weight: 500;
  }

  .blocker-meta-row {
    display: flex;
    gap: 16px;
    font-size: 11.5px;
    color: #9d98b3;
    flex-wrap: wrap;
  }

  .blocker-meta-row span strong {
    color: #cbd2e8;
  }

  .btn-cancel-priority:hover:not(:disabled) {
    background: rgba(239, 68, 68, 0.22);
    border-color: rgba(239, 68, 68, 0.5);
    color: #fca5a5;
  }

  .hero-progress-section {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding-top: 12px;
    border-top: 1px solid rgba(255, 255, 255, 0.06);
  }

  .hero-progress-labels {
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 12px;
    flex-wrap: wrap;
    gap: 8px;
  }

  .progress-left-label {
    color: #cbd2e8;
  }

  .progress-right-label {
    color: #dfc28d;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
  }

  .hero-progress-track {
    width: 100%;
    height: 8px;
    background: rgba(255, 255, 255, 0.08);
    border-radius: 999px;
    overflow: hidden;
  }

  .hero-progress-fill {
    height: 100%;
    background: linear-gradient(90deg, #ef6b4a 0%, #dfc28d 60%, #10b981 100%);
    border-radius: 999px;
    transition: width 0.4s ease;
  }

  .hero-stats-chips {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .hero-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 11px;
    font-weight: 600;
    padding: 3px 9px;
    border-radius: 6px;
  }

  .hero-chip.done {
    background: rgba(16, 185, 129, 0.12);
    color: #34d399;
    border: 1px solid rgba(16, 185, 129, 0.25);
  }

  .hero-chip.staged {
    background: rgba(139, 92, 246, 0.12);
    color: #c084fc;
    border: 1px solid rgba(139, 92, 246, 0.25);
  }

  .hero-chip.pending {
    background: rgba(245, 158, 11, 0.12);
    color: #fbbf24;
    border: 1px solid rgba(245, 158, 11, 0.25);
  }

  .hero-chip.info {
    background: rgba(255, 255, 255, 0.05);
    color: #94a3b8;
    border: 1px solid rgba(255, 255, 255, 0.08);
  }

  .spin-icon {
    animation: spin 2s linear infinite;
  }

  @keyframes spin {
    to { transform: rotate(360deg); }
  }

  .conflict-alert-icon {
    color: #f59e0b;
  }

  .conflict-prompt {
    font-size: 13px;
    color: #cbd2e8;
    font-weight: 600;
    margin: 8px 0 0 0;
  }

  .btn-modal-submit.replace-btn {
    background: linear-gradient(135deg, #ef6b4a 0%, #dc2626 100%);
    box-shadow: 0 4px 14px rgba(239, 68, 68, 0.35);
  }
  .importer-dashboard {
    display: flex;
    flex-direction: column;
    gap: 26px;
    width: 100%;
    max-width: 1360px;
    margin: 0 auto;
    min-width: 0;
    box-sizing: border-box;
  }

  /* Header */
  .importer-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-end;
    gap: 24px;
    padding-bottom: 22px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.06);
    flex-wrap: wrap;
  }

  .header-main-info {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .header-badge-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .importer-tag {
    font-size: 11px;
    font-weight: 750;
    letter-spacing: 0.12em;
    color: #dfc28d;
    text-transform: uppercase;
  }

  .header-sep {
    color: #4b5266;
  }

  .worker-status-badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 10px;
    border-radius: 999px;
    font-size: 11.5px;
    font-weight: 700;
  }

  .worker-status-badge.online {
    background: rgba(16, 185, 129, 0.12);
    color: #10b981;
    border: 1px solid rgba(16, 185, 129, 0.3);
  }

  .worker-status-badge.offline {
    background: rgba(239, 68, 68, 0.12);
    color: #ef4444;
    border: 1px solid rgba(239, 68, 68, 0.3);
  }

  .status-dot {
    width: 6.5px;
    height: 6.5px;
    border-radius: 50%;
    background: currentColor;
  }

  .status-dot.pulsing {
    box-shadow: 0 0 8px currentColor;
    animation: pulse 1.8s infinite ease-in-out;
  }

  @keyframes pulse {
    0%, 100% { transform: scale(1); opacity: 1; }
    50% { transform: scale(1.3); opacity: 0.6; }
  }

  .worker-id-tag {
    font-size: 11px;
    color: #7b8396;
    font-family: monospace;
  }

  .importer-title {
    margin: 0;
    font-family: var(--font-heading, 'Manrope', sans-serif);
    font-size: clamp(1.8rem, 3vw, 2.3rem);
    font-weight: 800;
    color: #ffffff;
    letter-spacing: -0.025em;
  }

  .importer-subtitle {
    margin: 0;
    color: #8c93a8;
    font-size: 0.92rem;
    max-width: 640px;
    line-height: 1.5;
  }

  .telemetry-pills-row {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 6px;
    flex-wrap: wrap;
  }

  .telemetry-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: 6px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.06);
    color: #8c93a8;
    font-size: 11px;
  }

  .telemetry-pill strong {
    color: #ffffff;
  }

  .btn-prioritize {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 10px 18px;
    border-radius: 9px;
    background: linear-gradient(135deg, #f59e0b 0%, #d97706 100%);
    color: #0c0d14;
    font-size: 13px;
    font-weight: 750;
    border: none;
    cursor: pointer;
    box-shadow: 0 4px 16px rgba(245, 158, 11, 0.25);
    transition: all 0.2s cubic-bezier(0.16, 1, 0.3, 1);
  }

  .header-action-wrap {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    justify-content: flex-end;
  }

  .btn-refresh {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-height: 38px;
    padding: 8px 12px;
    border-radius: 9px;
    background: rgba(255, 255, 255, 0.045);
    color: #cbd5e1;
    border: 1px solid rgba(255, 255, 255, 0.1);
    font: inherit;
    font-size: 12px;
    font-weight: 700;
    cursor: pointer;
  }

  .btn-refresh:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.09);
    color: #fff;
  }

  .btn-refresh:disabled {
    cursor: wait;
    opacity: 0.7;
  }

  .spin {
    animation: spin 1s linear infinite;
  }

  .btn-prioritize:hover {
    transform: translateY(-2px);
    box-shadow: 0 6px 22px rgba(245, 158, 11, 0.4);
  }

  /* Alert Banners */
  .alert-banner {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 16px;
    border-radius: 8px;
    font-size: 13px;
    font-weight: 600;
  }

  .alert-banner.error {
    background: rgba(239, 68, 68, 0.12);
    border: 1px solid rgba(239, 68, 68, 0.3);
    color: #fca5a5;
  }

  .alert-banner.success {
    background: rgba(16, 185, 129, 0.12);
    border: 1px solid rgba(16, 185, 129, 0.3);
    color: #6ee7b7;
  }

  .alert-banner.warning.manual-stop-banner {
    background: rgba(245, 158, 11, 0.1);
    border: 1px solid rgba(245, 158, 11, 0.35);
    color: #fde68a;
    display: flex;
    align-items: flex-start;
    gap: 12px;
    padding: 14px 18px;
  }

  .manual-stop-title {
    font-weight: 800;
    letter-spacing: 0.04em;
    color: #fbbf24;
    font-size: 0.95rem;
    margin-bottom: 4px;
  }

  .manual-stop-desc {
    margin: 0;
    font-size: 0.86rem;
    color: #e5e7eb;
    line-height: 1.45;
  }

  .manual-stop-meta {
    margin-top: 8px;
    font-size: 0.8rem;
    color: #fcd34d;
    background: rgba(0, 0, 0, 0.25);
    padding: 6px 10px;
    border-radius: 6px;
    display: inline-block;
  }

  /* Adaptive Capacity & Rate Section */
  .adaptive-capacity-section {
    width: 100%;
  }

  .adaptive-cards-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(340px, 100%), 1fr));
    gap: 16px;
  }

  .adaptive-card {
    background: #11141e;
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 12px;
    padding: 16px 20px;
    display: flex;
    flex-direction: column;
    gap: 14px;
    box-shadow: 0 4px 20px rgba(0, 0, 0, 0.25);
  }

  .card-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    border-bottom: 1px solid rgba(255, 255, 255, 0.06);
    padding-bottom: 10px;
  }

  .card-title-group {
    display: flex;
    align-items: center;
    gap: 8px;
    font-weight: 750;
    font-size: 0.82rem;
    letter-spacing: 0.06em;
    color: #e5e7eb;
  }

  .text-blue {
    color: #38bdf8;
  }

  .text-purple {
    color: #a855f7;
  }

  .rate-badge {
    font-size: 0.7rem;
    text-transform: uppercase;
    font-weight: 700;
    letter-spacing: 0.05em;
    color: #38bdf8;
    background: rgba(56, 189, 248, 0.1);
    border: 1px solid rgba(56, 189, 248, 0.25);
    padding: 3px 8px;
    border-radius: 6px;
  }

  .state-badge {
    font-size: 0.72rem;
    font-weight: 800;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    padding: 3px 9px;
    border-radius: 6px;
  }

  .state-badge.state-running_stable {
    color: #34d399;
    background: rgba(16, 185, 129, 0.15);
    border: 1px solid rgba(16, 185, 129, 0.3);
  }

  .state-badge.state-running_accelerating {
    color: #38bdf8;
    background: rgba(56, 189, 248, 0.15);
    border: 1px solid rgba(56, 189, 248, 0.3);
  }

  .state-badge.state-running_throttled {
    color: #fbbf24;
    background: rgba(245, 158, 11, 0.15);
    border: 1px solid rgba(245, 158, 11, 0.3);
  }

  .state-badge.state-survival {
    color: #f87171;
    background: rgba(239, 68, 68, 0.15);
    border: 1px solid rgba(239, 68, 68, 0.3);
  }

  .state-badge.state-recovering {
    color: #818cf8;
    background: rgba(129, 140, 248, 0.15);
    border: 1px solid rgba(129, 140, 248, 0.3);
  }

  .state-badge.state-manual_stop {
    color: #fca5a5;
    background: rgba(185, 28, 28, 0.2);
    border: 1px solid rgba(239, 68, 68, 0.4);
  }

  .card-body {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .rate-metrics-row,
  .capacity-metrics-row {
    display: flex;
    gap: 16px;
    flex-wrap: wrap;
  }

  .metric-block,
  .capacity-block {
    display: flex;
    flex-direction: column;
    gap: 2px;
    flex: 1;
    min-width: 90px;
  }

  .metric-label {
    font-size: 0.72rem;
    color: #9ca3af;
    text-transform: uppercase;
    font-weight: 700;
    letter-spacing: 0.04em;
  }

  .metric-value-row {
    display: flex;
    align-items: baseline;
    gap: 4px;
  }

  .metric-value {
    font-size: 1.55rem;
    font-weight: 850;
    color: #ffffff;
    letter-spacing: -0.02em;
    line-height: 1.1;
  }

  .metric-unit {
    font-size: 0.8rem;
    color: #9ca3af;
    font-weight: 600;
  }

  .metric-sub {
    font-size: 0.74rem;
    color: #6b7280;
  }

  .rate-footnote {
    font-size: 0.74rem;
    color: #6b7280;
    display: flex;
    align-items: center;
    gap: 5px;
    margin: 0;
    padding-top: 4px;
    border-top: 1px dashed rgba(255, 255, 255, 0.05);
  }

  .health-pill {
    padding: 1px 6px;
    border-radius: 4px;
    font-size: 0.72rem;
  }

  .health-pill.health-green {
    color: #34d399;
    background: rgba(16, 185, 129, 0.15);
  }

  .health-pill.health-yellow {
    color: #fbbf24;
    background: rgba(245, 158, 11, 0.15);
  }

  .health-pill.health-orange {
    color: #fb923c;
    background: rgba(249, 115, 22, 0.15);
  }

  .health-pill.health-red {
    color: #f87171;
    background: rgba(239, 68, 68, 0.15);
  }

  .capacity-reason-row,
  .progress-diagnostic-row {
    font-size: 0.78rem;
    background: rgba(255, 255, 255, 0.025);
    border: 1px solid rgba(255, 255, 255, 0.05);
    border-radius: 6px;
    padding: 6px 10px;
    display: flex;
    gap: 6px;
    align-items: baseline;
    line-height: 1.35;
  }

  .reason-label,
  .diag-label {
    color: #9ca3af;
    font-weight: 700;
    flex-shrink: 0;
  }

  .reason-text {
    color: #d1d5db;
  }

  .diag-text {
    color: #fcd34d;
  }

  /* Metric Summary Pills */
  .counts-pills-bar {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
  }

  .count-pill {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 7px 14px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.025);
    border: 1px solid rgba(255, 255, 255, 0.06);
    font-size: 12px;
    color: #8c93a8;
  }

  .count-pill.staged-alert {
    background: rgba(167, 139, 250, 0.08);
    border-color: rgba(167, 139, 250, 0.3);
  }

  .count-pill .value {
    color: #ffffff;
    font-weight: 750;
  }

  .dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
  }

  .dot.blue { background: #38bdf8; }
  .dot.gold { background: #dfc28d; }
  .dot.amber { background: #f59e0b; }
  .dot.purple { background: #c084fc; }
  .dot.green { background: #10b981; }
  .dot.red { background: #ef4444; }

  /* Importer Layout Grid */
  .importer-grid {
    display: grid;
    grid-template-columns: minmax(0, 1.6fr) minmax(0, 1fr);
    gap: 28px;
    align-items: flex-start;
    min-width: 0;
    width: 100%;
  }

  @media (max-width: 1024px) {
    .importer-grid {
      grid-template-columns: minmax(0, 1fr);
    }
  }

  .panel-card {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .panel-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-end;
    gap: 14px;
    padding-bottom: 12px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.06);
  }

  .panel-title {
    font-size: 1.15rem;
    font-weight: 750;
    color: #ffffff;
    margin: 0;
  }

  .title-with-badge {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .badge-accent {
    font-size: 10.5px;
    font-weight: 700;
    padding: 1px 7px;
    border-radius: 999px;
    background: rgba(245, 158, 11, 0.15);
    color: #fbbf24;
    border: 1px solid rgba(245, 158, 11, 0.3);
  }

  .badge-purple {
    font-size: 10.5px;
    font-weight: 700;
    padding: 1px 7px;
    border-radius: 999px;
    background: rgba(167, 139, 250, 0.15);
    color: #c084fc;
    border: 1px solid rgba(167, 139, 250, 0.3);
  }

  .panel-sub {
    font-size: 0.82rem;
    color: #7b8396;
    margin: 3px 0 0;
  }

  .live-tag {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 10px;
    font-weight: 800;
    letter-spacing: 0.08em;
    color: #10b981;
    padding: 3px 8px;
    border-radius: 4px;
    background: rgba(16, 185, 129, 0.1);
    border: 1px solid rgba(16, 185, 129, 0.25);
  }

  .live-dot {
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: #10b981;
    box-shadow: 0 0 6px #10b981;
    animation: pulse 1.5s infinite ease-in-out;
  }

  /* Active Jobs List & Cards */
  .active-jobs-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .active-job-card {
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 12px 16px;
    border-radius: 12px;
    background: rgba(255, 255, 255, 0.025);
    border: 1px solid rgba(56, 189, 248, 0.18);
    position: relative;
    transition: all 0.2s ease;
  }

  .active-job-card:hover {
    background: rgba(255, 255, 255, 0.04);
    border-color: rgba(56, 189, 248, 0.35);
  }

  .job-thumb {
    width: 38px;
    height: 52px;
    border-radius: 6px;
    overflow: hidden;
    background: #111420;
    flex-shrink: 0;
    display: grid;
    place-items: center;
    border: 1px solid rgba(255, 255, 255, 0.06);
  }

  .thumb-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .thumb-placeholder {
    font-size: 9px;
    font-weight: 800;
    color: #4b5266;
  }

  .job-info {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }

  .job-line-top {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .job-work-title {
    font-size: 13.5px;
    font-weight: 700;
    color: #ffffff;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .job-status-chip {
    font-size: 10px;
    font-weight: 750;
    padding: 1px 7px;
    border-radius: 999px;
    text-transform: uppercase;
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }

  .job-status-chip.status-importing {
    background: rgba(56, 189, 248, 0.15);
    color: #38bdf8;
    border: 1px solid rgba(56, 189, 248, 0.3);
  }

  .job-status-chip.status-retry {
    background: rgba(245, 158, 11, 0.15);
    color: #fbbf24;
    border: 1px solid rgba(245, 158, 11, 0.3);
  }

  .live-dot-inline {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: #38bdf8;
    animation: livePulse 1.8s infinite;
  }

  .job-line-sub {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 11.5px;
    flex-wrap: wrap;
  }

  .job-source-tag {
    color: #a78bfa;
    font-weight: 600;
    text-transform: capitalize;
  }

  .job-chapter-num {
    color: #dfc28d;
    font-weight: 600;
  }

  .job-priority-pill {
    font-size: 9.5px;
    font-weight: 700;
    padding: 1px 6px;
    border-radius: 4px;
    background: rgba(255, 255, 255, 0.06);
    color: #8c93a8;
  }

  .job-priority-pill.boosted {
    background: rgba(245, 158, 11, 0.2);
    color: #fbbf24;
  }

  /* Real-time Progress Bar */
  .job-progress-block {
    display: flex;
    flex-direction: column;
    gap: 3px;
    margin-top: 2px;
  }

  .progress-bar-track {
    width: 100%;
    height: 4px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.07);
    overflow: hidden;
  }

  .progress-bar-fill {
    height: 100%;
    background: linear-gradient(90deg, #38bdf8, #818cf8);
    border-radius: 999px;
    transition: width 0.3s ease;
  }

  .progress-meta-row {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 11px;
  }

  .progress-page-count {
    color: #93c5fd;
    font-weight: 600;
  }

  .progress-stage-pill {
    font-size: 9.5px;
    font-weight: 700;
    padding: 0 6px;
    border-radius: 3px;
    background: rgba(255, 255, 255, 0.05);
    color: #cbd5e1;
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }

  .progress-stage-pill.stage-downloading {
    color: #93c5fd;
    background: rgba(56, 189, 248, 0.1);
  }

  .progress-stage-pill.stage-uploading {
    color: #a78bfa;
    background: rgba(167, 139, 250, 0.1);
  }

  .progress-stage-pill.stage-validating {
    color: #fcd34d;
    background: rgba(252, 211, 77, 0.1);
  }

  .progress-stage-pill.stage-staged {
    color: #6ee7b7;
    background: rgba(110, 231, 183, 0.1);
  }

  .pulse-stage-dot {
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: currentColor;
    animation: livePulse 1.5s infinite;
  }

  /* Discrete Neutral Recovered Incident Badge (NEVER RED!) */
  .job-recovered-badge {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 10.5px;
    padding: 2px 8px;
    border-radius: 6px;
    background: rgba(148, 163, 184, 0.08);
    border: 1px solid rgba(148, 163, 184, 0.2);
    color: #cbd5e1;
    cursor: pointer;
    width: fit-content;
    margin-top: 2px;
    transition: all 0.15s ease;
  }

  .job-recovered-badge:hover {
    background: rgba(148, 163, 184, 0.15);
    border-color: rgba(148, 163, 184, 0.35);
  }

  :global(.recovered-icon-check) {
    color: #34d399;
  }

  :global(.recovered-icon-info) {
    color: #94a3b8;
  }

  /* Action Menu ⋮ */
  .job-actions-wrap {
    position: relative;
    flex-shrink: 0;
  }

  .btn-icon-dots {
    display: grid;
    place-items: center;
    width: 32px;
    height: 32px;
    border-radius: 8px;
    background: transparent;
    border: 1px solid transparent;
    color: #94a3b8;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-icon-dots:hover {
    background: rgba(255, 255, 255, 0.08);
    border-color: rgba(255, 255, 255, 0.12);
    color: #ffffff;
  }

  .job-dropdown-menu {
    position: absolute;
    top: calc(100% + 4px);
    right: 0;
    min-width: 170px;
    background: #121524;
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 10px;
    padding: 6px;
    box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.5), 0 8px 10px -6px rgba(0, 0, 0, 0.5);
    z-index: 50;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .dropdown-item {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    padding: 7px 10px;
    border-radius: 6px;
    background: transparent;
    border: none;
    color: #cbd5e1;
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    text-align: left;
    transition: background 0.15s ease;
  }

  .dropdown-item:hover {
    background: rgba(255, 255, 255, 0.08);
    color: #ffffff;
  }

  .dropdown-item.item-danger:hover {
    background: rgba(239, 68, 68, 0.15);
    color: #f87171;
  }

  .dropdown-item.item-warning:hover {
    background: rgba(6, 182, 212, 0.15);
    color: #22d3ee;
  }

  :global(.icon-sky) { color: #38bdf8; }
  :global(.icon-amber) { color: #fbbf24; }
  :global(.icon-rose) { color: #f43f5e; }
  :global(.icon-cyan) { color: #06b6d4; }
  :global(.icon-emerald) { color: #34d399; }

  .dropdown-divider {
    height: 1px;
    background: rgba(255, 255, 255, 0.08);
    margin: 4px 0;
  }

  .dropdown-submenu-header {
    font-size: 10px;
    font-weight: 600;
    color: #64748b;
    text-transform: uppercase;
    padding: 4px 10px 2px;
  }

  .dropdown-btn-group {
    display: flex;
    gap: 4px;
    padding: 0 6px 4px;
  }

  .dropdown-mini-btn {
    flex: 1;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.1);
    color: #cbd5e1;
    border-radius: 4px;
    font-size: 11px;
    font-weight: 600;
    padding: 3px 0;
    cursor: pointer;
    text-align: center;
    transition: all 0.15s ease;
  }

  .dropdown-mini-btn:hover {
    background: rgba(255, 255, 255, 0.15);
    color: #ffffff;
    border-color: rgba(255, 255, 255, 0.2);
  }

  .dropdown-item.item-success:hover {
    background: rgba(16, 185, 129, 0.15);
    color: #34d399;
  }

  /* ERROS & RETRIES SECTION */
  .badge-amber {
    font-size: 11px;
    font-weight: 700;
    padding: 2px 9px;
    border-radius: 999px;
    background: rgba(245, 158, 11, 0.15);
    color: #fbbf24;
    border: 1px solid rgba(245, 158, 11, 0.3);
  }

  .btn-retry-all-header {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 12px;
    border-radius: 8px;
    background: rgba(245, 158, 11, 0.12);
    border: 1px solid rgba(245, 158, 11, 0.3);
    color: #fbbf24;
    font-size: 11.5px;
    font-weight: 700;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-retry-all-header:hover {
    background: rgba(245, 158, 11, 0.22);
    border-color: rgba(245, 158, 11, 0.5);
    color: #ffffff;
  }

  /* Grouped Retries Summary */
  .retry-groups-container {
    background: rgba(245, 158, 11, 0.04);
    border: 1px solid rgba(245, 158, 11, 0.15);
    border-radius: 10px;
    padding: 12px 14px;
    margin-bottom: 14px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .retry-groups-title {
    font-size: 11px;
    font-weight: 700;
    color: #fbbf24;
    text-transform: uppercase;
    letter-spacing: 0.03em;
  }

  .retry-groups-grid {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .retry-group-pill {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 8px 12px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.02);
    border: 1px solid rgba(255, 255, 255, 0.06);
    transition: all 0.15s ease;
  }

  .retry-group-pill:hover,
  .retry-group-pill.active-filter {
    background: rgba(245, 158, 11, 0.08);
    border-color: rgba(245, 158, 11, 0.3);
  }

  .group-pill-left {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    flex-wrap: wrap;
  }

  .group-source {
    color: #a78bfa;
    text-transform: capitalize;
  }

  .group-sep {
    color: #4b5266;
  }

  .group-pattern {
    color: #f1f3fa;
    font-weight: 600;
  }

  .group-counts {
    color: #94a3b8;
    font-size: 11px;
  }

  .group-pill-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }

  .btn-group-filter {
    font-size: 11px;
    font-weight: 600;
    color: #cbd5e1;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.1);
    padding: 4px 9px;
    border-radius: 6px;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-group-filter:hover {
    background: rgba(255, 255, 255, 0.12);
    color: #ffffff;
  }

  .btn-group-retry {
    font-size: 11px;
    font-weight: 700;
    color: #fbbf24;
    background: rgba(245, 158, 11, 0.12);
    border: 1px solid rgba(245, 158, 11, 0.3);
    padding: 4px 9px;
    border-radius: 6px;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-group-retry:hover {
    background: rgba(245, 158, 11, 0.22);
    color: #ffffff;
  }

  .active-filter-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    font-size: 11.5px;
    color: #fbbf24;
    padding-top: 4px;
    border-top: 1px solid rgba(245, 158, 11, 0.15);
  }

  .btn-clear-filter {
    font-size: 11px;
    font-weight: 600;
    color: #94a3b8;
    background: transparent;
    border: 1px solid rgba(255, 255, 255, 0.1);
    padding: 2px 8px;
    border-radius: 4px;
    cursor: pointer;
  }

  .btn-clear-filter:hover {
    color: #ffffff;
    border-color: rgba(255, 255, 255, 0.25);
  }

  /* Retry Jobs List & Cards */
  .retry-jobs-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .retry-job-card {
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 12px 16px;
    border-radius: 12px;
    background: rgba(245, 158, 11, 0.025);
    border: 1px solid rgba(245, 158, 11, 0.22);
    transition: all 0.2s ease;
  }

  .retry-job-card:hover {
    background: rgba(245, 158, 11, 0.04);
    border-color: rgba(245, 158, 11, 0.38);
  }

  .retry-countdown-badge {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    color: #fbbf24;
    font-weight: 600;
  }

  .retry-attempts-count {
    font-size: 10.5px;
    font-weight: 700;
    color: #94a3b8;
    padding: 1px 6px;
    border-radius: 4px;
    background: rgba(255, 255, 255, 0.04);
  }

  .retry-error-summary-box {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    color: #fca5a5;
    background: rgba(239, 68, 68, 0.08);
    border: 1px solid rgba(239, 68, 68, 0.18);
    padding: 4px 8px;
    border-radius: 6px;
    margin-top: 2px;
    max-width: fit-content;
  }

  :global(.summary-warn-icon) {
    color: #f87171;
    flex-shrink: 0;
  }

  .summary-error-text {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 480px;
  }

  .retry-card-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }

  .btn-action-retry-now {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 11px;
    font-weight: 700;
    padding: 6px 11px;
    border-radius: 7px;
    background: rgba(245, 158, 11, 0.15);
    border: 1px solid rgba(245, 158, 11, 0.35);
    color: #fbbf24;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-action-retry-now:hover {
    background: rgba(245, 158, 11, 0.25);
    border-color: rgba(245, 158, 11, 0.55);
    color: #ffffff;
  }

  .btn-action-details {
    font-size: 11px;
    font-weight: 600;
    padding: 6px 11px;
    border-radius: 7px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.12);
    color: #cbd5e1;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-action-details:hover {
    background: rgba(255, 255, 255, 0.1);
    color: #ffffff;
  }

  /* Diagnostic Details Modal */
  .modal-card-lg {
    max-width: 680px;
    width: 100%;
    max-height: 90vh;
    overflow-y: auto;
  }

  .diagnostic-body {
    display: flex;
    flex-direction: column;
    gap: 16px;
    margin: 16px 0;
  }

  .diagnostic-status-box {
    padding: 14px 16px;
    border-radius: 10px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .diagnostic-status-box.status-importing {
    background: rgba(56, 189, 248, 0.06);
    border: 1px solid rgba(56, 189, 248, 0.25);
  }

  .diagnostic-status-box.status-retry {
    background: rgba(245, 158, 11, 0.06);
    border: 1px solid rgba(245, 158, 11, 0.25);
  }

  .diag-status-header {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
  }

  .diag-status-title {
    color: #ffffff;
  }

  .diag-status-badge-ok {
    font-size: 10.5px;
    font-weight: 700;
    padding: 1px 7px;
    border-radius: 999px;
    background: rgba(52, 211, 153, 0.15);
    color: #34d399;
    border: 1px solid rgba(52, 211, 153, 0.3);
  }

  .diag-status-badge-retry {
    font-size: 10.5px;
    font-weight: 700;
    padding: 1px 7px;
    border-radius: 999px;
    background: rgba(245, 158, 11, 0.15);
    color: #fbbf24;
    border: 1px solid rgba(245, 158, 11, 0.3);
  }

  .diag-retry-countdown-line {
    font-size: 12px;
    color: #cbd5e1;
  }

  .diag-retry-countdown-line strong {
    color: #fbbf24;
  }

  .diag-incident-box {
    border-radius: 8px;
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .diag-incident-box.recovered {
    background: rgba(52, 211, 153, 0.08);
    border: 1px solid rgba(52, 211, 153, 0.25);
  }

  .diag-incident-box.active-error {
    background: rgba(239, 68, 68, 0.08);
    border: 1px solid rgba(239, 68, 68, 0.25);
  }

  .incident-box-head {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    color: #ffffff;
  }

  .incident-meta-row {
    font-size: 11px;
    color: #94a3b8;
  }

  .incident-pre-wrap {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 11px;
    color: #e2e8f0;
    background: rgba(0, 0, 0, 0.3);
    padding: 8px 10px;
    border-radius: 6px;
    white-space: pre-wrap;
    word-break: break-all;
    max-height: 140px;
    overflow-y: auto;
  }

  .diag-attributes-grid {
    display: grid;
    grid-template-columns: repeat(2, 1fr);
    gap: 10px 14px;
    background: rgba(255, 255, 255, 0.02);
    border: 1px solid rgba(255, 255, 255, 0.06);
    border-radius: 10px;
    padding: 12px 14px;
  }

  .diag-attr {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }

  .attr-label {
    font-size: 10.5px;
    font-weight: 600;
    color: #64748b;
    text-transform: uppercase;
    letter-spacing: 0.03em;
  }

  .attr-code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 11px;
    color: #93c5fd;
    word-break: break-all;
  }

  .attr-val {
    font-size: 12.5px;
    color: #cbd5e1;
  }

  .diag-payload-wrap {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .payload-json-pre {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 11px;
    color: #e2e8f0;
    background: #0d101d;
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 8px;
    padding: 12px;
    max-height: 180px;
    overflow-y: auto;
    white-space: pre-wrap;
    word-break: break-all;
  }

  .btn-modal-danger {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 8px 14px;
    border-radius: 8px;
    background: rgba(239, 68, 68, 0.15);
    border: 1px solid rgba(239, 68, 68, 0.35);
    color: #f87171;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-modal-danger:hover {
    background: rgba(239, 68, 68, 0.25);
    border-color: rgba(239, 68, 68, 0.55);
    color: #ffffff;
  }

  /* Responsive Rules for Mobile */
  @media (max-width: 768px) {
    .active-job-card,
    .retry-job-card {
      flex-direction: column;
      align-items: stretch;
      gap: 10px;
    }

    .active-job-card .job-thumb,
    .retry-job-card .job-thumb {
      display: none;
    }

    .retry-card-actions {
      width: 100%;
      justify-content: flex-start;
      flex-wrap: wrap;
      border-top: 1px solid rgba(255, 255, 255, 0.06);
      padding-top: 8px;
    }

    .diag-attributes-grid {
      grid-template-columns: 1fr;
    }

    .retry-group-pill {
      flex-direction: column;
      align-items: stretch;
      gap: 8px;
    }

    .group-pill-left {
      width: 100%;
    }

    .group-pill-actions {
      margin-top: 2px;
      width: 100%;
      justify-content: flex-start;
      flex-wrap: wrap;
      gap: 6px;
    }

    .retry-error-summary-box {
      max-width: 100%;
    }

    .summary-error-text {
      max-width: 100%;
      white-space: normal;
      word-break: break-word;
    }
  }

  /* Staff Requests */
  .staff-requests-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .staff-request-row {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 10px 14px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.02);
    border: 1px solid rgba(255, 255, 255, 0.05);
  }

  .req-work-thumb {
    width: 34px;
    height: 46px;
    border-radius: 5px;
    overflow: hidden;
    background: #111420;
    flex-shrink: 0;
    display: grid;
    place-items: center;
  }

  .req-main-meta {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  .req-header-line {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .req-work-title {
    font-size: 13px;
    color: #ffffff;
    font-weight: 700;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .req-status-pill {
    font-size: 9.5px;
    font-weight: 700;
    padding: 1px 6px;
    border-radius: 999px;
    text-transform: uppercase;
  }

  .req-status-pill.status-queued {
    background: rgba(245, 158, 11, 0.12);
    color: #fbbf24;
  }

  .req-status-pill.status-importing {
    background: rgba(56, 189, 248, 0.12);
    color: #38bdf8;
  }

  .req-status-pill.status-completed {
    background: rgba(16, 185, 129, 0.12);
    color: #10b981;
  }

  .req-status-pill.status-cancelled {
    background: rgba(255, 255, 255, 0.06);
    color: #7b8396;
  }

  .req-details-line {
    font-size: 11.5px;
    color: #8c93a8;
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .req-operator strong {
    color: #dfc28d;
  }

  .req-boost-tag {
    font-size: 10px;
    font-weight: 750;
    padding: 1px 5px;
    border-radius: 4px;
    background: rgba(245, 158, 11, 0.15);
    color: #fbbf24;
  }

  .req-reason {
    font-size: 11px;
    color: #a5abbc;
    margin: 2px 0 0;
    font-style: italic;
  }

  .btn-cancel-req {
    padding: 5px 11px;
    border-radius: 6px;
    font-size: 11px;
    font-weight: 650;
    color: #f87171;
    background: rgba(239, 68, 68, 0.08);
    border: 1px solid rgba(239, 68, 68, 0.25);
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-cancel-req:hover {
    background: rgba(239, 68, 68, 0.2);
    border-color: rgba(239, 68, 68, 0.5);
  }

  /* STAGED Chapters List */
  .staged-chapters-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .staged-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 9px 12px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.02);
    border: 1px solid rgba(255, 255, 255, 0.04);
    gap: 8px;
  }

  .staged-info {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }

  .staged-work {
    font-size: 12.5px;
    color: #ffffff;
    font-weight: 700;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .staged-ch {
    font-size: 12px;
    color: #c084fc;
    font-weight: 600;
  }

  .staged-source-chip {
    font-size: 10px;
    color: #7b8396;
    text-transform: capitalize;
  }

  .staged-barrier-tag {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 10.5px;
    color: #c084fc;
    background: rgba(167, 139, 250, 0.08);
    padding: 3px 8px;
    border-radius: 4px;
    white-space: nowrap;
  }

  /* Right Column: Queued Jobs */
  .queued-jobs-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .queued-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 8px 12px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.02);
    border: 1px solid rgba(255, 255, 255, 0.04);
  }

  .queued-meta {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  .queued-title {
    font-size: 12px;
    color: #ffffff;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .queued-sub {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    font-size: 11px;
  }

  .source-tag { color: #8c93a8; text-transform: capitalize; }
  .ch-tag { color: #dfc28d; }
  .prio-tag { color: #7b8396; font-weight: 700; }
  .prio-tag.high { color: #fbbf24; }

  .queued-badge {
    font-size: 10px;
    color: #7b8396;
  }

  /* Sources List */
  .sources-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .source-card {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 10px 12px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.02);
    border: 1px solid rgba(255, 255, 255, 0.04);
  }

  .source-top {
    display: flex;
    justify-content: space-between;
    align-items: center;
  }

  .source-name {
    font-size: 13px;
    color: #ffffff;
  }

  .source-status-tag {
    font-size: 9.5px;
    font-weight: 750;
    padding: 2px 7px;
    border-radius: 999px;
  }

  .source-status-tag.status-active {
    background: rgba(16, 185, 129, 0.12);
    color: #10b981;
    border: 1px solid rgba(16, 185, 129, 0.3);
  }

  .source-status-tag.status-paused {
    background: rgba(245, 158, 11, 0.12);
    color: #fbbf24;
    border: 1px solid rgba(245, 158, 11, 0.3);
  }

  .source-status-tag.status-upstream_blocked {
    background: rgba(239, 68, 68, 0.12);
    color: #f87171;
    border: 1px solid rgba(239, 68, 68, 0.3);
  }

  .source-card-blocked {
    border-color: rgba(239, 68, 68, 0.25) !important;
    background: rgba(239, 68, 68, 0.02) !important;
  }

  .source-blocked-micro {
    display: flex;
    flex-direction: column;
    gap: 2px;
    margin: 4px 0 2px 0;
    padding: 6px 8px;
    border-radius: 6px;
    background: rgba(239, 68, 68, 0.06);
    border: 1px solid rgba(239, 68, 68, 0.15);
  }

  .source-blocked-micro .micro-title {
    font-size: 10px;
    font-weight: 650;
    color: #fca5a5;
    line-height: 1.25;
  }

  .source-blocked-micro .micro-desc {
    font-size: 9.5px;
    color: #94a3b8;
    font-family: var(--font-mono, monospace);
  }

  .provider-blockers-container {
    margin-bottom: 16px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .provider-blocker-card {
    background: rgba(239, 68, 68, 0.05);
    border: 1px solid rgba(239, 68, 68, 0.25);
    border-radius: 10px;
    padding: 12px 14px;
  }

  .provider-blocker-card .blocker-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 6px;
  }

  .provider-blocker-card .blocker-title-line {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .provider-blocker-card :global(.blocker-icon) {
    color: #f87171;
    flex-shrink: 0;
  }

  .provider-blocker-card .blocker-name {
    font-size: 12.5px;
    font-weight: 700;
    color: #f8fafc;
  }

  .provider-blocker-card .blocker-badge {
    font-size: 9px;
    font-weight: 800;
    letter-spacing: 0.5px;
    padding: 2px 6px;
    border-radius: 4px;
    background: rgba(239, 68, 68, 0.18);
    color: #fca5a5;
    border: 1px solid rgba(239, 68, 68, 0.35);
  }

  .provider-blocker-card .blocker-jobs-tag {
    font-size: 10.5px;
    font-family: var(--font-mono, monospace);
    padding: 2px 7px;
    border-radius: 4px;
    background: rgba(245, 158, 11, 0.12);
    color: #fbbf24;
    border: 1px solid rgba(245, 158, 11, 0.25);
    font-weight: 500;
  }

  .provider-blocker-card .blocker-jobs-tag.tag-zero {
    background: rgba(148, 163, 184, 0.08);
    color: #94a3b8;
    border: 1px solid rgba(148, 163, 184, 0.18);
    font-weight: 400;
  }

  .provider-blocker-card .blocker-lead-text {
    font-size: 11.5px;
    color: #cbd5e1;
    margin: 0 0 8px 0;
    line-height: 1.4;
  }

  .provider-blocker-card .blocker-env-grid {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .provider-blocker-card .env-pill {
    font-size: 10px;
    font-family: var(--font-mono, monospace);
    padding: 3px 8px;
    border-radius: 6px;
  }

  .provider-blocker-card .env-local {
    background: rgba(16, 185, 129, 0.1);
    color: #34d399;
    border: 1px solid rgba(16, 185, 129, 0.25);
  }

  .provider-blocker-card .env-discloud {
    background: rgba(239, 68, 68, 0.1);
    color: #f87171;
    border: 1px solid rgba(239, 68, 68, 0.25);
  }

  .source-details {
    display: flex;
    gap: 12px;
    font-size: 11px;
    color: #8c93a8;
  }

  .source-time {
    display: flex;
    align-items: center;
    gap: 4px;
    font-size: 10.5px;
    color: #656d82;
  }

  .empty-panel-notice {
    padding: 24px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.015);
    border: 1px dashed rgba(255, 255, 255, 0.06);
    text-align: center;
    font-size: 12.5px;
    color: #7b8396;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
  }

  .empty-icon {
    color: #10b981;
  }

  .empty-simple-text {
    font-size: 12px;
    color: #656d82;
    margin: 8px 0;
  }

  /* Modal */
  .modal-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.75);
    backdrop-filter: blur(4px);
    display: grid;
    place-items: center;
    z-index: 1000;
    padding: 16px;
  }

  .modal-card {
    width: 100%;
    max-width: 500px;
    background: #111422;
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 14px;
    padding: 24px;
    box-shadow: 0 16px 40px rgba(0, 0, 0, 0.6);
  }

  .modal-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 8px;
  }

  .modal-title-wrap {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .flame-icon {
    color: #f59e0b;
  }

  .modal-title {
    font-size: 1.15rem;
    font-weight: 800;
    color: #ffffff;
    margin: 0;
  }

  .modal-close-btn {
    background: none;
    border: none;
    color: #7b8396;
    cursor: pointer;
    padding: 4px;
    border-radius: 6px;
    transition: color 0.15s ease;
  }

  .modal-close-btn:hover {
    color: #ffffff;
  }

  .modal-desc {
    font-size: 12.5px;
    color: #8c93a8;
    line-height: 1.5;
    margin: 0 0 20px;
  }

  .modal-field {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-bottom: 16px;
  }

  .field-label {
    font-size: 12px;
    font-weight: 650;
    color: #d1cde0;
  }

  .field-select,
  .field-input {
    width: 100%;
    padding: 10px 14px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.08);
    color: #ffffff;
    font-size: 13px;
    outline: none;
    transition: border-color 0.2s ease;
  }

  .field-select:focus,
  .field-input:focus {
    border-color: #dfc28d;
  }

  .modal-actions {
    display: flex;
    justify-content: flex-end;
    gap: 10px;
    margin-top: 24px;
  }

  .btn-modal-cancel {
    padding: 9px 16px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.08);
    color: #8c93a8;
    font-size: 12.5px;
    font-weight: 600;
    cursor: pointer;
  }

  .btn-modal-submit {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 9px 18px;
    border-radius: 8px;
    background: linear-gradient(135deg, #f59e0b 0%, #d97706 100%);
    border: none;
    color: #0c0d14;
    font-size: 12.5px;
    font-weight: 750;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-modal-submit:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .btn-modal-danger {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    background: #ef4444;
    color: #ffffff;
    border: none;
    padding: 9px 18px;
    border-radius: 8px;
    font-size: 12.5px;
    font-weight: 750;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-modal-danger:hover:not(:disabled) {
    background: #dc2626;
    box-shadow: 0 4px 12px rgba(239, 68, 68, 0.35);
  }

  .btn-modal-danger:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .cancel-confirm-card {
    max-width: 460px;
    border-color: rgba(239, 68, 68, 0.3);
  }

  .cancel-alert-icon {
    color: #ef4444;
  }

  .req-cancel-reason-tag {
    font-size: 11px;
    color: #94a3b8;
    background: rgba(148, 163, 184, 0.1);
    padding: 2px 6px;
    border-radius: 4px;
    margin-left: 6px;
    font-weight: 500;
  }

  .count-pill.has-failures {
    background: rgba(239, 68, 68, 0.1);
    border-color: rgba(239, 68, 68, 0.35);
  }

  .count-pill .sub-val {
    font-size: 11px;
    color: #6b7280;
    margin-left: 2px;
  }

  /* Diagnosis Accordion */
  .diagnosis-accordion {
    width: 100%;
  }

  .diagnosis-summary {
    display: flex;
    justify-content: space-between;
    align-items: center;
    cursor: pointer;
    list-style: none;
    user-select: none;
  }

  .diagnosis-summary::-webkit-details-marker {
    display: none;
  }

  .diag-header-wrap {
    display: flex;
    align-items: center;
    gap: 8px;
    color: #dfc28d;
  }

  .panel-title-inline {
    font-size: 15px;
    font-weight: 700;
    color: #ffffff;
    margin: 0;
  }

  .badge-red-mini {
    font-size: 11px;
    font-weight: 700;
    padding: 2px 8px;
    border-radius: 999px;
    background: rgba(239, 68, 68, 0.15);
    color: #fca5a5;
    border: 1px solid rgba(239, 68, 68, 0.3);
  }

  .badge-green-mini {
    font-size: 11px;
    font-weight: 700;
    padding: 2px 8px;
    border-radius: 999px;
    background: rgba(16, 185, 129, 0.15);
    color: #6ee7b7;
    border: 1px solid rgba(16, 185, 129, 0.3);
  }

  .diagnosis-body {
    margin-top: 18px;
    padding-top: 16px;
    border-top: 1px solid rgba(255, 255, 255, 0.06);
    display: flex;
    flex-direction: column;
    gap: 16px;
  }

  .diag-meta-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(130px, 100%), 1fr));
    gap: 10px;
  }

  .diag-stat {
    background: rgba(255, 255, 255, 0.02);
    border: 1px solid rgba(255, 255, 255, 0.05);
    padding: 10px 12px;
    border-radius: 8px;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .diag-label {
    font-size: 10.5px;
    color: #8c93a8;
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }

  .diag-val {
    font-size: 13.5px;
    color: #f3f4f6;
  }

  .diag-sub-heading {
    font-size: 12px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: #8c93a8;
    margin: 0;
  }

  .recent-failures-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .recent-failure-item {
    background: rgba(239, 68, 68, 0.04);
    border: 1px solid rgba(239, 68, 68, 0.15);
    padding: 10px 12px;
    border-radius: 8px;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .fail-top {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    font-size: 11.5px;
  }

  .fail-source {
    font-weight: 700;
    color: #b59af5;
  }

  .fail-ch {
    color: #d1cde0;
  }

  .fail-time {
    color: #6b7280;
    margin-left: auto;
  }

  .fail-err-msg {
    font-size: 11px;
    color: #fca5a5;
    background: rgba(0, 0, 0, 0.3);
    padding: 4px 8px;
    border-radius: 4px;
    word-break: break-word;
    font-family: monospace;
  }

  .diag-empty {
    font-size: 12.5px;
    color: #8c93a8;
    margin: 0;
  }

  /* Priority Search & Entry Card */
  .priority-entry-card {
    background: linear-gradient(180deg, rgba(26, 18, 42, 0.7) 0%, rgba(13, 15, 24, 0.9) 100%);
    border: 1px solid rgba(249, 115, 22, 0.25);
    border-radius: 16px;
    padding: 22px;
    box-shadow: 0 12px 36px rgba(0, 0, 0, 0.45), 0 0 24px rgba(249, 115, 22, 0.08);
    display: flex;
    flex-direction: column;
    gap: 16px;
    box-sizing: border-box;
    width: 100%;
  }

  .priority-entry-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
  }

  .priority-entry-title-wrap {
    display: flex;
    align-items: flex-start;
    gap: 14px;
  }

  .flame-pulse-icon {
    width: 38px;
    height: 38px;
    border-radius: 10px;
    background: rgba(249, 115, 22, 0.15);
    border: 1px solid rgba(249, 115, 22, 0.4);
    color: #f97316;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    box-shadow: 0 0 16px rgba(249, 115, 22, 0.2);
  }

  .priority-entry-heading {
    font-size: 18px;
    font-weight: 800;
    color: #ffffff;
    margin: 0 0 4px;
    letter-spacing: -0.01em;
  }

  .priority-entry-desc {
    font-size: 13px;
    color: #9d98b3;
    margin: 0;
    line-height: 1.45;
  }

  .priority-search-box {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .search-input-wrap {
    position: relative;
    display: flex;
    align-items: center;
    width: 100%;
  }

  :global(.input-mode-icon) {
    position: absolute;
    left: 16px;
    color: #8c889f;
    pointer-events: none;
  }

  :global(.input-mode-icon.link-mode) {
    color: #f97316;
  }

  .priority-search-input {
    width: 100%;
    padding: 14px 44px 14px 46px;
    background: rgba(10, 12, 20, 0.85);
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 12px;
    color: #ffffff;
    font-size: 14px;
    outline: none;
    box-sizing: border-box;
    transition: all 0.2s ease;
  }

  .priority-search-input:focus {
    border-color: #f97316;
    background: rgba(14, 16, 28, 0.95);
    box-shadow: 0 0 0 3px rgba(249, 115, 22, 0.15);
  }

  .priority-search-input::placeholder {
    color: #6b6680;
  }

  :global(.search-spin-icon) {
    position: absolute;
    right: 16px;
    color: #f97316;
    animation: spin 1s linear infinite;
  }

  @keyframes spin {
    to { transform: rotate(360deg); }
  }

  .btn-clear-search {
    position: absolute;
    right: 12px;
    background: transparent;
    border: none;
    color: #8c889f;
    padding: 6px;
    border-radius: 6px;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .btn-clear-search:hover {
    color: #ffffff;
    background: rgba(255, 255, 255, 0.1);
  }

  .provider-detected-tag {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 12px;
    color: #9d98b3;
    padding: 4px 12px;
    background: rgba(249, 115, 22, 0.08);
    border: 1px solid rgba(249, 115, 22, 0.25);
    border-radius: 999px;
    width: fit-content;
  }

  .provider-name {
    color: #f97316;
    letter-spacing: 0.06em;
  }

  /* Candidates List */
  .candidates-container {
    display: flex;
    flex-direction: column;
    gap: 12px;
    margin-top: 4px;
  }

  .candidates-header-line {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 12px;
  }

  .candidates-count-tag {
    color: #8c889f;
    font-weight: 600;
  }

  .url-mode-badge {
    color: #f97316;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    font-size: 11px;
    background: rgba(249, 115, 22, 0.1);
    border: 1px solid rgba(249, 115, 22, 0.3);
    padding: 2px 8px;
    border-radius: 999px;
  }

  .candidates-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(320px, 100%), 1fr));
    gap: 12px;
  }

  .candidate-card {
    background: rgba(14, 16, 26, 0.9);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 12px;
    padding: 12px 14px;
    display: flex;
    align-items: center;
    gap: 12px;
    transition: all 0.2s ease;
    box-sizing: border-box;
  }

  .candidate-card:hover {
    border-color: rgba(249, 115, 22, 0.4);
    background: rgba(20, 22, 36, 0.95);
    transform: translateY(-1px);
    box-shadow: 0 6px 20px rgba(0, 0, 0, 0.4);
  }

  .candidate-card.is-direct-url {
    border-color: rgba(249, 115, 22, 0.45);
    background: rgba(26, 20, 36, 0.95);
  }

  .candidate-cover-box {
    position: relative;
    width: 44px;
    height: 60px;
    border-radius: 6px;
    overflow: hidden;
    background: #080910;
    flex-shrink: 0;
  }

  .candidate-cover-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .candidate-cover-placeholder {
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 10px;
    font-weight: 800;
    color: #4a455a;
    background: rgba(255, 255, 255, 0.03);
  }

  .candidate-provider-badge {
    position: absolute;
    bottom: 0;
    left: 0;
    right: 0;
    font-size: 8.5px;
    font-weight: 800;
    text-align: center;
    text-transform: uppercase;
    padding: 1px 0;
    color: #ffffff;
    background: rgba(0, 0, 0, 0.8);
  }

  .candidate-provider-badge.provider-nexus { background: rgba(37, 99, 235, 0.95); }
  .candidate-provider-badge.provider-mangaflix { background: rgba(217, 119, 6, 0.95); }
  .candidate-provider-badge.provider-manhastro { background: rgba(5, 150, 105, 0.95); }
  .candidate-provider-badge.provider-mangotoons { background: rgba(225, 29, 72, 0.95); }

  .candidate-info {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .candidate-title {
    font-size: 14px;
    font-weight: 700;
    color: #ffffff;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .candidate-sub-tags {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  .status-pill {
    font-size: 10.5px;
    font-weight: 600;
    padding: 1px 6px;
    border-radius: 4px;
  }

  .status-pill.in-nox {
    background: rgba(16, 185, 129, 0.12);
    color: #6ee7b7;
    border: 1px solid rgba(16, 185, 129, 0.25);
  }

  .status-pill.new-work {
    background: rgba(249, 115, 22, 0.12);
    color: #fb923c;
    border: 1px solid rgba(249, 115, 22, 0.25);
  }

  .status-pill.ch-count {
    background: rgba(255, 255, 255, 0.06);
    color: #d1cde0;
  }

  .candidate-source-url {
    font-size: 11px;
    color: #6b6680;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    display: block;
  }

  .candidate-action-wrap {
    flex-shrink: 0;
  }

  .btn-prioritize-card {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 8px 14px;
    border-radius: 8px;
    background: linear-gradient(135deg, #f97316 0%, #ea580c 100%);
    border: 1px solid rgba(255, 255, 255, 0.15);
    color: #ffffff;
    font-size: 12.5px;
    font-weight: 700;
    cursor: pointer;
    box-shadow: 0 4px 14px rgba(234, 88, 12, 0.35);
    transition: all 0.2s ease;
    white-space: nowrap;
  }

  .btn-prioritize-card:hover:not(:disabled) {
    transform: translateY(-1px);
    box-shadow: 0 6px 18px rgba(234, 88, 12, 0.5);
  }

  .btn-prioritize-card:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  .search-empty-state {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 14px 18px;
    background: rgba(239, 68, 68, 0.06);
    border: 1px solid rgba(239, 68, 68, 0.2);
    border-radius: 10px;
    color: #fca5a5;
    font-size: 13px;
  }

  @media (max-width: 640px) {
    .candidates-grid {
      grid-template-columns: 1fr;
    }

    .candidate-card {
      flex-direction: column;
      align-items: stretch;
      gap: 10px;
    }

    .candidate-card > .candidate-cover-box {
      align-self: flex-start;
    }

    .btn-prioritize-card {
      width: 100%;
      justify-content: center;
    }

    .importer-header {
      flex-direction: column;
      align-items: stretch;
      gap: 14px;
    }

    .header-action-wrap {
      width: 100%;
      justify-content: stretch;
    }

    .btn-prioritize,
    .btn-refresh {
      width: 100%;
      justify-content: center;
      box-sizing: border-box;
    }

    .telemetry-pills-row {
      gap: 6px;
    }

    .telemetry-pill {
      flex: 1 1 calc(50% - 6px);
      justify-content: center;
      box-sizing: border-box;
    }

    .counts-pills-bar {
      gap: 8px;
    }

    .count-pill {
      flex: 1 1 calc(50% - 8px);
      justify-content: center;
      box-sizing: border-box;
    }
  }

  /* Catalog Health & Cross-Provider Reconciler Panel */
  .catalog-health-panel {
    display: flex;
    flex-direction: column;
    gap: 20px;
    padding: 24px;
    background: linear-gradient(135deg, rgba(16, 20, 32, 0.95) 0%, rgba(26, 17, 34, 0.85) 100%);
    border: 1px solid rgba(220, 38, 38, 0.25);
    border-radius: 16px;
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.5), 0 0 20px rgba(220, 38, 38, 0.08);
    margin-bottom: 24px;
  }

  .health-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 16px;
    flex-wrap: wrap;
    border-bottom: 1px solid rgba(255, 255, 255, 0.07);
    padding-bottom: 16px;
  }

  .health-title-group {
    display: flex;
    align-items: flex-start;
    gap: 14px;
  }

  .health-icon-box {
    width: 44px;
    height: 44px;
    border-radius: 12px;
    background: rgba(220, 38, 38, 0.15);
    border: 1px solid rgba(220, 38, 38, 0.3);
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }

  .health-title {
    font-size: 1.25rem;
    font-weight: 800;
    color: #ffffff;
    margin: 0 0 4px 0;
    letter-spacing: -0.02em;
  }

  .health-subtitle {
    font-size: 0.85rem;
    color: #9ca3af;
    margin: 0;
    max-width: 800px;
    line-height: 1.45;
  }

  .coverage-badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 14px;
    border-radius: 999px;
    background: rgba(139, 92, 246, 0.15);
    border: 1px solid rgba(139, 92, 246, 0.35);
    color: #c4b5fd;
    font-size: 0.82rem;
    font-weight: 650;
  }

  .health-kpi-grid {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 14px;
  }

  @media (max-width: 1024px) {
    .health-kpi-grid {
      grid-template-columns: repeat(2, 1fr);
    }
  }

  @media (max-width: 640px) {
    .health-kpi-grid {
      grid-template-columns: 1fr;
    }
  }

  .kpi-card {
    padding: 16px;
    border-radius: 12px;
    background: rgba(15, 18, 28, 0.7);
    border: 1px solid rgba(255, 255, 255, 0.08);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .kpi-card.card-healthy {
    border-color: rgba(16, 185, 129, 0.3);
    background: linear-gradient(135deg, rgba(16, 185, 129, 0.08) 0%, rgba(15, 18, 28, 0.8) 100%);
  }

  .kpi-card.card-incomplete {
    border-color: rgba(245, 158, 11, 0.3);
    background: linear-gradient(135deg, rgba(245, 158, 11, 0.08) 0%, rgba(15, 18, 28, 0.8) 100%);
  }

  .kpi-card.card-reconciling {
    border-color: rgba(6, 182, 212, 0.3);
    background: linear-gradient(135deg, rgba(6, 182, 212, 0.08) 0%, rgba(15, 18, 28, 0.8) 100%);
  }

  .kpi-card.card-unresolved {
    border-color: rgba(168, 85, 247, 0.3);
    background: linear-gradient(135deg, rgba(168, 85, 247, 0.08) 0%, rgba(15, 18, 28, 0.8) 100%);
  }

  .kpi-top {
    display: flex;
    justify-content: space-between;
    align-items: center;
  }

  .kpi-label {
    font-size: 0.8rem;
    font-weight: 650;
    color: #9ca3af;
    text-transform: uppercase;
    letter-spacing: 0.03em;
  }

  .kpi-value {
    font-size: 1.85rem;
    font-weight: 850;
    line-height: 1.1;
  }

  .kpi-sub {
    font-size: 0.76rem;
    color: #6b7280;
  }

  .health-toolbar {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 14px;
    flex-wrap: wrap;
  }

  .health-search-wrap {
    position: relative;
    display: flex;
    align-items: center;
    flex: 1 1 320px;
    max-width: 440px;
  }

  :global(.health-search-icon) {
    position: absolute;
    left: 14px;
    color: #6b7280;
    pointer-events: none;
  }

  .health-search-input {
    width: 100%;
    padding: 10px 38px 10px 38px;
    background: rgba(10, 12, 20, 0.85);
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 10px;
    color: #ffffff;
    font-size: 0.85rem;
    outline: none;
    box-sizing: border-box;
    transition: all 0.2s ease;
  }

  .health-search-input:focus {
    border-color: #ef4444;
    box-shadow: 0 0 0 2px rgba(239, 68, 68, 0.15);
  }

  .health-filter-chips {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
  }

  .filter-chip {
    padding: 6px 14px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.08);
    color: #9ca3af;
    font-size: 0.8rem;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .filter-chip:hover {
    background: rgba(255, 255, 255, 0.08);
    color: #ffffff;
  }

  .filter-chip.active {
    background: rgba(239, 68, 68, 0.2);
    border-color: rgba(239, 68, 68, 0.5);
    color: #fca5a5;
  }

  .filter-chip.chip-healthy.active {
    background: rgba(16, 185, 129, 0.2);
    border-color: rgba(16, 185, 129, 0.5);
    color: #6ee7b7;
  }

  .filter-chip.chip-incomplete.active {
    background: rgba(245, 158, 11, 0.2);
    border-color: rgba(245, 158, 11, 0.5);
    color: #fcd34d;
  }

  .filter-chip.chip-reconciling.active {
    background: rgba(6, 182, 212, 0.2);
    border-color: rgba(6, 182, 212, 0.5);
    color: #67e8f9;
  }

  .filter-chip.chip-unresolved.active {
    background: rgba(168, 85, 247, 0.2);
    border-color: rgba(168, 85, 247, 0.5);
    color: #d8b4fe;
  }

  .health-works-table-wrap {
    overflow-x: auto;
    border: 1px solid rgba(255, 255, 255, 0.07);
    border-radius: 12px;
    background: rgba(10, 12, 18, 0.6);
  }

  .health-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.83rem;
  }

  .health-table th {
    text-align: left;
    padding: 12px 14px;
    background: rgba(255, 255, 255, 0.03);
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    color: #9ca3af;
    font-weight: 650;
    font-size: 0.78rem;
    text-transform: uppercase;
    letter-spacing: 0.03em;
    white-space: nowrap;
  }

  .health-table td {
    padding: 12px 14px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.05);
    vertical-align: middle;
  }

  .health-row:hover {
    background: rgba(255, 255, 255, 0.02);
  }

  .health-work-info {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 220px;
  }

  .health-cover-box {
    width: 34px;
    height: 48px;
    border-radius: 6px;
    overflow: hidden;
    background: #141724;
    border: 1px solid rgba(255, 255, 255, 0.1);
    flex-shrink: 0;
  }

  .health-cover-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .health-cover-fallback {
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 9px;
    font-weight: 800;
    color: #6b7280;
  }

  .health-work-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  .health-work-link {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-weight: 700;
    color: #ffffff;
    text-decoration: none;
    transition: color 0.15s ease;
  }

  .health-work-link:hover {
    color: #f97316;
  }

  .health-work-slug {
    font-size: 0.72rem;
    color: #6b7280;
    font-family: monospace;
  }

  .health-status-badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: 999px;
    font-size: 0.75rem;
    font-weight: 700;
    white-space: nowrap;
  }

  .status-healthy {
    background: rgba(16, 185, 129, 0.15);
    color: #34d399;
    border: 1px solid rgba(16, 185, 129, 0.35);
  }

  .status-incomplete {
    background: rgba(245, 158, 11, 0.15);
    color: #fbbf24;
    border: 1px solid rgba(245, 158, 11, 0.35);
  }

  .status-reconciling {
    background: rgba(6, 182, 212, 0.15);
    color: #22d3ee;
    border: 1px solid rgba(6, 182, 212, 0.35);
  }

  .status-unverified {
    background: rgba(107, 114, 128, 0.15);
    color: #9ca3af;
    border: 1px solid rgba(107, 114, 128, 0.35);
  }

  .start-badge {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 8px;
    border-radius: 6px;
    font-size: 0.74rem;
    font-weight: 650;
    white-space: nowrap;
  }

  .badge-missing-start {
    background: rgba(239, 68, 68, 0.15);
    color: #f87171;
    border: 1px solid rgba(239, 68, 68, 0.3);
  }

  .badge-start-ok {
    background: rgba(16, 185, 129, 0.1);
    color: #6ee7b7;
    border: 1px solid rgba(16, 185, 129, 0.2);
  }

  .coverage-cell {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 140px;
  }

  .coverage-bar-track {
    width: 100%;
    height: 6px;
    background: rgba(255, 255, 255, 0.08);
    border-radius: 999px;
    overflow: hidden;
  }

  .coverage-bar-fill {
    height: 100%;
    background: linear-gradient(90deg, #f59e0b, #ef4444);
    border-radius: 999px;
    transition: width 0.3s ease;
  }

  .coverage-bar-fill.fill-complete {
    background: linear-gradient(90deg, #10b981, #059669);
  }

  .coverage-text {
    font-size: 0.75rem;
    color: #d1d5db;
  }

  .coverage-percent {
    color: #9ca3af;
    font-size: 0.72rem;
  }

  .provider-badges-list {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
    min-width: 150px;
  }

  .prov-tag {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 3px 8px;
    border-radius: 6px;
    font-size: 0.72rem;
    font-weight: 650;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.1);
    color: #e5e7eb;
  }

  .prov-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: #10b981;
  }

  .prov-tag.inactive .prov-dot {
    background: #ef4444;
  }

  .prov-count {
    color: #fbbf24;
    font-weight: 750;
  }

  .gaps-list {
    display: flex;
    gap: 5px;
    flex-wrap: wrap;
    min-width: 160px;
  }

  .gap-pill {
    padding: 2px 7px;
    border-radius: 4px;
    background: rgba(245, 158, 11, 0.15);
    border: 1px solid rgba(245, 158, 11, 0.3);
    color: #fbbf24;
    font-size: 0.71rem;
    font-weight: 650;
  }

  .gap-pill.gap-start {
    background: rgba(239, 68, 68, 0.15);
    border-color: rgba(239, 68, 68, 0.35);
    color: #f87171;
  }

  .gap-pill.gap-unresolved {
    background: rgba(168, 85, 247, 0.15);
    border-color: rgba(168, 85, 247, 0.35);
    color: #d8b4fe;
  }

  .gaps-none {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 0.74rem;
    font-weight: 600;
  }

  .action-btn-group {
    display: flex;
    gap: 6px;
    align-items: center;
    white-space: nowrap;
  }

  .btn-reconcile-action {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 5px 11px;
    border-radius: 7px;
    background: rgba(6, 182, 212, 0.12);
    border: 1px solid rgba(6, 182, 212, 0.3);
    color: #22d3ee;
    font-size: 0.76rem;
    font-weight: 700;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-reconcile-action:hover:not(:disabled) {
    background: rgba(6, 182, 212, 0.25);
    border-color: #22d3ee;
  }

  .btn-reconcile-action:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .btn-manifest-action {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 5px 11px;
    border-radius: 7px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.1);
    color: #d1d5db;
    font-size: 0.76rem;
    font-weight: 700;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-manifest-action:hover {
    background: rgba(255, 255, 255, 0.1);
    color: #ffffff;
  }

  /* Manifest Modal */
  .manifest-modal-card {
    max-width: 840px;
    width: 95%;
    max-height: 85vh;
    display: flex;
    flex-direction: column;
  }

  .manifest-modal-title-wrap {
    display: flex;
    align-items: center;
    gap: 12px;
  }

  .manifest-icon-badge {
    width: 38px;
    height: 38px;
    border-radius: 10px;
    background: rgba(239, 68, 68, 0.15);
    border: 1px solid rgba(239, 68, 68, 0.3);
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }

  .manifest-sub-text {
    font-size: 0.78rem;
    color: #9ca3af;
    margin: 2px 0 0 0;
  }

  .manifest-modal-body {
    padding: 16px 24px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .manifest-summary-strip {
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 12px 16px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.06);
    border-radius: 10px;
    flex-wrap: wrap;
  }

  .manifest-kpi {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 0.8rem;
  }

  .manifest-kpi .kpi-title {
    color: #9ca3af;
  }

  .manifest-table-wrap {
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 10px;
    overflow-x: auto;
  }

  .manifest-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.8rem;
  }

  .manifest-table th {
    padding: 10px 12px;
    background: rgba(255, 255, 255, 0.04);
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    color: #9ca3af;
    text-align: left;
    font-weight: 650;
    white-space: nowrap;
  }

  .manifest-table td {
    padding: 9px 12px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.04);
    vertical-align: middle;
  }

  .ch-badge {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 7px;
    border-radius: 4px;
    font-size: 0.72rem;
    font-weight: 700;
  }

  .ch-published {
    background: rgba(16, 185, 129, 0.15);
    color: #34d399;
  }

  .ch-staged {
    background: rgba(168, 85, 247, 0.15);
    color: #c084fc;
  }

  .ch-queued {
    background: rgba(6, 182, 212, 0.15);
    color: #22d3ee;
  }

  .ch-unresolved_gap {
    background: rgba(239, 68, 68, 0.15);
    color: #f87171;
  }

  .fallback-sources-list {
    display: flex;
    gap: 4px;
    flex-wrap: wrap;
  }

  .fallback-tag {
    padding: 1px 5px;
    border-radius: 4px;
    background: rgba(255, 255, 255, 0.05);
    font-size: 0.69rem;
    color: #9ca3af;
  }

  .fallback-tag.is-selected {
    background: rgba(245, 158, 11, 0.2);
    color: #fbbf24;
  }

  .manifest-loading-box,
  .manifest-empty-box {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 10px;
    padding: 36px 16px;
    color: #9ca3af;
    text-align: center;
  }

  .animate-spin-slow {
    animation: spin 3s linear infinite;
  }

  .text-crimson { color: #ef4444; }
  .text-emerald { color: #10b981; }
  .text-amber { color: #f59e0b; }
  .text-cyan { color: #06b6d4; }
  .text-purple { color: #a855f7; }
  .lite-gaps { display: grid; gap: 1rem; margin-top: 1.5rem; }
  .lite-gaps-head { display: flex; flex-wrap: wrap; gap: 1rem; justify-content: space-between; align-items: flex-start; }
  .lite-gaps-head h2 { font-size: 1.15rem; font-weight: 700; margin: 0 0 .25rem; }
  .lite-gaps-head p, .lite-gaps-muted { color: var(--text-muted, #9aa0b4); font-size: .85rem; margin: 0; max-width: 60ch; }
  .lite-gaps-refresh { display: inline-flex; align-items: center; gap: .4rem; min-height: 44px; padding: 0 1rem; border-radius: .6rem; border: 1px solid rgba(255,255,255,.12); background: rgba(255,255,255,.04); color: inherit; }
  .lite-gaps-alert { color: #fca5a5; background: rgba(239,68,68,.1); border: 1px solid rgba(239,68,68,.35); padding: .75rem 1rem; border-radius: .6rem; margin: 0; }
  .lite-gaps-kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(150px, 100%), 1fr)); gap: .75rem; }
  .lite-gaps-kpis div { display: grid; padding: .9rem 1rem; border-radius: .8rem; background: rgba(255,255,255,.03); border: 1px solid rgba(255,255,255,.08); }
  .lite-gaps-kpis strong { font-size: 1.5rem; }
  .lite-gaps-kpis span { font-size: .8rem; color: var(--text-muted, #9aa0b4); }
  .lite-gaps-kpis .is-blocked strong { color: #f87171; }
  .lite-gaps-list { list-style: none; margin: 0; padding: 0; display: grid; gap: .6rem; }
  .lite-gaps-list li { padding: .85rem 1rem; border-radius: .8rem; background: rgba(255,255,255,.03); border: 1px solid rgba(255,255,255,.08); display: grid; gap: .35rem; min-width: 0; }
  .lite-gaps-title { display: flex; flex-wrap: wrap; gap: .5rem; justify-content: space-between; align-items: baseline; }
  .lite-gaps-title a { color: inherit; font-weight: 600; display: inline-flex; gap: .3rem; align-items: center; overflow-wrap: anywhere; }
  .lite-gaps-total { font-size: .8rem; color: #fbbf24; white-space: nowrap; }
  .lite-gaps-states { display: flex; flex-wrap: wrap; gap: .4rem; font-size: .75rem; }
  .lite-gaps-states span { padding: .15rem .5rem; border-radius: 999px; background: rgba(255,255,255,.06); }
  .lite-gaps-states .st-blocked { color: #fca5a5; background: rgba(239,68,68,.12); }
  .lite-gaps-states .st-recovering { color: #fcd34d; background: rgba(245,158,11,.12); }
  .lite-gaps-states .st-queued { color: #93c5fd; background: rgba(59,130,246,.12); }
  .lite-gaps-reason, .lite-gaps-first { margin: 0; font-size: .78rem; color: var(--text-muted, #9aa0b4); overflow-wrap: anywhere; }
  .snapshot-partial-alert { margin: 0 0 16px; padding: 12px 16px; border-radius: 12px; color: #fcd34d; background: rgba(245, 158, 11, 0.1); border: 1px solid rgba(245, 158, 11, 0.35); font-size: 0.9rem; }
  .legacy-controls-note { font-size: 0.75rem; color: #94a3b8; border: 1px dashed rgba(148, 163, 184, 0.35); border-radius: 8px; padding: 4px 10px; }
.snapshot-stamp { font-size: 0.75rem; color: var(--text-muted, #94a3b8); align-self: center; }
  .snapshot-stamp.snapshot-error { color: #fbbf24; }
.resumo-gaps { margin: 1rem 0; padding: 0.9rem 1rem; border: 1px solid rgba(255,255,255,0.08); border-radius: 10px; }
  .resumo-gaps h3 { margin: 0 0 0.5rem; font-size: 0.95rem; }
  .resumo-gaps h3 small { font-weight: 400; opacity: 0.7; }
  .resumo-gaps-row { display: flex; flex-wrap: wrap; gap: 0.75rem 1.25rem; align-items: baseline; }
  .resumo-gaps-row .is-blocked strong { color: #f87171; }
.resumo-period { margin: 1rem 0; padding: 0.9rem 1rem; border: 1px solid rgba(255,255,255,0.08); border-radius: 10px; }
  .period-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 0.5rem; margin-bottom: 0.6rem; }
  .period-head h3 { margin: 0; font-size: 0.95rem; }
  .period-choices { display: inline-flex; border: 1px solid rgba(255,255,255,0.15); border-radius: 8px; overflow: hidden; }
  .period-choices button { background: none; border: 0; color: inherit; padding: 0.45rem 0.8rem; min-height: 40px; cursor: pointer; }
  .period-choices button.active { background: rgba(212,175,55,0.2); font-weight: 600; }
  .period-bars { display: flex; align-items: flex-end; gap: 2px; height: 90px; margin: 0.75rem 0 0.4rem; }
  .period-bar { flex: 1; background: #d4af37; border-radius: 2px 2px 0 0; min-width: 2px; }
  .period-bar.zero { background: rgba(255,255,255,0.12); }
</style>
