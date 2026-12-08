<script lang="ts">
  import { untrack } from 'svelte';
  import { beforeNavigate, goto, invalidate } from '$app/navigation';
  import { action } from '$lib/actions';
  import { coverFallback } from '$lib/cover-fallback';
  import { resolveMediaResizeUrl } from '$lib/covers';
  import { kindLabels, statusLabels, slugify } from '$lib/types';
  import { chapterIdentityLabel } from '$lib/chapter-identity';
  import { adminWorkHref, adminChapterHref } from '$lib/admin-urls';
  import DeleteContent from '$lib/components/DeleteContent.svelte';
  import BatchChapterModal from '$lib/components/BatchChapterModal.svelte';
  import {
    ArrowLeft,
    ExternalLink,
    UploadCloud,
    Plus,
    CheckCircle2,
    AlertCircle,
    Archive,
    Save,
    ArrowRight,
    BookOpen,
    Clock,
    FolderArchive,
    Flame,
    Users,
    Zap,
    Shield
  } from '@lucide/svelte';

  let { data } = $props();
  const initial = untrack(() => data);

  let title = $state(initial.work?.title || '');
  let slug = $state(initial.work?.slug || '');
  let cover = $state(initial.work?.cover_id || '');
  let expectedEditorialVersion = $state<number | null>(
    initial.work?.editorial_version != null ? Number(initial.work.editorial_version) : null
  );
  let conflictError = $state(false);
  let lastSavedForm: HTMLFormElement | null = null;
  $effect(() => {
    const v = data.work?.editorial_version != null ? Number(data.work.editorial_version) : null;
    if (v != null && (expectedEditorialVersion == null || v > expectedEditorialVersion)) {
      expectedEditorialVersion = v;
    }
  });
  // M31: copy with a faithful message; when the clipboard is refused the value stays on screen to copy by hand.
  let copyMsg = $state('');
  async function copyText(value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value);
      copyMsg = `${label} copiado: ${value}`;
    } catch {
      copyMsg = `Não foi possível copiar automaticamente. ${label}: ${value}`;
    }
  }
  let notice = $state('');
  let noticeType = $state<'info' | 'success' | 'error'>('info');
  let busy = $state(false);
  let uploading = $state(false);
  let showBatchModal = $state(false);
  let manualJobs = $state<any[]>([]);
  let jobPollHandle: ReturnType<typeof setInterval> | null = null;
  let hadActiveJob = false;

  async function refreshUploadJobs() {
    if (!data.work?.id) return;
    const res = await fetch(`/api/admin/uploads/jobs?workId=${data.work.id}`).catch(() => null);
    if (!res?.ok) return;
    const body = await res.json().catch(() => null);
    const list = body?.jobs || [];
    manualJobs = list;
    const hasActive = list.some((j: any) => ['UPLOADING', 'PLANNING', 'QUEUED', 'PROCESSING'].includes(j.status));
    if (hasActive) {
      hadActiveJob = true;
      if (!jobPollHandle) {
        jobPollHandle = setInterval(() => {
          void refreshUploadJobs();
        }, 2500);
      }
    } else {
      if (jobPollHandle) {
        clearInterval(jobPollHandle);
        jobPollHandle = null;
      }
      if (hadActiveJob) {
        hadActiveJob = false;
        await Promise.all([invalidate('admin:work'), invalidate('admin:layout')]);
      }
    }
  }

  async function cancelManualJob(jobId: string) {
    await fetch(`/api/admin/uploads/jobs/${jobId}/cancel`, { method: 'POST' }).catch(() => {});
    await refreshUploadJobs();
  }

  $effect(() => {
    const wid = data.work?.id;
    if (!wid) return;
    void refreshUploadJobs();
    return () => {
      if (jobPollHandle) {
        clearInterval(jobPollHandle);
        jobPollHandle = null;
      }
    };
  });
  let saveState = $state<'idle' | 'saving' | 'saved' | 'error'>('idle');
  let selected = $state<string[]>(initial.selected);
  // ~9k tags in production: show selected chips plus a bounded search instead of every checkbox (B-014).
  const TAG_RESULTS_LIMIT = 40;
  // B-076: works reach 3.8k chapters in production; search by number/title and render 100 rows at a time.
  const CHAPTER_PAGE = 100;
  let chapterQuery = $state('');
  let chapterLimit = $state(CHAPTER_PAGE);
  let filteredChapters = $derived.by(() => {
    const q = foldTag(chapterQuery.trim());
    if (!q) return data.chapters;
    const label = (ch: any) => foldTag(chapterIdentityLabel(ch));
    const hits = data.chapters.filter((ch: any) => label(ch).includes(q) || foldTag(ch.title || '').includes(q));
    // exact number first ('10' before '10.5' and '100'), list order otherwise
    return [...hits.filter((ch: any) => label(ch) === q), ...hits.filter((ch: any) => label(ch) !== q)];
  });
  let shownChapters = $derived(filteredChapters.slice(0, chapterLimit));
  // B-073: set by the age rating field, never picked by hand.
  const RATING_TAG_SLUGS = ['adulto-18', 'pornhwa'];
  let tagQuery = $state('');
  let tagKind = $state<'ALL' | 'GENRE' | 'TAG'>('ALL');
  const foldTag = (v: string) => (v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  let tagsById = $derived(new Map((data.tags || []).map((t: any) => [t.id, t])));
  let selectedTags = $derived(selected.map((id) => tagsById.get(id)).filter(Boolean) as any[]);
  let tagMatches = $derived.by(() => {
    const q = foldTag(tagQuery.trim());
    if (!q) return [];
    // B-068: exact name first, then prefix, then substring; cutting at the first 40 alphabetical hid exact matches.
    const rank = (name: string) => (name === q ? 0 : name.startsWith(q) ? 1 : 2);
    return (data.tags || [])
      .filter((t: any) => !RATING_TAG_SLUGS.includes(t.slug) && (tagKind === 'ALL' || t.kind === tagKind) && !selected.includes(t.id) && foldTag(t.name).includes(q))
      .map((t: any) => ({ t, r: rank(foldTag(t.name)) }))
      .sort((a: any, b: any) => a.r - b.r)
      .map((x: any) => x.t);
  });
  const toggleTag = (id: string) => {
    selected = selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id];
    dirty = true; // B-068: tag changes are lost on leave unless they count as unsaved
  };
  let prioritizing = $state(false);

  let selectedScanIds = $state<string[]>((initial.workScans || []).map((ws: any) => ws.scan_id));
  let primaryScanId = $state<string>(
    initial.workScans?.find((ws: any) => ws.is_primary)?.scan_id || selectedScanIds[0] || ''
  );
  let applyToExistingChapters = $state(false);
  let applyingScans = $state(false);

  function formatAuditDate(value: string | null | undefined) {
    if (!value) return '—';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('pt-BR');
  }

  async function applyScansToChapters() {
    if (!data.work?.id) return;
    if (!selectedScanIds.length) {
      alert('Selecione pelo menos uma scan antes de aplicar aos capítulos.');
      return;
    }
    const ok = confirm(
      'Deseja replicar as scans selecionadas para TODOS os capítulos existentes desta obra?'
    );
    if (!ok) return;

    applyingScans = true;
    notice = '';
    conflictError = false;
    try {
      // First save the work's scans
      const scansPayload = selectedScanIds.map((sid) => ({
        scan_id: sid,
        is_primary: sid === primaryScanId
      }));
      const result = await action('editor', 'work', {
        id: data.work.id,
        title: title,
        slug: slug,
        kind: data.work.kind || 'MANHWA',
        status: data.work.status || 'ONGOING',
        year: data.work.year ?? undefined,
        age_rating: data.work.age_rating ?? 12,
        content_rating: data.work.content_rating ?? 'GENERAL',
        synopsis: data.work.synopsis ?? '',
        description: data.work.description ?? '',
        author: data.work.author ?? '',
        artist: data.work.artist ?? '',
        aliases: data.work.aliases ?? [],
        tags: selected,
        cover_id: cover,
        expected_editorial_version: expectedEditorialVersion,
        scans: scansPayload,
        apply_to_chapters: true
      });
      if (result.editorial_version != null) {
        expectedEditorialVersion = Number(result.editorial_version);
      }
      await Promise.all([invalidate('admin:work'), invalidate('admin:layout')]);
      noticeType = 'success';
      notice = 'Scans aplicadas com sucesso a todos os capítulos da obra!';
    } catch (e: any) {
      noticeType = 'error';
      notice = e.message || 'Erro ao replicar scans aos capítulos.';
    } finally {
      applyingScans = false;
    }
  }

  async function prioritizeWork() {
    if (!data.work?.id || prioritizing) return;
    prioritizing = true;
    notice = '';
    try {
      const formData = new FormData();
      formData.append('work_id', data.work.id);
      formData.append('reason', 'Priorizado via Ficha da Obra');
      const res = await fetch('/admin/importer?/prioritize', {
        method: 'POST',
        body: formData
      });
      const result = await res.json();
      if (!res.ok) throw new Error(result.message || 'Erro ao priorizar obra.');
      noticeType = 'success';
      notice = 'Obra priorizada no Importer com sucesso! O worker processará seus capítulos prioritariamente.';
    } catch (e) {
      noticeType = 'error';
      notice = (e as Error).message;
    } finally {
      prioritizing = false;
    }
  }

  async function upload(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = ''; // B-066: picking the same file again must fire onchange
    if (!file) return;
    uploading = true;
    notice = '';
    saveState = 'idle';
    try {
      const { normalizeCover } = await import('$lib/uploads');
      const image = await normalizeCover(file);
      const response = await fetch('/api/upload', {
        method: 'POST',
        headers: { 'Content-Type': image.type },
        body: image
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message || 'Erro ao enviar capa.');
      cover = result.id;
      dirty = true; // B-066: the new cover only sticks after "Salvar"; leaving must warn
      notice = 'Capa enviada. Salve a obra para aplicá-la.';
      noticeType = 'success';
    } catch (e) {
      notice = (e as Error).message;
      noticeType = 'error';
    } finally {
      uploading = false;
    }
  }

  // B-063: leaving with unsaved edits asked nothing and dropped them.
  let dirty = $state(false);
  beforeNavigate(({ cancel, type }) => {
    if (!dirty) return;
    if (type === 'leave') cancel(); // reload/close: the browser shows its own "leave site?" prompt
    else if (!confirm('Há alterações não salvas nesta obra. Sair e descartá-las?')) cancel();
    else dirty = false;
  });

  async function submitWorkSave(formEl: HTMLFormElement, forceOverwrite = false) {
    lastSavedForm = formEl;
    busy = true;
    saveState = 'saving';
    notice = '';
    conflictError = false;
    try {
      const fields = Object.fromEntries(new FormData(formEl));
      const result = await action('editor', 'work', {
        ...fields,
        id: data.work?.id,
        expected_editorial_version: expectedEditorialVersion,
        expected_updated_at: data.work?.updated_at ?? null,
        force_overwrite: forceOverwrite,
        aliases: String(fields.aliases)
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean),
        tags: selected,
        cover_id: cover,
        scans: selectedScanIds.map((sid) => ({
          scan_id: sid,
          is_primary: sid === primaryScanId
        })),
        apply_to_chapters: applyToExistingChapters
      });

      if (result.editorial_version != null) {
        expectedEditorialVersion = Number(result.editorial_version);
      }
      dirty = false;
      if (!data.work) {
        goto(adminWorkHref({ id: result.id, slug: result.slug || slug }));
      } else {
        notice = result.aliases_dropped
          ? `Obra salva. ${result.aliases_dropped} título(s) alternativo(s) repetido(s) ou igual(is) ao título foram ignorados.`
          : result.previous_slug
            ? `Obra salva. O endereço antigo /obra/${result.previous_slug} continua levando a esta obra.`
            : 'Obra salva. Leitores do site veem a mudança em até 3 minutos; “Ver no site público” mostra a versão atual.';
        noticeType = 'success';
        saveState = 'saved';
        if (result.slug && data.work.slug !== result.slug) {
          await goto(adminWorkHref({ id: result.id || data.work.id, slug: result.slug }), { replaceState: true });
        } else {
          await Promise.all([invalidate('admin:work'), invalidate('admin:layout')]);
        }
        setTimeout(() => {
          if (saveState === 'saved') saveState = 'idle';
        }, 3000);
      }
    } catch (e) {
      const msg = (e as Error).message || 'Erro ao salvar a obra.';
      notice = msg;
      noticeType = 'error';
      saveState = 'error';
      conflictError = msg.includes('alterada em outra aba') || msg.includes('outra pessoa');
    } finally {
      busy = false;
    }
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    await submitWorkSave(event.currentTarget as HTMLFormElement, false);
  }

  async function archive() {
    if (!confirm('Deseja realmente arquivar esta obra? Ela deixará de aparecer publicamente no catálogo.')) return;
    busy = true;
    notice = '';
    try {
      await action('editor', 'archive', { id: data.work?.id });
      await Promise.all([invalidate('admin:work'), invalidate('admin:layout')]);
      notice = 'Obra arquivada. Ela não é mais exibida publicamente aos leitores.';
      noticeType = 'info';
    } catch (e) {
      notice = (e as Error).message;
      noticeType = 'error';
    } finally {
      busy = false;
    }
  }
</script>

<svelte:head>
  <title>{data.work ? 'Editar ' + data.work.title : 'Nova Obra'} | Project Nox Admin</title>
</svelte:head>

<div class="work-editor-shell">
  <!-- Breadcrumb Navigation -->
  <nav class="breadcrumb-bar" aria-label="Navegação">
    <a href="/admin/obras" class="breadcrumb-link">
      <ArrowLeft size={14} />
      <span>Voltar para Obras</span>
    </a>
    <span class="breadcrumb-sep">/</span>
    <span class="breadcrumb-current">{data.work?.title || 'Cadastrar Nova Obra'}</span>
  </nav>

  <!-- Page Header -->
  <header class="page-header">
    <div class="header-titles">
      <span class="eyebrow">FICHA DA OBRA</span>
      <h1 class="page-title">{data.work ? data.work.title : 'Cadastrar Nova Obra'}</h1>
      {#if data.work}
        <span class="slug-preview">/obra/{data.work.slug}</span>
        <button type="button" class="btn-copy" data-testid="copiar-link-obra" onclick={() => copyText(`${location.origin}/obra/${data.work?.slug || ''}`, 'Link')}>Copiar link</button>
        {#if copyMsg}<span class="copy-msg" role="status">{copyMsg}</span>{/if}
      {/if}
    </div>

    {#if data.work}
      <div class="header-actions">
        <!-- Chapters live below the long metadata form; reach them directly (B-015). -->
        <a href="#capitulos" class="btn-view-public">
          <span>Capítulos ({data.chapters.length})</span>
        </a>
        <button
          type="button"
          class="btn-prioritize-importer"
          disabled={busy || prioritizing}
          onclick={prioritizeWork}
          title="Solicitar priorização no worker do Importer"
        >
          <Flame size={14} />
          <span>{prioritizing ? 'Priorizando…' : 'Priorizar no Importer'}</span>
        </button>

        {#if data.work.published}
          <a
            href="/obra/{data.work.slug}?preview=1"
            title="Abre a versão atual (prévia da equipe). Leitores veem as mudanças em até 3 minutos."
            target="_blank"
            rel="noopener noreferrer"
            class="btn-view-public"
          >
            <span>Ver no site público</span>
            <ExternalLink size={14} />
          </a>
        {/if}
      </div>
    {/if}
  </header>

  {#if data.work && manualJobs.length > 0}
    {@const visibleJobs = manualJobs.filter((j) => ['UPLOADING', 'PLANNING', 'AWAITING_CONFIRM', 'QUEUED', 'PROCESSING'].includes(j.status) || Date.now() - new Date(j.finished_at || j.updated_at).getTime() < 300_000)}
    {#each visibleJobs.slice(0, 2) as job (job.id)}
      {@const isActive = ['UPLOADING', 'PLANNING', 'QUEUED', 'PROCESSING'].includes(job.status)}
      {@const pct = job.total_chapters > 0 ? Math.min(100, Math.round((Number(job.processed_chapters || 0) / Number(job.total_chapters)) * 100)) : 0}
      <div class="bg-job-banner" class:is-active={isActive} data-testid="manual-upload-job-banner">
        <div class="bg-job-head">
          <div>
            <strong>
              {#if isActive}
                Envio em segundo plano ({job.source_filename || 'lote.zip'}) — {job.processed_chapters}/{job.total_chapters} cap(s) ({pct}%)
              {:else if job.status === 'COMPLETED'}
                Lote concluído ({job.source_filename || 'lote.zip'}): {job.published_chapters} publicado(s), {job.replaced_chapters} substituído(s), {job.skipped_chapters} ignorado(s)
              {:else if job.status === 'CANCELED'}
                Lote cancelado ({job.source_filename || 'lote.zip'})
              {:else}
                Lote finalizado com observações ({job.source_filename || 'lote.zip'}): {job.failed_chapters} falha(s)
              {/if}
            </strong>
            <span class="bg-job-sub">
              {job.processed_pages}/{job.total_pages} páginas · {job.converted_webp_pages} em WebP
              {#if isActive} · Pode sair desta página que o servidor continua automaticamente{/if}
            </span>
          </div>
          {#if isActive}
            <button type="button" class="btn-cancel-bg-job" onclick={() => cancelManualJob(job.id)}>Cancelar</button>
          {/if}
        </div>
        {#if isActive}
          <div class="bg-job-bar"><div class="bg-job-bar-fill" style="width: {pct}%"></div></div>
        {/if}
      </div>
    {/each}
  {/if}

  <!-- Feedback Notice Banner -->
  {#if notice}
    <div
      class="notice-banner"
      class:notice-success={noticeType === 'success'}
      class:notice-error={noticeType === 'error'}
      role="status"
    >
      {#if noticeType === 'success'}
        <CheckCircle2 size={16} />
      {:else if noticeType === 'error'}
        <AlertCircle size={16} />
      {/if}
      <span>{notice}</span>
      {#if conflictError}
        <div class="conflict-actions" style="display:flex;gap:8px;margin-left:auto;flex-wrap:wrap;">
          <button type="button" class="btn-view-public" onclick={() => location.reload()}>
            Recarregar versão atual
          </button>
          {#if lastSavedForm}
            <button
              type="button"
              class="btn-prioritize-importer"
              disabled={busy}
              onclick={() => lastSavedForm && submitWorkSave(lastSavedForm, true)}
            >
              Salvar mesmo assim (sobrescrever)
            </button>
          {/if}
        </div>
      {/if}
    </div>
  {/if}

  {#if data.work}
    <!-- B-062: who saved what and when, from audit_log -->
    <details class="provenance-panel history-panel">
      <summary><h2 class="history-title">Histórico de edição</h2></summary>
      {#if data.history === null}
        <p class="history-empty" role="alert">Histórico indisponível agora (falha ao consultar). Isso não significa que a obra não tenha edições.</p>
      {:else if !data.history.length}
        <p class="history-empty">Nenhuma edição pelo painel registrada (obras do Importer só aparecem aqui após a primeira edição manual).</p>
      {:else}
        <ol class="history-list">
          {#each data.history as h (h.at)}
            <li>
              <time datetime={h.at}>{new Date(h.at).toLocaleString('pt-BR')}</time>
              <strong>{h.actor}</strong>
              <span>{h.fields.length ? h.fields.join(', ') : 'Salvou sem alterar campos'}</span>
            </li>
          {/each}
        </ol>
      {/if}
    </details>
  {/if}

  {#if data.work && data.provenance}
    <section class="provenance-panel" aria-labelledby="metadata-provenance-title">
      <div class="provenance-heading">
        <div>
          <span class="eyebrow">AUDITORIA INTERNA</span>
          <h2 id="metadata-provenance-title">Origem dos metadados</h2>
        </div>
        {#if data.provenance.primaryMapping}
          <span class="source-badge" title={data.provenance.primaryMapping.isPrimary ? 'Mapping primário da obra' : 'Mapping sincronizado mais recente'}>
            {data.provenance.primaryMapping.name}
          </span>
        {:else}
          <span class="source-badge source-badge-muted">Sem mapping do importer</span>
        {/if}
      </div>

      {#if data.provenance.primaryMapping}
        <div class="provenance-primary-grid">
          <div class="provenance-item">
            <span>{data.provenance.primaryMapping.isPrimary ? 'Fonte primária / mapping' : 'Fonte do mapping mais recente'}</span>
            <strong>{data.provenance.primaryMapping.name}</strong>
          </div>
          <div class="provenance-item">
            <span>Source Work ID</span>
            <code>{data.provenance.primaryMapping.sourceWorkId}</code>
          </div>
          <div class="provenance-item">
            <span>Última sincronização</span>
            <strong>{formatAuditDate(data.provenance.primaryMapping.lastSyncedAt)}</strong>
          </div>
          <div class="provenance-item">
            <span>Status</span>
            <strong>{data.provenance.primaryMapping.syncStatus}</strong>
          </div>
          {#if data.provenance.primaryMapping.sourceUrl}
            <a
              class="source-external-link"
              href={data.provenance.primaryMapping.sourceUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              Abrir obra na fonte
              <ExternalLink size={13} />
            </a>
          {:else if data.provenance.primaryMapping.baseUrl}
            <a
              class="source-external-link"
              href={data.provenance.primaryMapping.baseUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              Abrir fonte
              <ExternalLink size={13} />
            </a>
          {/if}
        </div>
      {/if}

      {#if data.provenance.fields.length > 0}
        <div class="metadata-field-provenance" aria-label="Proveniência por campo">
          {#each data.provenance.fields as field (field.field)}
            <div class="metadata-field-source">
              <span>{field.label}</span>
              <strong>{field.source.name}</strong>
              <small>{formatAuditDate(field.updatedAt)}</small>
            </div>
          {/each}
        </div>
      {:else if data.metadataProvenanceAvailable}
        <p class="provenance-empty">Esta obra não possui proveniência de metadados registrada.</p>
      {:else}
        <p class="provenance-empty">A proveniência por campo está temporariamente indisponível; os mappings e fontes abaixo continuam disponíveis.</p>
      {/if}
    </section>
  {/if}

  <!-- Main Work Form -->
  <form class="editor-panel-form" onsubmit={save} oninput={() => (dirty = true)} onchange={() => (dirty = true)}>
    <!-- Cover Section Studio -->
    <div class="cover-studio-row">
      <div class="cover-preview-box">
        {#if cover}
          <img onerror={coverFallback} src={resolveMediaResizeUrl(cover, 325)} alt="Prévia da capa" width="140" height="198" loading="lazy" decoding="async" class="cover-image" />
        {:else}
          <div class="cover-empty-box">
            <BookOpen size={28} />
            <span>Sem capa</span>
          </div>
        {/if}
      </div>

      <div class="cover-actions-col">
        <h3 class="cover-heading">Capa Oficial</h3>
        <p class="cover-hint">
          Selecione uma imagem vertical de alta resolução (proporção aproximada 1:1.4). Formatos suportados: WebP, PNG, JPEG ou GIF animado.
        </p>

        <label class="btn-select-cover" class:disabled={uploading}>
          <UploadCloud size={15} />
          <span>{uploading ? 'Processando capa…' : 'Selecionar Imagem da Capa'}</span>
          <input
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            disabled={uploading}
            onchange={upload}
            style="display:none"
          />
        </label>
      </div>
    </div>

    <!-- Metadata Fields Grid -->
    <div class="fields-grid">
      <!-- Title -->
      <label class="field-wrap col-full">
        <span class="field-label">Título da Obra <strong class="req">*</strong></span>
        <input
          name="title"
          class="field-input"
          bind:value={title}
          oninput={() => {
            if (!data.work) slug = slugify(title);
          }}
          required
          maxlength="200"
          placeholder="Ex: Céu Distante"
        />
      </label>

      <!-- Slug -->
      <label class="field-wrap col-full">
        <span class="field-label">Endereço público (Slug) <strong class="req">*</strong></span>
        <input
          name="slug"
          class="field-input monospace-input"
          bind:value={slug}
          required
          pattern="[a-z0-9]+(-[a-z0-9]+)*"
          placeholder="ex: distante-ceu"
        />
        <small class="field-hint">Endereço permanente da obra: <code>/obra/{slug || 'slug-da-obra'}</code></small>
      </label>

      <!-- Aliases -->
      <label class="field-wrap col-full">
        <span class="field-label">Títulos Alternativos</span>
        <textarea
          name="aliases"
          class="field-textarea"
          rows="2"
          placeholder="Um nome por linha (ex: Distant Sky, Sookhee)"
        >{data.work?.aliases.join('\n') || ''}</textarea>
        <small class="field-hint">Usados para descoberta na busca da plataforma.</small>
      </label>

      <!-- Synopsis -->
      <label class="field-wrap col-full">
        <!-- B-064: optional; 3.8k production works have none, and requiring it blocked fixing any other field. -->
        <span class="field-label">Sinopse da Obra <span class="field-optional">(opcional)</span></span>
        <textarea
          name="synopsis"
          class="field-textarea"
          rows="4"
          maxlength="5000"
          placeholder="Apresentação inicial para os leitores..."
        >{data.work?.synopsis || ''}</textarea>
      </label>

      <!-- Additional Description -->
      <label class="field-wrap col-full">
        <span class="field-label">Descrição Adicional ou Notas</span>
        <textarea
          name="description"
          class="field-textarea"
          rows="3"
          maxlength="10000"
          placeholder="Créditos de tradução, informações contextuais ou avisos..."
        >{data.work?.description || ''}</textarea>
      </label>

      <!-- Author -->
      <label class="field-wrap">
        <span class="field-label">Roteiro / Autor</span>
        <input
          name="author"
          class="field-input"
          value={data.work?.author || ''}
          maxlength="200"
          placeholder="Ex: Inwan Youn"
        />
      </label>

      <!-- Artist -->
      <label class="field-wrap">
        <span class="field-label">Arte / Ilustrador</span>
        <input
          name="artist"
          class="field-input"
          value={data.work?.artist || ''}
          maxlength="200"
          placeholder="Ex: Sunhee Kim"
        />
      </label>

      <!-- Kind / Formato -->
      <label class="field-wrap">
        <span class="field-label">Formato Editorial</span>
        <select name="kind" class="field-select" value={data.work?.kind || 'MANHWA'}>
          <!-- Imported works can be UNKNOWN; without this option the browser picked the first one and Salvar reclassified them silently. -->
          {#if data.work?.kind === 'UNKNOWN'}<option value="UNKNOWN">Não classificado</option>{/if}
          {#each Object.entries(kindLabels) as [val, lbl] (val)}
            <option value={val}>{lbl}</option>
          {/each}
        </select>
      </label>

      <!-- Status -->
      <label class="field-wrap">
        <span class="field-label">Status da Publicação</span>
        <select name="status" class="field-select" value={data.work?.status || 'ONGOING'}>
          {#if data.work?.status === 'UNKNOWN'}<option value="UNKNOWN">Não classificado</option>{/if}
          {#each ['ONGOING', 'COMPLETED', 'HIATUS', 'CANCELLED'] as val (val)}
            <option value={val}>{statusLabels[val]}</option>
          {/each}
        </select>
      </label>

      <!-- Year -->
      <label class="field-wrap">
        <span class="field-label">Ano de Lançamento</span>
        <input
          name="year"
          type="number"
          min="1900"
          max="2200"
          class="field-input"
          value={data.work?.year || ''}
          placeholder="Ex: 2024"
        />
      </label>

      <!-- Age Rating -->
      <label class="field-wrap">
        <span class="field-label">Classificação Indicativa</span>
        <select name="age_rating" class="field-select" value={data.work?.age_rating ?? 12}>
          {#each [0, 10, 12, 14, 16, 18] as val (val)}
            <option value={val}>{val === 0 ? 'Livre' : `${val} anos`}</option>
          {/each}
        </select>
      </label>

      <!-- Content Rating (+18) -->
      <label class="field-wrap col-full">
        <span class="field-label">Classificação Editorial de Conteúdo (+18)</span>
        <select name="content_rating" class="field-select" value={(data.work as any)?.content_rating || 'GENERAL'}>
          <option value="GENERAL">Geral — Recomendado para todos os leitores</option>
          <option value="ADULT_18">Adulto (+18) — Conteúdo adulto/explícito (aplica tags automáticas e blur)</option>
        </select>
        <small class="field-hint">Obras marcadas como Adulto (+18) recebem a tag "Adulto (+18)" (e "Pornhwa" se for Manhwa) e têm capas borradas por padrão para proteção de menores.</small>
      </label>
    </div>

    <!-- Tags & Gêneros Selector -->
    <fieldset class="tags-fieldset">
      <legend class="tags-legend">Gêneros e Categorias Associadas ({selectedTags.length})</legend>
      {#if selectedTags.length}
        <ul class="tag-chips-wrap" aria-label="Selecionadas">
          {#each selectedTags as tag (tag.id)}
            <li>
              <button type="button" class="tag-chip-label active" onclick={() => toggleTag(tag.id)} aria-label={`Remover ${tag.name}`}>
                <span class="tag-prefix">{tag.kind === 'GENRE' ? '◈' : '#'}</span>
                <span class="tag-name">{tag.name}</span>
                <span aria-hidden="true">×</span>
              </button>
            </li>
          {/each}
        </ul>
      {:else}
        <p class="field-hint">Nenhuma tag selecionada.</p>
      {/if}
      <div class="tag-search-row">
        <input type="search" class="field-input" placeholder="Buscar gênero ou tag para adicionar…" bind:value={tagQuery} aria-label="Buscar tag" />
        <select class="field-select" bind:value={tagKind} aria-label="Tipo de tag">
          <option value="ALL">Todos os tipos</option>
          <option value="GENRE">Gêneros</option>
          <option value="TAG">Tags</option>
        </select>
      </div>
      {#if tagQuery.trim()}
        {#if tagMatches.length}
          <ul class="tag-chips-wrap" aria-label="Resultados">
            {#each tagMatches.slice(0, TAG_RESULTS_LIMIT) as tag (tag.id)}
              <li>
                <button type="button" class="tag-chip-label" onclick={() => toggleTag(tag.id)}>
                  <span class="tag-prefix">{tag.kind === 'GENRE' ? '◈' : '#'}</span>
                  <span class="tag-name">{tag.name}</span>
                </button>
              </li>
            {/each}
          </ul>
          {#if tagMatches.length > TAG_RESULTS_LIMIT}
            <p class="field-hint">Mostrando {TAG_RESULTS_LIMIT} resultados — refine a busca.</p>
          {/if}
        {:else}
          <p class="field-hint">Nenhuma tag encontrada para “{tagQuery}”.</p>
        {/if}
      {/if}
    </fieldset>

    <!-- Scans / Tradução Selector -->
    <fieldset class="scans-fieldset">
      <div class="scans-fieldset-header">
        <div>
          <legend class="scans-legend">
            <Users size={15} />
            <span>Scans / Tradução & Créditos</span>
          </legend>
          <p class="scans-subtext">
            Associe as scans parceiras ou a scan oficial Project Nox a esta obra. Obras sem scan selecionada não exibirão scan falsa publicamente.
          </p>
        </div>

        {#if data.work?.id}
          <button
            type="button"
            class="btn-apply-chapters"
            onclick={applyScansToChapters}
            disabled={busy || applyingScans || !selectedScanIds.length}
            title="Replicar imediatamente estas scans para todos os capítulos desta obra"
          >
            <Zap size={14} />
            <span>{applyingScans ? 'Replicando…' : 'Replicar nos Capítulos'}</span>
          </button>
        {/if}
      </div>

      <div class="scans-chips-wrap">
        {#each data.allScans as scan (scan.id)}
          <label class="scan-chip-label" class:active={selectedScanIds.includes(scan.id)} class:is-official={scan.is_official}>
            <input
              type="checkbox"
              bind:group={selectedScanIds}
              value={scan.id}
              class="scan-checkbox"
              onchange={() => {
                if (!selectedScanIds.includes(primaryScanId)) {
                  primaryScanId = selectedScanIds[0] || '';
                }
              }}
            />
            {#if scan.is_official}
              <Shield size={13} class="icon-gold" />
            {/if}
            <span class="scan-name">{scan.name}</span>
            {#if scan.is_official}
              <span class="badge-official-mini">OFICIAL</span>
            {/if}
          </label>
        {/each}

        {#if !data.allScans?.length}
          <p class="no-scans-text">Nenhuma scan cadastrada no sistema. Cadastre na <a href="/admin/scans">Gestão de Scans</a>.</p>
        {/if}
      </div>

      {#if selectedScanIds.length > 1}
        <div class="primary-scan-row">
          <label for="primary-scan-select" class="field-label-sm">Scan Principal (Destaque editorial):</label>
          <select id="primary-scan-select" class="primary-select" bind:value={primaryScanId}>
            {#each data.allScans.filter((s: any) => selectedScanIds.includes(s.id)) as s (s.id)}
              <option value={s.id}>{s.name} {s.is_official ? '(Oficial Nox)' : ''}</option>
            {/each}
          </select>
        </div>
      {/if}

      {#if data.work?.id}
        <div class="scans-options-row">
          <label class="checkbox-option">
            <input type="checkbox" bind:checked={applyToExistingChapters} />
            <span>Replicar estas scans para todos os capítulos existentes ao salvar esta obra</span>
          </label>
        </div>
      {/if}
    </fieldset>

    <!-- Save & Action Footer -->
    <div class="form-actions-footer">
      <button type="submit" class="btn-submit-save" disabled={busy || uploading}>
        {#if saveState === 'saving'}
          <span>Salvando obra…</span>
        {:else if saveState === 'saved'}
          <CheckCircle2 size={16} />
          <span>Obra Salva!</span>
        {:else}
          <Save size={16} />
          <span>{data.work ? 'Salvar Alterações' : 'Cadastrar Obra'}</span>
        {/if}
      </button>

      {#if data.work?.published}
        <button
          type="button"
          class="btn-archive-work"
          onclick={archive}
          disabled={busy}
          title="Arquivar obra e ocultar do catálogo público"
        >
          <Archive size={15} />
          <span>Arquivar Obra</span>
        </button>
      {/if}
    </div>
  </form>

  <!-- Delete Safety Component (Admin Only) -->
  {#if data.role === 'ADMIN' && data.work}
    <div class="admin-danger-zone">
      <DeleteContent id={data.work.id} label={data.work.title} kind="work" destination="/admin/obras" />
    </div>
  {/if}

  <!-- Chapters Section -->
  {#if data.work}
    <section class="chapters-section" id="capitulos">
      <div class="chapters-header">
        <div class="chapters-title-cluster">
          <div class="chapters-title-row">
            <h2 class="chapters-title">Capítulos</h2>
            <span class="chapters-count-pill">{data.chapters.length}</span>
          </div>
          <span class="chapters-subtitle">Acompanhe páginas, rascunhos e publicação da obra</span>
        </div>

        <div class="chapters-action-buttons">
          <button
            type="button"
            class="btn-batch-zip"
            onclick={() => (showBatchModal = true)}
          >
            <FolderArchive size={15} />
            <span>Importar Lote (ZIP)</span>
          </button>
          <a
            href={`${adminWorkHref(data.work)}/capitulos/novo`}
            class="btn-add-chapter"
          >
            <Plus size={15} />
            <span>Adicionar Capítulo</span>
          </a>
        </div>
      </div>

      {#if data.chapters.length > 0}
        <div class="chapter-search-row">
          <input
            type="search"
            class="field-input"
            placeholder="Buscar por número ou título…"
            aria-label="Buscar capítulo"
            bind:value={chapterQuery}
            oninput={() => (chapterLimit = CHAPTER_PAGE)}
          />
          <span class="field-hint">{filteredChapters.length} de {data.chapters.length}</span>
        </div>
        <div class="chapters-table-card">
          <table class="chapters-table">
            <thead>
              <tr>
                <th>Capítulo</th>
                <th>Fonte</th>
                <th>Status</th>
                <th>Data</th>
                <th class="th-action">Ação</th>
              </tr>
            </thead>
            <tbody>
              {#each shownChapters as ch (ch.id)}
                <tr class="chapter-row">
                  <td class="td-ch-title">
                    <strong class="ch-num">Capítulo {chapterIdentityLabel(ch)}</strong>
                    {#if ch.title}
                      <span class="ch-desc">— {ch.title}</span>
                    {/if}
                  </td>
                  <td class="td-ch-source">
                    {#if data.chapterProvenance[ch.id]}
                      {@const provenance = data.chapterProvenance[ch.id]}
                      <details class="chapter-provenance-details">
                        <summary>
                          <span class="source-badge">{provenance.name}</span>
                        </summary>
                        <div class="chapter-provenance-card">
                          <dl>
                            <div>
                              <dt>Fonte</dt>
                              <dd>{provenance.name} <code>{provenance.id}</code></dd>
                            </div>
                            <div>
                              <dt>Source Chapter ID</dt>
                              <dd><code>{provenance.sourceChapterId}</code></dd>
                            </div>
                            <div>
                              <dt>Capítulo canônico</dt>
                              <dd><code>{provenance.canonicalChapterId}</code></dd>
                            </div>
                            <div>
                              <dt>Work ID</dt>
                              <dd><code>{provenance.workId}</code></dd>
                            </div>
                            <div>
                              <dt>Importado em</dt>
                              <dd>{formatAuditDate(provenance.importedAt)}</dd>
                            </div>
                            <div>
                              <dt>Mapping</dt>
                              <dd>{provenance.status}{provenance.pageProvider ? ' · provedor de páginas' : ''}</dd>
                            </div>
                          </dl>
                          {#if provenance.sourceUrl}
                            <a class="source-detail-link" href={provenance.sourceUrl} target="_blank" rel="noopener noreferrer">
                              Abrir capítulo na fonte <ExternalLink size={12} />
                            </a>
                          {/if}
                          {#if provenance.alternatives.length > 0}
                            <div class="source-alternatives">
                              <span>Outras fontes registradas:</span>
                              {#each provenance.alternatives as alternative (alternative.mappingId)}
                                <span class="source-badge source-badge-muted">{alternative.name}</span>
                              {/each}
                            </div>
                          {/if}
                        </div>
                      </details>
                    {:else}
                      <span class="source-unavailable">Não registrado</span>
                    {/if}
                  </td>
                  <td class="td-ch-status">
                    {#if ch.published_at}
                      <span class="status-badge status-live">
                        <CheckCircle2 size={11} />
                        <span>Publicado</span>
                      </span>
                    {:else}
                      <span class="status-badge status-draft">
                        <Clock size={11} />
                        <span>Rascunho</span>
                      </span>
                    {/if}
                  </td>
                  <td class="td-ch-date">
                    <span>{ch.published_at ? new Date(ch.published_at).toLocaleDateString('pt-BR') : '—'}</span>
                  </td>
                  <td class="td-ch-action">
                    <a
                      href={adminChapterHref(data.work, ch)}
                      class="btn-open-editor"
                    >
                      <span>Abrir Editor</span>
                      <ArrowRight size={13} />
                    </a>
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
          {#if !filteredChapters.length}
            <p class="field-hint">Nenhum capítulo encontrado para “{chapterQuery}”.</p>
          {/if}
        </div>
        <div class="chapters-mobile-list" data-testid="chapters-mobile-cards">
          {#each shownChapters as ch (ch.id)}
            <article class="chapter-mobile-card">
              <div class="chapter-mobile-top">
                <div class="chapter-mobile-heading">
                  <strong class="ch-num">Capítulo {chapterIdentityLabel(ch)}</strong>
                  {#if ch.title}
                    <span class="chapter-mobile-title">{ch.title}</span>
                  {/if}
                </div>
                {#if ch.published_at}
                  <span class="status-badge status-live">
                    <CheckCircle2 size={11} />
                    <span>Publicado</span>
                  </span>
                {:else}
                  <span class="status-badge status-draft">
                    <Clock size={11} />
                    <span>Rascunho</span>
                  </span>
                {/if}
              </div>

              <div class="chapter-mobile-meta">
                <span>Data: <strong>{ch.published_at ? new Date(ch.published_at).toLocaleDateString('pt-BR') : '—'}</strong></span>
                {#if data.chapterProvenance[ch.id]}
                  {@const provenance = data.chapterProvenance[ch.id]}
                  <details class="chapter-provenance-details chapter-mobile-provenance">
                    <summary>
                      <span class="source-badge">{provenance.name}</span>
                    </summary>
                    <div class="chapter-provenance-card">
                      <dl>
                        <div>
                          <dt>Fonte</dt>
                          <dd>{provenance.name} <code>{provenance.id}</code></dd>
                        </div>
                        <div>
                          <dt>Source Chapter ID</dt>
                          <dd><code>{provenance.sourceChapterId}</code></dd>
                        </div>
                        <div>
                          <dt>Capítulo canônico</dt>
                          <dd><code>{provenance.canonicalChapterId}</code></dd>
                        </div>
                        <div>
                          <dt>Importado em</dt>
                          <dd>{formatAuditDate(provenance.importedAt)}</dd>
                        </div>
                      </dl>
                      {#if provenance.sourceUrl}
                        <a class="source-detail-link" href={provenance.sourceUrl} target="_blank" rel="noopener noreferrer">
                          Abrir capítulo na fonte <ExternalLink size={12} />
                        </a>
                      {/if}
                    </div>
                  </details>
                {:else}
                  <span class="source-unavailable">Fonte: Não registrado</span>
                {/if}
              </div>

              <a
                href={adminChapterHref(data.work, ch)}
                class="btn-open-editor chapter-mobile-action"
              >
                <span>Abrir Editor</span>
                <ArrowRight size={14} />
              </a>
            </article>
          {/each}
          {#if !filteredChapters.length}
            <p class="field-hint">Nenhum capítulo encontrado para “{chapterQuery}”.</p>
          {/if}
        </div>
        {#if filteredChapters.length > chapterLimit}
          <button type="button" class="btn-add-chapter" onclick={() => (chapterLimit += CHAPTER_PAGE)}>
            Mostrar mais capítulos ({filteredChapters.length - chapterLimit} restantes)
          </button>
        {/if}
      {:else}
        <div class="empty-chapters-card">
          <BookOpen size={30} class="empty-ch-icon" />
          <h3>Nenhum capítulo cadastrado ainda</h3>
          <p>Adicione o primeiro capítulo para iniciar a leitura desta obra.</p>
          <div class="empty-action-row">
            <button
              type="button"
              class="btn-batch-zip"
              onclick={() => (showBatchModal = true)}
            >
              <FolderArchive size={15} />
              <span>Importar Lote (ZIP)</span>
            </button>
            <a
              href={`${adminWorkHref(data.work)}/capitulos/novo`}
              class="btn-primary-add-first"
            >
              <Plus size={15} />
              <span>Cadastrar Capítulo 1</span>
            </a>
          </div>
        </div>
      {/if}
    </section>
  {/if}

  {#if showBatchModal && data.work}
    <BatchChapterModal
      work={{ id: String(data.work.id ?? ''), title: String(data.work.title ?? '') }}
      existingChapters={data.chapters}
      onClose={() => (showBatchModal = false)}
      onBackgroundStarted={() => void refreshUploadJobs()}
      onSuccess={async () => {
        showBatchModal = false;
        await refreshUploadJobs();
        await Promise.all([invalidate('admin:work'), invalidate('admin:layout')]);
      }}
    />
  {/if}
</div>

<style>
  .btn-copy {
    margin-left: 8px;
    padding: 2px 10px;
    font-size: 12px;
    border: 1px solid var(--border-color, #444);
    border-radius: 6px;
    background: transparent;
    color: inherit;
    cursor: pointer;
    min-height: 32px;
  }
  .copy-msg {
    margin-left: 8px;
    font-size: 12px;
    overflow-wrap: anywhere;
  }
  .work-editor-shell {
    display: flex;
    flex-direction: column;
    gap: 22px;
    width: 100%;
    max-width: 1100px;
  }

  /* Breadcrumb */
  .breadcrumb-bar {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12.5px;
  }

  .breadcrumb-link {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: #98a2b8;
    text-decoration: none;
    font-weight: 600;
    transition: color 0.2s ease;
  }

  .breadcrumb-link:hover {
    color: #dfc28d;
  }

  .breadcrumb-sep {
    color: #4b5263;
  }

  .breadcrumb-current {
    color: #e2e7f2;
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  /* Page Header */
  .page-header {
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    gap: 16px;
    padding-bottom: 18px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  }

  .header-titles {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .eyebrow {
    font-size: 11px;
    font-weight: 750;
    color: #dfc28d;
    letter-spacing: 0.12em;
    text-transform: uppercase;
  }

  .page-title {
    margin: 0;
    font-family: var(--font-heading, 'Manrope', sans-serif);
    font-size: clamp(1.6rem, 2.8vw, 2.1rem);
    font-weight: 800;
    color: #ffffff;
    letter-spacing: -0.02em;
  }

  .slug-preview {
    font-size: 12px;
    color: #7b8396;
    font-family: monospace;
  }

  .btn-view-public {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 8px 14px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.1);
    color: #d5d9e6;
    font-size: 12px;
    font-weight: 600;
    text-decoration: none;
    transition: all 0.2s ease;
  }

  .btn-view-public:hover {
    background: rgba(223, 194, 141, 0.12);
    border-color: rgba(223, 194, 141, 0.35);
    color: #dfc28d;
  }

  .btn-prioritize-importer {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 8px 14px;
    border-radius: 8px;
    background: rgba(245, 158, 11, 0.12);
    border: 1px solid rgba(245, 158, 11, 0.3);
    color: #fbbf24;
    font-size: 12px;
    font-weight: 700;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .btn-prioritize-importer:hover:not(:disabled) {
    background: rgba(245, 158, 11, 0.25);
    border-color: rgba(245, 158, 11, 0.6);
    transform: translateY(-1px);
  }

  .btn-prioritize-importer:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  /* Notice */
  .notice-banner {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 12px 16px;
    border-radius: 9px;
    background: rgba(56, 189, 248, 0.1);
    border: 1px solid rgba(56, 189, 248, 0.3);
    color: #7dd3fc;
    font-size: 13px;
  }

  .notice-banner.notice-success {
    background: rgba(16, 185, 129, 0.1);
    border-color: rgba(16, 185, 129, 0.35);
    color: #6ee7b7;
  }

  .notice-banner.notice-error {
    background: rgba(239, 68, 68, 0.1);
    border-color: rgba(239, 68, 68, 0.35);
    color: #fca5a5;
  }

  /* Form Container */
  .editor-panel-form {
    display: flex;
    flex-direction: column;
    gap: 28px;
    background: rgba(13, 16, 26, 0.7);
    border: 1px solid rgba(255, 255, 255, 0.07);
    border-radius: 14px;
    padding: 26px;
    backdrop-filter: blur(14px);
  }

  /* Cover Studio */
  .cover-studio-row {
    display: flex;
    align-items: center;
    gap: 24px;
    padding-bottom: 24px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.06);
  }

  .cover-preview-box {
    width: 140px;
    max-width: 100%;
    height: auto;
    aspect-ratio: 140 / 198;
    border-radius: 10px;
    overflow: hidden;
    background: #121420;
    border: 1px solid rgba(255, 255, 255, 0.1);
    flex-shrink: 0;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.6);
  }

  .cover-image {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }

  .cover-empty-box {
    width: 100%;
    height: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 8px;
    color: #646b80;
    font-size: 11px;
    font-weight: 600;
    border: 1px dashed rgba(255, 255, 255, 0.12);
    border-radius: 10px;
  }

  .cover-actions-col {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .cover-heading {
    margin: 0;
    font-size: 15px;
    font-weight: 750;
    color: #ffffff;
  }

  .cover-hint {
    margin: 0;
    font-size: 12px;
    color: #7b8396;
    max-width: 480px;
    line-height: 1.5;
  }

  .btn-select-cover {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 9px 16px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.14);
    color: #ffffff;
    font-size: 12px;
    font-weight: 650;
    cursor: pointer;
    width: fit-content;
    margin-top: 4px;
    transition: all 0.2s ease;
  }

  .btn-select-cover:hover {
    background: rgba(223, 194, 141, 0.15);
    border-color: rgba(223, 194, 141, 0.35);
    color: #dfc28d;
  }

  .btn-select-cover.disabled {
    opacity: 0.5;
    pointer-events: none;
  }

  /* Fields Grid */
  .fields-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 18px 20px;
  }

  .col-full {
    grid-column: 1 / -1;
  }

  .field-wrap {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .field-label {
    font-size: 12px;
    font-weight: 650;
    color: #b5bdd0;
  }

  .req {
    color: #f43f5e;
  }

  .field-input,
  .field-select,
  .field-textarea {
    background: rgba(20, 24, 38, 0.8);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 8px;
    padding: 10px 14px;
    color: #ffffff;
    font-size: 13px;
    outline: none;
    transition: all 0.2s ease;
    font-family: inherit;
  }

  .field-input:focus,
  .field-select:focus,
  .field-textarea:focus {
    border-color: rgba(223, 194, 141, 0.45);
    box-shadow: 0 0 14px rgba(223, 194, 141, 0.15);
    background: rgba(24, 30, 48, 0.95);
  }

  .monospace-input {
    font-family: monospace;
    color: #cbb4ff;
  }

  .field-textarea {
    resize: vertical;
    line-height: 1.6;
  }

  .field-hint {
    font-size: 11px;
    color: #646b80;
  }

  .field-hint code {
    color: #dfc28d;
    background: rgba(223, 194, 141, 0.08);
    padding: 1px 4px;
    border-radius: 4px;
  }

  /* Tags Fieldset */
  .tags-fieldset {
    min-inline-size: 0; /* fieldset defaults to min-content: overflowed at 200% zoom */
    border: 1px solid rgba(255, 255, 255, 0.06);
    border-radius: 10px;
    padding: 14px 18px 18px;
    background: rgba(18, 22, 34, 0.4);
  }

  .tags-legend {
    font-size: 11.5px;
    font-weight: 700;
    color: #8c93a8;
    padding: 0 8px;
    letter-spacing: 0.04em;
  }

  .tag-chips-wrap {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 6px;
  }

  .tag-chip-label {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 11px;
    border-radius: 6px;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.08);
    font-size: 11.5px;
    color: #98a2b8;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .tag-chip-label:hover {
    background: rgba(255, 255, 255, 0.08);
    color: #ffffff;
  }

  .tag-chip-label.active {
    background: rgba(181, 154, 245, 0.15);
    border-color: rgba(181, 154, 245, 0.4);
    color: #ffffff;
    font-weight: 600;
  }


  .tag-prefix {
    color: #dfc28d;
    font-size: 10px;
  }

  /* Scans Fieldset */
  .scans-fieldset {
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 12px;
    padding: 16px 20px 20px;
    background: rgba(18, 22, 34, 0.5);
    display: flex;
    flex-direction: column;
    gap: 14px;
    min-inline-size: 0; /* fieldset defaults to min-content and overflowed narrow screens at 200% zoom */
  }

  .scans-fieldset-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 16px;
    flex-wrap: wrap;
  }

  .scans-legend {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 12.5px;
    font-weight: 750;
    color: #dfc28d;
    letter-spacing: 0.02em;
    padding: 0 4px;
  }

  .scans-subtext {
    font-size: 12px;
    color: #8c899e;
    margin: 4px 0 0;
  }

  .btn-apply-chapters {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 7px 14px;
    border-radius: 8px;
    background: rgba(139, 92, 246, 0.15);
    border: 1px solid rgba(139, 92, 246, 0.4);
    color: #c4b5fd;
    font-size: 11.5px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .btn-apply-chapters:hover:not(:disabled) {
    background: rgba(139, 92, 246, 0.25);
    border-color: rgba(139, 92, 246, 0.6);
    color: #ffffff;
  }

  .btn-apply-chapters:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .scans-chips-wrap {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }

  .scan-chip-label {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 6px 13px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.08);
    font-size: 12px;
    color: #b5b1c7;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .scan-chip-label:hover {
    background: rgba(255, 255, 255, 0.08);
    color: #ffffff;
  }

  .scan-chip-label.active {
    background: rgba(139, 92, 246, 0.18);
    border-color: rgba(139, 92, 246, 0.5);
    color: #ffffff;
    font-weight: 600;
  }

  .scan-chip-label.is-official {
    border-color: rgba(201, 170, 115, 0.3);
  }

  .scan-chip-label.is-official.active {
    background: rgba(201, 170, 115, 0.18);
    border-color: rgba(201, 170, 115, 0.6);
    color: #fef08a;
  }

  .scan-checkbox {
    accent-color: #8b5cf6;
    cursor: pointer;
  }

  :global(.icon-gold) {
    color: #dfc28d;
  }

  .badge-official-mini {
    font-size: 8.5px;
    font-weight: 800;
    padding: 1px 4px;
    border-radius: 3px;
    background: rgba(201, 170, 115, 0.2);
    color: #dfc28d;
    border: 1px solid rgba(201, 170, 115, 0.4);
    letter-spacing: 0.06em;
  }

  .no-scans-text {
    font-size: 12px;
    color: #8c899e;
    margin: 0;
  }

  .no-scans-text a {
    color: #c4b5fd;
  }

  .primary-scan-row {
    display: flex;
    align-items: center;
    gap: 12px;
    padding-top: 6px;
    flex-wrap: wrap;
  }

  .field-label-sm {
    font-size: 12px;
    font-weight: 600;
    color: #dfc28d;
  }

  .primary-select {
    background: rgba(0, 0, 0, 0.4);
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 8px;
    padding: 6px 12px;
    color: #ffffff;
    font-size: 12px;
    outline: none;
  }

  .scans-options-row {
    padding-top: 4px;
  }

  .checkbox-option {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 12px;
    color: #b5b1c7;
    cursor: pointer;
  }

  .checkbox-option input {
    accent-color: #8b5cf6;
    cursor: pointer;
  }

  /* Footer Actions */
  .form-actions-footer {
    display: flex;
    align-items: center;
    gap: 12px;
    padding-top: 18px;
    border-top: 1px solid rgba(255, 255, 255, 0.06);
    flex-wrap: wrap;
  }

  .btn-submit-save {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 10px 22px;
    border-radius: 9px;
    background: linear-gradient(135deg, #dfc28d 0%, #c49c5e 100%);
    color: #0d0c14;
    font-size: 13px;
    font-weight: 750;
    border: none;
    cursor: pointer;
    box-shadow: 0 4px 18px rgba(223, 194, 141, 0.35);
    transition: all 0.2s ease;
  }

  .btn-submit-save:hover:not(:disabled) {
    transform: translateY(-2px);
    box-shadow: 0 6px 24px rgba(223, 194, 141, 0.5);
  }

  .btn-submit-save:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  .btn-archive-work {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 10px 16px;
    border-radius: 9px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.1);
    color: #c5cbd8;
    font-size: 12.5px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .btn-archive-work:hover:not(:disabled) {
    background: rgba(239, 68, 68, 0.12);
    border-color: rgba(239, 68, 68, 0.3);
    color: #fca5a5;
  }

  .admin-danger-zone {
    margin-top: 4px;
  }

  /* Chapters Section */
  .chapters-section {
    scroll-margin-top: 96px;
    display: flex;
    flex-direction: column;
    gap: 16px;
    margin-top: 12px;
  }

  .chapters-header {
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    gap: 14px;
    padding-bottom: 14px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  }

  .chapters-title-cluster {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }

  .chapters-title-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .chapters-title {
    margin: 0;
    font-family: var(--font-heading, 'Manrope', sans-serif);
    font-size: 18px;
    font-weight: 800;
    color: #ffffff;
  }

  .chapters-count-pill {
    font-size: 11px;
    font-weight: 750;
    padding: 1px 7px;
    border-radius: 999px;
    background: rgba(181, 154, 245, 0.15);
    color: #cbb4ff;
    border: 1px solid rgba(181, 154, 245, 0.3);
  }

  .chapters-subtitle {
    font-size: 12px;
    color: #7b8396;
  }

  .chapters-action-buttons {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }

  .btn-batch-zip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 8px 14px;
    border-radius: 8px;
    background: rgba(181, 154, 245, 0.12);
    border: 1px solid rgba(181, 154, 245, 0.3);
    color: #e2d9fc;
    font-size: 12px;
    font-weight: 700;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .btn-batch-zip:hover {
    background: rgba(181, 154, 245, 0.22);
    border-color: rgba(181, 154, 245, 0.5);
    color: #ffffff;
  }

  .btn-add-chapter {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 8px 14px;
    border-radius: 8px;
    background: rgba(223, 194, 141, 0.12);
    border: 1px solid rgba(223, 194, 141, 0.3);
    color: #dfc28d;
    font-size: 12px;
    font-weight: 700;
    text-decoration: none;
    transition: all 0.2s ease;
  }

  .btn-add-chapter:hover {
    background: rgba(223, 194, 141, 0.22);
    border-color: rgba(223, 194, 141, 0.5);
  }

  .empty-action-row {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-top: 6px;
    flex-wrap: wrap;
    justify-content: center;
  }

  /* Internal provenance — rendered only by the staff-only /admin route. */
  .provenance-panel {
    padding: 18px;
    border: 1px solid rgba(223, 194, 141, 0.2);
    border-radius: 12px;
    background: linear-gradient(135deg, rgba(223, 194, 141, 0.075), rgba(13, 16, 26, 0.72));
  }

  .provenance-heading {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 14px;
  }

  .provenance-heading h2 {
    margin: 3px 0 0;
    color: #f7f8fc;
    font-size: 16px;
  }

  .provenance-primary-grid {
    display: flex;
    flex-wrap: wrap;
    gap: 10px 18px;
    align-items: end;
    margin-top: 16px;
  }

  .provenance-item {
    display: grid;
    gap: 3px;
    min-width: 135px;
  }

  .provenance-item > span,
  .metadata-field-source > span,
  .chapter-provenance-card dt {
    color: #8c93a8;
    font-size: 10px;
    font-weight: 750;
    letter-spacing: 0.045em;
    text-transform: uppercase;
  }

  .provenance-item strong {
    color: #dce2ee;
    font-size: 12px;
  }

  .provenance-item code,
  .chapter-provenance-card code {
    max-width: 260px;
    overflow-wrap: anywhere;
    color: #b6bfd2;
    font-size: 11px;
  }

  .source-badge {
    display: inline-flex;
    align-items: center;
    width: fit-content;
    max-width: min(160px, 100%);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    padding: 3px 7px;
    border: 1px solid rgba(223, 194, 141, 0.32);
    border-radius: 999px;
    color: #f1d59d;
    background: rgba(223, 194, 141, 0.11);
    font-size: 10.5px;
    font-weight: 700;
  }

  .source-badge-muted {
    border-color: rgba(151, 163, 184, 0.3);
    color: #b4bdcd;
    background: rgba(151, 163, 184, 0.09);
  }

  .source-external-link,
  .source-detail-link {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    width: fit-content;
    color: #dfc28d;
    font-size: 11px;
    font-weight: 700;
    text-decoration: none;
  }

  .source-external-link:hover,
  .source-detail-link:hover {
    color: #fff0c8;
    text-decoration: underline;
  }

  .metadata-field-provenance {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(145px, 1fr));
    gap: 8px;
    margin-top: 15px;
  }

  .metadata-field-source {
    display: grid;
    gap: 2px;
    min-width: 0;
    padding: 9px 10px;
    border-radius: 8px;
    background: rgba(5, 8, 16, 0.3);
  }

  .metadata-field-source strong {
    overflow: hidden;
    color: #e4e8f1;
    font-size: 12px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .metadata-field-source small {
    overflow: hidden;
    color: #798397;
    font-size: 10px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .provenance-empty,
  .source-unavailable {
    color: #8891a4;
    font-size: 11px;
  }

  .provenance-empty {
    margin: 13px 0 0;
  }

  /* Chapters Table */
  .chapters-table-card {
    background: rgba(13, 16, 26, 0.7);
    border: 1px solid rgba(255, 255, 255, 0.07);
    border-radius: 12px;
    overflow: visible;
    backdrop-filter: blur(14px);
  }

  .chapters-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 13px;
  }

  .chapters-table th {
    background: rgba(18, 22, 34, 0.6);
    padding: 11px 16px;
    text-align: left;
    font-size: 11px;
    font-weight: 700;
    color: #7b8396;
    border-bottom: 1px solid rgba(255, 255, 255, 0.07);
  }

  .chapter-row {
    border-bottom: 1px solid rgba(255, 255, 255, 0.04);
    transition: background 0.15s ease;
  }

  .chapter-row:hover {
    background: rgba(22, 28, 44, 0.4);
  }

  .chapter-row:last-child {
    border-bottom: none;
  }

  .chapters-table td {
    padding: 12px 16px;
    vertical-align: middle;
  }

  .td-ch-title {
    color: #ffffff;
  }

  .td-ch-source {
    min-width: 112px;
  }

  .chapter-provenance-details {
    position: relative;
  }

  .chapter-provenance-details summary {
    width: fit-content;
    cursor: pointer;
    list-style: none;
  }

  .chapter-provenance-details summary::-webkit-details-marker {
    display: none;
  }

  .chapter-provenance-details[open] .source-badge {
    border-color: rgba(255, 240, 200, 0.6);
    background: rgba(223, 194, 141, 0.2);
  }

  .chapter-provenance-card {
    position: absolute;
    z-index: 5;
    top: calc(100% + 8px);
    left: 0;
    width: min(340px, calc(100vw - 80px));
    padding: 12px;
    border: 1px solid rgba(223, 194, 141, 0.28);
    border-radius: 9px;
    background: #141a28;
    box-shadow: 0 16px 32px rgba(0, 0, 0, 0.38);
  }

  .chapter-provenance-card dl {
    display: grid;
    gap: 8px;
    margin: 0;
  }

  .chapter-provenance-card dl > div {
    display: grid;
    grid-template-columns: 115px minmax(0, 1fr);
    gap: 8px;
  }

  .chapter-provenance-card dd {
    min-width: 0;
    margin: 0;
    overflow-wrap: anywhere;
    color: #d9dfeb;
    font-size: 11px;
  }

  .source-detail-link {
    margin-top: 10px;
  }

  .source-alternatives {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px;
    margin-top: 10px;
    color: #99a3b7;
    font-size: 10px;
  }

  .ch-num {
    color: #ffffff;
    font-weight: 750;
  }

  .ch-desc {
    color: #8c93a8;
    margin-left: 4px;
  }

  .status-badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 8px;
    border-radius: 5px;
    font-size: 11px;
    font-weight: 650;
  }

  .status-live {
    background: rgba(16, 185, 129, 0.1);
    border: 1px solid rgba(16, 185, 129, 0.3);
    color: #6ee7b7;
  }

  .status-draft {
    background: rgba(245, 158, 11, 0.1);
    border: 1px solid rgba(245, 158, 11, 0.3);
    color: #fbbf24;
  }

  .th-action,
  .td-ch-action {
    text-align: right;
  }

  .btn-open-editor {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 5px 11px;
    border-radius: 6px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.09);
    color: #d2d8e6;
    font-size: 11.5px;
    font-weight: 600;
    text-decoration: none;
    transition: all 0.2s ease;
  }

  .btn-open-editor:hover {
    background: rgba(223, 194, 141, 0.15);
    border-color: rgba(223, 194, 141, 0.35);
    color: #dfc28d;
    transform: translateX(2px);
  }

  /* Empty Chapters Card */
  .empty-chapters-card {
    padding: 40px 20px;
    text-align: center;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
    border-radius: 12px;
    background: rgba(13, 16, 26, 0.4);
    border: 1px dashed rgba(255, 255, 255, 0.08);
  }

  :global(.empty-ch-icon) {
    color: #dfc28d;
  }

  .empty-chapters-card h3 {
    margin: 0;
    font-size: 15px;
    font-weight: 750;
    color: #ffffff;
  }

  .empty-chapters-card p {
    margin: 0;
    font-size: 12px;
    color: #7b8396;
  }

  .btn-primary-add-first {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 8px 16px;
    border-radius: 8px;
    background: rgba(223, 194, 141, 0.15);
    border: 1px solid rgba(223, 194, 141, 0.35);
    color: #dfc28d;
    font-size: 12px;
    font-weight: 700;
    text-decoration: none;
    margin-top: 4px;
    transition: all 0.2s ease;
  }

  .btn-primary-add-first:hover {
    background: rgba(223, 194, 141, 0.25);
  }

  .chapters-mobile-list {
    display: none;
  }

  @media (max-width: 768px) {
    .provenance-panel {
      padding: 14px;
    }

    .provenance-heading {
      align-items: flex-start;
      flex-direction: column;
    }

    .provenance-primary-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      width: 100%;
    }

    .provenance-item {
      min-width: 0;
    }

    .metadata-field-provenance {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }

    .chapters-table-card {
      display: none;
    }

    .chapters-mobile-list {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .chapter-mobile-card {
      background: rgba(15, 20, 34, 0.72);
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 12px;
      padding: 12px 14px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .chapter-mobile-top {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 10px;
    }

    .chapter-mobile-heading {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 0;
    }

    .chapter-mobile-title {
      font-size: 0.82rem;
      color: #98a2b8;
      overflow-wrap: anywhere;
    }

    .chapter-mobile-meta {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 0.8rem;
      color: #98a2b8;
    }

    .chapter-mobile-provenance {
      width: 100%;
    }

    .chapter-mobile-provenance .chapter-provenance-card {
      position: static;
      width: 100%;
      min-width: 0;
      margin-top: 8px;
      box-sizing: border-box;
    }

    .chapter-mobile-action {
      width: 100%;
      min-height: 40px;
      justify-content: center;
      box-sizing: border-box;
    }

    .page-header {
      flex-direction: column;
      align-items: flex-start;
      gap: 14px;
    }

    .btn-copy {
      margin-left: 0;
    }

    .header-actions {
      width: 100%;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .btn-prioritize-importer,
    .btn-view-public {
      width: 100%;
      justify-content: center;
      box-sizing: border-box;
    }

    .cover-studio-row {
      flex-direction: column;
      align-items: center;
      text-align: center;
      padding: 20px 14px;
    }

    .cover-preview-box {
      margin: 0 auto;
    }

    .cover-actions-col {
      align-items: center;
      width: 100%;
    }

    .btn-select-cover {
      width: 100%;
      justify-content: center;
      box-sizing: border-box;
    }

    .fields-grid {
      grid-template-columns: 1fr;
      gap: 16px;
      width: 100%;
    }

    .field-wrap {
      width: 100%;
      min-width: 0;
      box-sizing: border-box;
    }

    .field-input,
    .field-textarea,
    .field-select {
      width: 100%;
      max-width: 100%;
      box-sizing: border-box;
      font-size: 15px;
    }

    .tag-chips-wrap {
      max-height: 250px;
      overflow-y: auto;
      gap: 8px;
    }

    .tag-chip-label {
      padding: 7px 12px;
      font-size: 12.5px;
    }

    .form-actions-footer {
      flex-direction: column;
      width: 100%;
      gap: 10px;
    }

    .btn-submit-save,
    .btn-archive-work {
      width: 100%;
      justify-content: center;
      box-sizing: border-box;
    }

    .chapters-header {
      flex-direction: column;
      align-items: stretch;
      gap: 14px;
    }

    .chapters-action-buttons {
      flex-direction: column;
      width: 100%;
      gap: 8px;
    }

    .btn-batch-zip,
    .btn-add-chapter {
      width: 100%;
      justify-content: center;
      box-sizing: border-box;
    }
  }
  .tag-search-row { display: grid; grid-template-columns: 1fr auto; gap: 8px; margin: 12px 0 8px; }
  ul.tag-chips-wrap { list-style: none; margin: 0; padding: 0; }
  .chapter-search-row { display: flex; gap: 10px; align-items: center; margin: 0 0 12px; }
  .chapter-search-row .field-input { flex: 1; min-width: 0; }
  button.tag-chip-label { font: inherit; min-height: 36px; cursor: pointer; }
  @media (max-width: 480px) { .tag-search-row { grid-template-columns: 1fr; } }
  .history-panel summary {
    cursor: pointer;
    list-style: revert;
  }

  .history-title {
    display: inline;
    font-size: 1rem;
    margin: 0;
  }

  .history-empty {
    color: #98a2b8;
    font-size: 0.85rem;
  }

  .history-list {
    margin: 12px 0 0;
    padding-left: 18px;
    display: grid;
    gap: 8px;
    font-size: 0.85rem;
  }

  .history-list li {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 10px;
    overflow-wrap: anywhere;
  }

  .history-list time {
    color: #98a2b8;
  }
  .field-optional {
    font-weight: 400;
    color: #98a2b8;
  }

  .bg-job-banner {
    margin-bottom: 14px;
    padding: 12px 14px;
    border-radius: 12px;
    background: rgba(15, 20, 34, 0.9);
    border: 1px solid rgba(181, 154, 245, 0.25);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .bg-job-banner.is-active {
    border-color: rgba(139, 92, 246, 0.55);
    background: rgba(139, 92, 246, 0.08);
  }
  .bg-job-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    font-size: 0.86rem;
    color: #f1f5f9;
  }
  .bg-job-sub {
    display: block;
    font-size: 0.78rem;
    color: #94a3b8;
    margin-top: 2px;
  }
  .btn-cancel-bg-job {
    padding: 6px 12px;
    border-radius: 8px;
    border: 1px solid rgba(248, 113, 113, 0.45);
    background: rgba(248, 113, 113, 0.12);
    color: #fecaca;
    font-size: 0.78rem;
    font-weight: 600;
    cursor: pointer;
  }
  .bg-job-bar {
    height: 6px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.08);
    overflow: hidden;
  }
  .bg-job-bar-fill {
    height: 100%;
    background: linear-gradient(90deg, #8b5cf6, #34d399);
    transition: width 0.3s ease;
  }
  @media (max-width: 300px) {
    .btn-apply-chapters,
    .scan-chip-label {
      max-width: 100%;
      flex-wrap: wrap;
      white-space: normal;
    }
    .scan-name {
      min-width: 0;
      overflow-wrap: anywhere;
    }
  }
</style>
