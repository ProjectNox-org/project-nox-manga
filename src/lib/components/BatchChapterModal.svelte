<script lang="ts">
  import { onDestroy } from 'svelte';
  import type { ExistingChapter } from '$lib/batch-chapters';
  import { modalScrollLock } from '$lib/actions/modal-scroll-lock';
  import {
    FolderArchive,
    UploadCloud,
    CheckCircle2,
    AlertCircle,
    AlertTriangle,
    Loader2,
    X,
    Play,
    Check,
    Server,
    Sparkles
  } from '@lucide/svelte';

  interface PlannedChapterRow {
    id: string;
    sort_index: number;
    source_label: string;
    source_kind: 'folder' | 'nested_zip' | 'loose';
    display_number: string | null;
    chapter_kind: 'chapter' | 'special';
    title: string;
    page_count: number;
    processed_pages: number;
    plan_status: 'new' | 'existing' | 'empty_draft' | 'conflict';
    action: 'publish' | 'replace' | 'skip' | 'conflict';
    status: 'PENDING' | 'PROCESSING' | 'DONE' | 'SKIPPED' | 'FAILED' | 'CANCELED';
    error_message?: string | null;
    selected: boolean;
  }

  interface JobStatusSnapshot {
    id: string;
    status: string;
    total_chapters: number;
    processed_chapters: number;
    published_chapters: number;
    replaced_chapters: number;
    skipped_chapters: number;
    failed_chapters: number;
    total_pages: number;
    processed_pages: number;
    converted_webp_pages: number;
    original_bytes: number;
    final_bytes: number;
    error_message?: string | null;
  }

  let {
    work,
    existingChapters = [],
    onClose,
    onSuccess,
    onBackgroundStarted
  }: {
    work: { id: string; title: string };
    existingChapters?: ExistingChapter[];
    onClose: () => void;
    onSuccess: () => void | Promise<void>;
    onBackgroundStarted?: (jobId: string) => void;
  } = $props();
  void existingChapters;

  let step = $state<'select' | 'uploading' | 'parsing' | 'preview' | 'confirm' | 'importing' | 'completed'>('select');
  let conflictMode = $state<'skip' | 'replace' | 'select'>('skip');
  let chapters = $state<PlannedChapterRow[]>([]);
  let jobId = $state<string | null>(null);
  let jobSnapshot = $state<JobStatusSnapshot | null>(null);
  let parseError = $state('');
  let uploadPercent = $state(0);
  let uploadStatusText = $state('');
  let isStarting = $state(false);
  let pollTimer: ReturnType<typeof setInterval> | null = null;

  onDestroy(() => {
    if (pollTimer) clearInterval(pollTimer);
  });

  const label = (c: PlannedChapterRow) =>
    c.chapter_kind === 'special' ? `Especial ${c.display_number ?? '?'}` : `Capítulo ${c.display_number ?? '?'}`;

  const mb = (bytes: number) => `${(Math.max(0, bytes) / (1024 * 1024)).toFixed(1)} MB`;

  let selectedChapters = $derived(chapters.filter((c) => c.selected && c.plan_status !== 'conflict'));
  let toReplace = $derived(selectedChapters.filter((c) => c.plan_status === 'existing'));
  let counts = $derived({
    novo: chapters.filter((c) => c.plan_status === 'new').length,
    emptyDraft: chapters.filter((c) => c.plan_status === 'empty_draft').length,
    existente: chapters.filter((c) => c.plan_status === 'existing').length,
    conflito: chapters.filter((c) => c.plan_status === 'conflict').length
  });

  let overallPercent = $derived.by(() => {
    if (!jobSnapshot) return 0;
    const total = Math.max(1, Number(jobSnapshot.total_chapters || selectedChapters.length || 1));
    const actionable = Math.max(1, selectedChapters.length || total);
    const done = Number(jobSnapshot.processed_chapters || 0);
    return Math.min(100, Math.round((done / Math.max(actionable, done)) * 100));
  });

  function applyConflictPreset(mode: 'skip' | 'replace' | 'select') {
    conflictMode = mode;
    if (mode === 'select') return;
    chapters = chapters.map((c) => ({
      ...c,
      selected:
        c.plan_status === 'new' ||
        c.plan_status === 'empty_draft' ||
        (mode === 'replace' && c.plan_status === 'existing')
    }));
  }

  function handleRowToggle(rowId: string, checked: boolean) {
    conflictMode = 'select';
    chapters = chapters.map((c) => (c.id === rowId ? { ...c, selected: checked } : c));
  }

  async function uploadChunkWithRetry(id: string, offset: number, chunk: Blob): Promise<void> {
    let lastErr: Error | null = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch(`/api/admin/uploads/jobs/${id}/chunk?offset=${offset}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: chunk
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.message || `Falha no envio do bloco (${res.status}).`);
        }
        return;
      } catch (err) {
        lastErr = err as Error;
        if (attempt < 3) await new Promise((r) => setTimeout(r, 400 * attempt));
      }
    }
    throw lastErr || new Error('Falha de rede durante o envio do ZIP.');
  }

  async function handleFileSelect(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    if (!input.files?.length) return;
    const file = input.files[0];
    input.value = '';

    parseError = '';
    uploadPercent = 0;
    uploadStatusText = `Iniciando envio de ${file.name} (${mb(file.size)})…`;
    step = 'uploading';

    try {
      const createRes = await fetch('/api/admin/uploads/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workId: work.id,
          filename: file.name,
          sizeBytes: file.size,
          mode: 'batch',
          conflictMode
        })
      });
      const created = await createRes.json().catch(() => ({}));
      if (!createRes.ok) {
        throw new Error(created.message || `Não foi possível iniciar o lote (${createRes.status}).`);
      }

      jobId = created.jobId;
      const chunkSize = Number(created.chunkSize || 16 * 1024 * 1024);
      const offsets: number[] = [];
      for (let offset = 0; offset < file.size; offset += chunkSize) {
        offsets.push(offset);
      }

      let completedBytes = 0;
      let cursor = 0;
      const chunkWorkers = Array.from({ length: Math.min(3, offsets.length) }, async () => {
        while (cursor < offsets.length) {
          const offset = offsets[cursor++];
          const end = Math.min(file.size, offset + chunkSize);
          const slice = file.slice(offset, end);
          await uploadChunkWithRetry(created.jobId, offset, slice);
          completedBytes = Math.min(file.size, completedBytes + (end - offset));
          uploadPercent = Math.min(100, Math.round((completedBytes / file.size) * 100));
          uploadStatusText = `Enviando ZIP para o servidor: ${mb(completedBytes)} de ${mb(file.size)} (${uploadPercent}%)…`;
        }
      });
      await Promise.all(chunkWorkers);

      step = 'parsing';
      const planRes = await fetch(`/api/admin/uploads/jobs/${created.jobId}/plan`, { method: 'POST' });
      const planned = await planRes.json().catch(() => ({}));
      if (!planRes.ok) {
        throw new Error(planned.message || `Não foi possível analisar o ZIP (${planRes.status}).`);
      }

      chapters = (planned.chapters || []).map((c: any) => ({
        ...c,
        selected:
          c.plan_status === 'new' ||
          c.plan_status === 'empty_draft' ||
          (conflictMode === 'replace' && c.plan_status === 'existing')
      }));
      step = 'preview';
    } catch (err) {
      parseError = (err as Error).message || 'Falha ao enviar ou ler o arquivo ZIP.';
      step = 'select';
    }
  }

  function requestStart() {
    if (!selectedChapters.length || isStarting) return;
    if (toReplace.length) step = 'confirm';
    else void startImport(false);
  }

  async function startImport(confirmedReplace: boolean) {
    if (!jobId || isStarting) return;
    isStarting = true;
    parseError = '';
    try {
      const selectedIds = selectedChapters.map((c) => c.id);
      const effectiveMode =
        conflictMode === 'select'
          ? 'select'
          : toReplace.length > 0
            ? 'replace'
            : 'skip';

      const res = await fetch(`/api/admin/uploads/jobs/${jobId}/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conflictMode: effectiveMode,
          selectedChapterIds: selectedIds,
          confirmedReplace
        })
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(body.message || `Falha ao iniciar processamento (${res.status}).`);
      }

      step = 'importing';
      onBackgroundStarted?.(jobId);
      await fetchJobStatus();
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = setInterval(() => {
        void fetchJobStatus();
      }, 2000);
    } catch (err) {
      parseError = (err as Error).message || 'Não foi possível iniciar o envio.';
      step = 'preview';
    } finally {
      isStarting = false;
    }
  }

  async function fetchJobStatus() {
    if (!jobId) return;
    const res = await fetch(`/api/admin/uploads/jobs/${jobId}`).catch(() => null);
    if (!res?.ok) return;
    const data = await res.json().catch(() => null);
    if (!data?.job) return;
    jobSnapshot = data.job;
    const rowsById = new Map((data.chapters || []).map((c: any) => [c.id, c]));
    chapters = chapters.map((c) => {
      const fresh: any = rowsById.get(c.id);
      return fresh ? { ...c, ...fresh, selected: c.selected } : c;
    });

    if (['COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED', 'CANCELED'].includes(data.job.status)) {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      step = 'completed';
    }
  }

  async function cancelJob() {
    if (!jobId) {
      onClose();
      return;
    }
    await fetch(`/api/admin/uploads/jobs/${jobId}/cancel`, { method: 'POST' }).catch(() => {});
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    await fetchJobStatus();
    step = 'completed';
  }
</script>

<div
  class="modal-backdrop"
  role="dialog"
  aria-modal="true"
  aria-labelledby="batch-title"
  use:modalScrollLock={{ onClose }}
  onclick={(e) => {
    if (e.target === e.currentTarget) onClose();
  }}
>
  <div class="modal-card">
    <div class="modal-header">
      <div class="modal-title-cluster">
        <FolderArchive size={20} class="header-icon" />
        <div>
          <h2 id="batch-title" class="modal-title">Importação Rápida em Lote (ZIP / CBZ)</h2>
          <span class="modal-subtitle">{work.title}</span>
        </div>
      </div>
      <button type="button" class="btn-close" onclick={onClose} aria-label="Fechar">
        <X size={18} />
      </button>
    </div>

    <div class="modal-body">
      {#if step === 'select'}
        <div class="select-view">
          <div class="info-guide">
            <strong>Formatos aceitos para envio rápido:</strong>
            <ul>
              <li><strong>Pastas dentro do ZIP:</strong> <code>Capítulo 01/001.jpg</code>, <code>Cap 02/01.png</code>…</li>
              <li><strong>ZIPs/CBZs dentro de um ZIP maior:</strong> <code>Cap 01.zip</code>, <code>Capítulo 02.cbz</code>…</li>
              <li><strong>Conversão automática para WebP:</strong> todas as páginas são convertidas e distribuídas em alta velocidade no servidor.</li>
            </ul>
            <p class="guide-note">
              Depois que o arquivo termina de subir, você pode até fechar a aba ou o celular — o processamento continua em segundo plano.
            </p>
          </div>

          {#if parseError}
            <div class="error-box">
              <AlertCircle size={16} />
              <span>{parseError}</span>
            </div>
          {/if}

          <label class="dropzone">
            <UploadCloud size={40} />
            <span class="dropzone-label">Clique para selecionar o arquivo ZIP ou CBZ</span>
            <span class="dropzone-hint">Pastas ou ZIPs internos · máx. 1 GB · WebP automático</span>
            <input
              type="file"
              accept=".zip,.cbz,application/zip,application/x-zip-compressed,application/vnd.comicbook+zip,application/x-cbz"
              onchange={handleFileSelect}
              style="display:none"
            />
          </label>
        </div>

      {:else if step === 'uploading'}
        <div class="loading-view">
          <UploadCloud size={36} class="spinner" />
          <p class="loading-msg">{uploadStatusText}</p>
          <div class="upload-chunk-bar">
            <div class="progress-bar-fill" style="width: {uploadPercent}%"></div>
          </div>
          <span class="loading-sub">Transferindo em blocos seguros para o servidor…</span>
        </div>

      {:else if step === 'parsing'}
        <div class="loading-view">
          <Loader2 size={36} class="spinner" />
          <p class="loading-msg">Analisando capítulos, pastas e ZIPs internos…</p>
          <span class="loading-sub">Comparando automaticamente com os capítulos já existentes na obra.</span>
        </div>

      {:else if step === 'preview'}
        <div class="preview-view">
          {#if parseError}
            <div class="error-box">
              <AlertCircle size={16} />
              <span>{parseError}</span>
            </div>
          {/if}

          <div class="conflict-mode-box">
            <span class="conflict-mode-label">Como tratar capítulos que já existem na obra?</span>
            <div class="conflict-mode-grid">
              <button
                type="button"
                class="conflict-choice"
                class:is-active={conflictMode === 'skip'}
                onclick={() => applyConflictPreset('skip')}
              >
                <strong>Ignorar existentes (Padrão)</strong>
                <span>Publica só os novos e preenche rascunhos vazios</span>
              </button>
              <button
                type="button"
                class="conflict-choice"
                class:is-active={conflictMode === 'replace'}
                onclick={() => applyConflictPreset('replace')}
              >
                <strong>Substituir existentes</strong>
                <span>Troca as páginas mantendo histórico e comentários</span>
              </button>
              <button
                type="button"
                class="conflict-choice"
                class:is-active={conflictMode === 'select'}
                onclick={() => applyConflictPreset('select')}
              >
                <strong>Selecionar individualmente</strong>
                <span>Escolha capítulo por capítulo na lista abaixo</span>
              </button>
            </div>
          </div>

          <div class="preview-header" data-testid="lote-resumo">
            <span>
              <strong>{chapters.length}</strong> itens: <strong>{counts.novo}</strong> novos
              {#if counts.emptyDraft} · <strong>{counts.emptyDraft}</strong> rascunhos vazios{/if} ·
              <strong>{counts.existente}</strong> já publicados · <strong>{counts.conflito}</strong> com conflito
              {#if toReplace.length} · <strong>{toReplace.length}</strong> marcados para substituir{/if}
            </span>
          </div>

          <div class="chapters-preview-table-wrap">
            <table class="preview-table">
              <thead>
                <tr>
                  <th style="width: 40px"><span class="sr-only">Incluir</span></th>
                  <th>Origem no ZIP</th>
                  <th style="width: 120px">Capítulo</th>
                  <th style="width: 85px">Páginas</th>
                  <th>Situação</th>
                </tr>
              </thead>
              <tbody>
                {#each chapters as ch (ch.id)}
                  <tr class="preview-row" class:is-disabled={!ch.selected} data-status={ch.plan_status}>
                    <td>
                      {#if ch.plan_status !== 'conflict'}
                        <input
                          type="checkbox"
                          checked={ch.selected}
                          onchange={(ev) => handleRowToggle(ch.id, (ev.currentTarget as HTMLInputElement).checked)}
                          aria-label={ch.plan_status === 'existing' ? `Substituir ${label(ch)}` : `Publicar ${label(ch)}`}
                        />
                      {/if}
                    </td>
                    <td class="folder-cell">
                      <code>{ch.source_label}</code>
                      {#if ch.source_kind === 'nested_zip'}
                        <span class="kind-badge">ZIP interno</span>
                      {/if}
                    </td>
                    <td>{ch.display_number ? label(ch) : '—'}</td>
                    <td class="pages-cell">{ch.page_count} págs</td>
                    <td>
                      {#if ch.plan_status === 'new'}
                        <span class="tag-new"><Check size={12} /><span>Novo — será publicado</span></span>
                      {:else if ch.plan_status === 'empty_draft'}
                        <span class="tag-new"><Sparkles size={12} /><span>Rascunho vazio — preencher e publicar</span></span>
                      {:else if ch.plan_status === 'existing'}
                        <span class="tag-warn">
                          <AlertTriangle size={12} />
                          <span>{ch.selected ? 'Já publicado — SUBSTITUIR páginas' : 'Já publicado — ignorado'}</span>
                        </span>
                      {:else}
                        <span class="tag-err"><AlertCircle size={12} /><span>Conflito: {ch.error_message || 'Pasta inválida'}</span></span>
                      {/if}
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        </div>

      {:else if step === 'confirm'}
        <div class="preview-view" data-testid="lote-confirmar">
          <p class="confirm-text">
            As páginas destes {toReplace.length} capítulo(s) já publicados serão substituídas pelas do ZIP (capítulo, comentários e histórico de leitura são mantidos):
          </p>
          <ul class="confirm-list">
            {#each toReplace as ch (ch.id)}
              <li>{label(ch)} — <code>{ch.source_label}</code> ({ch.page_count} páginas)</li>
            {/each}
          </ul>
          {#if selectedChapters.length > toReplace.length}
            <p class="confirm-text">Também serão publicados {selectedChapters.length - toReplace.length} capítulo(s) novos.</p>
          {/if}
        </div>

      {:else if step === 'importing'}
        <div class="importing-view">
          <div class="server-bg-note">
            <Server size={16} />
            <span>Processando no servidor com conversão WebP automática — você pode fechar esta janela ou o celular que o envio continuará automaticamente.</span>
          </div>

          <div class="overall-progress-card">
            <div class="progress-bar-wrap">
              <div class="progress-bar-fill" style="width: {overallPercent}%"></div>
            </div>
            <div class="progress-text-row">
              <span class="prog-label">
                Progresso geral: {jobSnapshot?.processed_chapters ?? 0} de {selectedChapters.length} capítulo(s) ({overallPercent}%)
              </span>
              <span class="prog-sub-metrics">
                {jobSnapshot?.processed_pages ?? 0} págs · {jobSnapshot?.converted_webp_pages ?? 0} WebP
                {#if (jobSnapshot?.original_bytes ?? 0) > (jobSnapshot?.final_bytes ?? 0)}
                  · economia de {mb((jobSnapshot?.original_bytes ?? 0) - (jobSnapshot?.final_bytes ?? 0))}
                {/if}
              </span>
            </div>
          </div>

          {@render statusList()}
        </div>

      {:else if step === 'completed'}
        <div class="completed-view" data-testid="lote-resultado">
          {#if jobSnapshot?.status === 'CANCELED'}
            <AlertTriangle size={52} class="icon-err" />
            <h3 class="completed-heading">Lote cancelado</h3>
          {:else if Number(jobSnapshot?.failed_chapters || 0) > 0 || jobSnapshot?.status === 'FAILED'}
            <AlertTriangle size={52} class="icon-err" />
            <h3 class="completed-heading">Lote concluído com observações</h3>
          {:else}
            <CheckCircle2 size={52} class="icon-success-large" />
            <h3 class="completed-heading">Lote concluído</h3>
          {/if}
          {#if jobSnapshot?.error_message}
            <div class="error-box">
              <AlertCircle size={16} />
              <span>{jobSnapshot.error_message}</span>
            </div>
          {/if}
          <p class="completed-sub">
            {jobSnapshot?.published_chapters ?? 0} publicados ·
            {jobSnapshot?.replaced_chapters ?? 0} substituídos ·
            {jobSnapshot?.skipped_chapters ?? 0} ignorados ·
            {jobSnapshot?.failed_chapters ?? 0} falharam ·
            {jobSnapshot?.converted_webp_pages ?? 0} págs em WebP
          </p>
          {@render statusList()}
        </div>
      {/if}
    </div>

    {#snippet statusList()}
      <div class="chapters-status-list">
        {#each selectedChapters as ch (ch.id)}
          <div class="status-item" class:is-done={ch.status === 'DONE'} class:is-err={ch.status === 'FAILED'}>
            {#if ch.status === 'DONE'}
              <CheckCircle2 size={16} class="icon-done" />
            {:else if ch.status === 'FAILED'}
              <AlertCircle size={16} class="icon-err" />
            {:else if ch.status === 'PROCESSING'}
              <Loader2 size={16} class="spinner icon-active" />
            {:else if ch.status === 'SKIPPED'}
              <span class="icon-pending">–</span>
            {:else}
              <span class="icon-pending">○</span>
            {/if}
            <span class="status-ch-name">
              {label(ch)} ({ch.processed_pages}/{ch.page_count} págs)
              {#if ch.status === 'DONE'}
                — {ch.action === 'replace' ? 'substituído' : 'publicado'}
              {:else if ch.status === 'SKIPPED'}
                — ignorado (já existente)
              {/if}
            </span>
            {#if ch.error_message && ch.status === 'FAILED'}
              <span class="status-ch-err">— falhou: {ch.error_message}</span>
            {/if}
          </div>
        {/each}
      </div>
    {/snippet}

    <div class="modal-footer">
      {#if step === 'preview'}
        <button type="button" class="btn-modal-cancel" onclick={() => (step = 'select')}>Voltar</button>
        <button type="button" class="btn-modal-primary" onclick={requestStart} disabled={!selectedChapters.length || isStarting}>
          <Play size={15} />
          <span>{isStarting ? 'Iniciando…' : `Importar (${selectedChapters.length})`}</span>
        </button>
      {:else if step === 'confirm'}
        <button type="button" class="btn-modal-cancel" onclick={() => (step = 'preview')}>Cancelar</button>
        <button type="button" class="btn-modal-primary" data-testid="lote-confirmar-sim" onclick={() => startImport(true)} disabled={isStarting}>
          <span>{isStarting ? 'Iniciando…' : `Substituir ${toReplace.length} e importar`}</span>
        </button>
      {:else if step === 'importing'}
        <button type="button" class="btn-modal-cancel" onclick={cancelJob}>Cancelar Lote</button>
        <button type="button" class="btn-modal-secondary" onclick={onClose}>Continuar em segundo plano</button>
      {:else if step === 'completed'}
        <button type="button" class="btn-modal-primary" onclick={onSuccess}>Concluir e Atualizar Obra</button>
      {:else}
        <button type="button" class="btn-modal-cancel" onclick={onClose}>Fechar</button>
      {/if}
    </div>
  </div>
</div>

<style>
  .tag-err {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 12px;
    color: #f87171;
    overflow-wrap: anywhere;
  }
  .confirm-text {
    margin: 0 0 8px;
    font-size: 14px;
  }
  .confirm-list {
    margin: 0 0 12px;
    padding-left: 20px;
    font-size: 13px;
    overflow-wrap: anywhere;
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
  }
  .modal-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.75);
    backdrop-filter: blur(8px);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 1000;
    padding: 20px;
    overscroll-behavior: contain;
  }

  .modal-card {
    background: #0d101a;
    border: 1px solid rgba(181, 154, 245, 0.2);
    border-radius: 20px;
    width: 100%;
    max-width: 780px;
    max-height: min(92dvh, 860px);
    display: flex;
    flex-direction: column;
    box-shadow: 0 30px 80px rgba(0, 0, 0, 0.8), 0 0 40px rgba(181, 154, 245, 0.1);
    overflow: hidden;
  }

  .modal-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 20px 24px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  }

  .modal-title-cluster {
    display: flex;
    align-items: center;
    gap: 14px;
  }

  :global(.header-icon) {
    color: #b59af5;
  }

  .modal-title {
    font-size: 18px;
    font-weight: 750;
    color: #ffffff;
    margin: 0;
  }

  .modal-subtitle {
    font-size: 12px;
    color: #8c899e;
  }

  .btn-close {
    background: none;
    border: none;
    color: #8c899e;
    cursor: pointer;
    padding: 6px;
    border-radius: 8px;
    display: flex;
  }

  .btn-close:hover {
    color: #ffffff;
    background: rgba(255, 255, 255, 0.06);
  }

  .modal-body {
    padding: 24px;
    overflow-y: auto;
    overscroll-behavior: contain;
    flex: 1;
  }

  .info-guide {
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.06);
    border-radius: 12px;
    padding: 16px;
    margin-bottom: 20px;
    font-size: 13px;
    color: #b3afc2;
    line-height: 1.6;
  }

  .info-guide strong {
    color: #dfc28d;
    display: block;
    margin-bottom: 6px;
  }

  .info-guide ul {
    margin: 6px 0 10px 20px;
    padding: 0;
  }

  .info-guide code {
    background: rgba(0, 0, 0, 0.4);
    padding: 2px 6px;
    border-radius: 4px;
    color: #b59af5;
  }

  .guide-note {
    margin: 0;
    font-size: 12px;
    color: #8c899e;
  }

  .dropzone {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 10px;
    border: 2px dashed rgba(181, 154, 245, 0.3);
    border-radius: 16px;
    padding: 48px 24px;
    cursor: pointer;
    background: rgba(181, 154, 245, 0.02);
    transition: all 0.2s ease;
  }

  .dropzone:hover {
    border-color: #b59af5;
    background: rgba(181, 154, 245, 0.06);
  }

  .dropzone-label {
    font-size: 15px;
    font-weight: 650;
    color: #ffffff;
  }

  .dropzone-hint {
    font-size: 12px;
    color: #8c899e;
  }

  .loading-view,
  .completed-view {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 40px 20px;
    text-align: center;
  }

  .loading-msg {
    font-size: 16px;
    font-weight: 650;
    color: #ffffff;
    margin: 16px 0 4px;
  }

  .loading-sub {
    font-size: 13px;
    color: #8c899e;
  }

  .completed-heading {
    font-size: 20px;
    font-weight: 800;
    color: #ffffff;
    margin: 16px 0 8px;
  }

  .completed-sub {
    font-size: 14px;
    color: #8c899e;
    max-width: 440px;
  }

  :global(.icon-success-large) {
    color: #10b981;
  }

  .preview-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 14px;
    font-size: 14px;
    color: #d1cde0;
  }

  .btn-toggle-all {
    background: none;
    border: none;
    color: #b59af5;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
  }

  .btn-toggle-all:hover {
    text-decoration: underline;
  }

  .chapters-preview-table-wrap {
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 12px;
    overflow: hidden;
    max-height: 420px;
    overflow-y: auto;
  }

  .preview-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 13px;
  }

  .preview-table th {
    background: rgba(255, 255, 255, 0.04);
    padding: 10px 12px;
    text-align: left;
    font-weight: 600;
    color: #8c899e;
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
  }

  .preview-row td {
    padding: 10px 12px;
    border-top: 1px solid rgba(255, 255, 255, 0.04);
  }

  .preview-row.is-disabled {
    opacity: 0.45;
  }

  .input-table-num {
    width: 80px;
    padding: 6px 8px;
    border-radius: 6px;
    background: rgba(0, 0, 0, 0.4);
    border: 1px solid rgba(255, 255, 255, 0.12);
    color: #ffffff;
    font-weight: 700;
    font-size: 13px;
  }

  .input-table-title {
    width: 100%;
    padding: 6px 10px;
    border-radius: 6px;
    background: rgba(0, 0, 0, 0.4);
    border: 1px solid rgba(255, 255, 255, 0.12);
    color: #ffffff;
    font-size: 13px;
  }

  .tag-warn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 3px 8px;
    border-radius: 6px;
    background: rgba(245, 158, 11, 0.15);
    color: #fbbf24;
    font-size: 11px;
    font-weight: 650;
  }

  .tag-new {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 3px 8px;
    border-radius: 6px;
    background: rgba(16, 185, 129, 0.15);
    color: #34d399;
    font-size: 11px;
    font-weight: 650;
  }

  .overall-progress-card {
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.06);
    border-radius: 14px;
    padding: 16px;
    margin-bottom: 16px;
  }

  .progress-bar-wrap {
    height: 8px;
    background: rgba(255, 255, 255, 0.08);
    border-radius: 999px;
    overflow: hidden;
    margin-bottom: 10px;
  }

  .progress-bar-fill {
    height: 100%;
    background: linear-gradient(90deg, #8b5cf6, #3b82f6);
    transition: width 0.3s ease;
  }

  .progress-text-row {
    font-size: 13px;
    font-weight: 650;
    color: #ffffff;
  }

  .current-task-card {
    background: rgba(181, 154, 245, 0.06);
    border: 1px solid rgba(181, 154, 245, 0.2);
    border-radius: 12px;
    padding: 14px;
    margin-bottom: 20px;
  }

  .task-info {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 13.5px;
    color: #ffffff;
    font-weight: 600;
  }

  .sub-progress-bar-wrap {
    height: 4px;
    background: rgba(255, 255, 255, 0.08);
    border-radius: 999px;
    overflow: hidden;
    margin: 10px 0 6px;
  }

  .sub-progress-bar-fill {
    height: 100%;
    background: #b59af5;
    transition: width 0.2s ease;
  }

  .sub-progress-text {
    font-size: 11px;
    color: #8c899e;
  }

  .retry-notice {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-top: 8px;
    font-size: 12px;
    color: #fbbf24;
  }

  .chapters-status-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    max-height: 240px;
    overflow-y: auto;
  }

  .status-item {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 12px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.02);
    font-size: 13px;
    color: #b3afc2;
  }

  :global(.icon-done) {
    color: #10b981;
  }

  :global(.icon-err) {
    color: #ef4444;
  }

  :global(.icon-active) {
    color: #b59af5;
  }

  .icon-pending {
    color: #635f73;
    font-size: 12px;
    width: 16px;
    text-align: center;
  }

  .status-ch-err {
    color: #f87171;
    font-size: 12px;
  }

  .error-box {
    display: flex;
    align-items: center;
    gap: 8px;
    background: rgba(239, 68, 68, 0.12);
    border: 1px solid rgba(239, 68, 68, 0.25);
    border-radius: 10px;
    padding: 12px 14px;
    color: #fca5a5;
    font-size: 13px;
    margin-bottom: 16px;
  }

  .modal-footer {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 12px;
    padding: 16px 24px;
    border-top: 1px solid rgba(255, 255, 255, 0.08);
  }

  .btn-modal-cancel {
    padding: 10px 18px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.1);
    color: #d1cde0;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
  }

  .btn-modal-cancel:hover {
    background: rgba(255, 255, 255, 0.1);
    color: #ffffff;
  }

  .btn-modal-secondary {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 10px 18px;
    border-radius: 10px;
    background: rgba(181, 154, 245, 0.15);
    border: 1px solid rgba(181, 154, 245, 0.3);
    color: #ffffff;
    font-size: 13px;
    font-weight: 650;
    cursor: pointer;
  }

  .btn-modal-primary {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 10px 22px;
    border-radius: 10px;
    background: linear-gradient(135deg, #8b5cf6, #6d28d9);
    border: 1px solid rgba(255, 255, 255, 0.2);
    color: #ffffff;
    font-size: 13.5px;
    font-weight: 700;
    cursor: pointer;
    box-shadow: 0 4px 16px rgba(109, 40, 217, 0.4);
    transition: all 0.2s ease;
  }

  .btn-modal-primary:hover:not(:disabled) {
    transform: translateY(-1px);
    box-shadow: 0 6px 20px rgba(109, 40, 217, 0.6);
  }

  .btn-modal-primary:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .upload-chunk-bar {
    width: 100%;
    max-width: 420px;
    height: 8px;
    background: rgba(255, 255, 255, 0.08);
    border-radius: 999px;
    overflow: hidden;
    margin: 10px auto;
  }

  .conflict-mode-box {
    margin-bottom: 14px;
  }

  .conflict-mode-label {
    display: block;
    font-size: 13px;
    font-weight: 700;
    color: #e4e1f0;
    margin-bottom: 8px;
  }

  .conflict-mode-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 8px;
  }

  @media (max-width: 640px) {
    .conflict-mode-grid {
      grid-template-columns: 1fr;
    }

    .modal-backdrop {
      padding: 10px;
    }

    .modal-body {
      padding: 14px;
    }

    .modal-footer {
      padding: 12px 14px;
      flex-wrap: wrap;
    }

    .modal-footer button {
      min-height: 40px;
      flex: 1 1 auto;
      justify-content: center;
    }

    .chapters-preview-table-wrap {
      border: none;
      border-radius: 0;
      max-height: 52vh;
    }

    .preview-table,
    .preview-table tbody {
      display: block;
      width: 100%;
    }

    .preview-table thead {
      display: none;
    }

    .preview-row {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr);
      gap: 6px 10px;
      align-items: start;
      padding: 12px;
      margin-bottom: 10px;
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 12px;
      background: rgba(255, 255, 255, 0.025);
    }

    .preview-row td {
      padding: 0;
      border-top: none;
    }

    .preview-row td:nth-child(1) {
      grid-row: 1;
      grid-column: 1;
      padding-top: 2px;
    }

    .preview-row td.folder-cell {
      grid-row: 1;
      grid-column: 2;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      min-width: 0;
    }

    .preview-row td.folder-cell code {
      overflow-wrap: anywhere;
      word-break: break-word;
      font-size: 12.5px;
    }

    .preview-row td.folder-cell .kind-badge {
      margin-left: 0;
    }

    .preview-row td:nth-child(3),
    .preview-row td.pages-cell,
    .preview-row td:nth-child(5) {
      grid-column: 1 / -1;
    }

    .preview-row td:nth-child(3) {
      font-weight: 700;
      color: #f8fafc;
      font-size: 13px;
    }

    .preview-row td.pages-cell {
      font-size: 12px;
      color: #9e9bb0;
    }

    .preview-row td:nth-child(5) .tag-new,
    .preview-row td:nth-child(5) .tag-warn,
    .preview-row td:nth-child(5) .tag-err {
      width: 100%;
      box-sizing: border-box;
      white-space: normal;
      line-height: 1.35;
    }
  }

  .conflict-choice {
    text-align: left;
    padding: 10px 12px;
    border-radius: 10px;
    border: 1px solid rgba(255, 255, 255, 0.1);
    background: rgba(255, 255, 255, 0.03);
    color: #b3afc2;
    cursor: pointer;
    display: flex;
    flex-direction: column;
    gap: 3px;
    font-size: 12px;
    transition: border-color 0.15s, background 0.15s;
  }

  .conflict-choice strong {
    color: #ffffff;
    font-size: 12.5px;
  }

  .conflict-choice.is-active {
    border-color: #8b5cf6;
    background: rgba(139, 92, 246, 0.16);
  }

  .kind-badge {
    display: inline-block;
    margin-left: 6px;
    padding: 1px 6px;
    border-radius: 6px;
    font-size: 10.5px;
    background: rgba(181, 154, 245, 0.18);
    color: #d6c5ff;
    white-space: nowrap;
  }

  .server-bg-note {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 12px;
    margin-bottom: 12px;
    border-radius: 10px;
    background: rgba(52, 211, 153, 0.1);
    border: 1px solid rgba(52, 211, 153, 0.28);
    color: #a7f3d0;
    font-size: 12.5px;
  }

  .prog-sub-metrics {
    font-size: 12px;
    color: #9e9bb0;
  }

  :global(.spinner) {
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
</style>
