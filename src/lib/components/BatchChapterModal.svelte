<script lang="ts">
  import { action } from '$lib/actions';
  import { extractChaptersFromZip, preparePage, type ZipPage } from '$lib/uploads';
  import { planBatch, type ExistingChapter, type PlanItem } from '$lib/batch-chapters';
  import { flushUploads, UploadPermanentError, UploadRateLimitError } from '$lib/upload-queue';
  import { canonicalChapterKey, chapterKindForInput, chapterOrderKey } from '$lib/chapter-identity';
  import {
    FolderArchive,
    UploadCloud,
    CheckCircle2,
    AlertCircle,
    AlertTriangle,
    Loader2,
    X,
    Play,
    Pause,
    Check
  } from '@lucide/svelte';

  interface ChapterRow extends PlanItem<ZipPage> {
    id?: string;
    /** novo: publish it; existente: replace its pages (off by default, needs confirmation). */
    selected: boolean;
    run: 'idle' | 'uploading' | 'saving' | 'done' | 'error';
    error?: string;
    uploadedCount: number;
  }

  let {
    work,
    existingChapters,
    onClose,
    onSuccess
  }: {
    work: { id: string; title: string };
    existingChapters: ExistingChapter[];
    onClose: () => void;
    onSuccess: () => void;
  } = $props();

  let step = $state<'select' | 'parsing' | 'preview' | 'confirm' | 'importing' | 'completed'>('select');
  let chapters = $state<ChapterRow[]>([]);
  let parseError = $state('');
  let isPaused = $state(false);
  let cancelRequested = $state(false);

  // Overall import state
  let currentProgressText = $state('');
  let currentRetryNotice = $state('');
  let currentChapterPageTotal = $state(0);
  let currentChapterPageDone = $state(0);

  const label = (c: PlanItem<ZipPage>) => (c.special ? `Especial ${c.display ?? '?'}` : `Capítulo ${c.display ?? '?'}`);
  let selectedChapters = $derived(chapters.filter((c) => c.selected && c.status !== 'conflito'));
  let toReplace = $derived(selectedChapters.filter((c) => c.status === 'existente'));
  let counts = $derived({
    novo: chapters.filter((c) => c.status === 'novo').length,
    existente: chapters.filter((c) => c.status === 'existente').length,
    conflito: chapters.filter((c) => c.status === 'conflito').length
  });
  let completedCount = $derived(selectedChapters.filter((c) => c.run === 'done').length);
  let failedCount = $derived(selectedChapters.filter((c) => c.run === 'error').length);
  let overallPercent = $derived(
    selectedChapters.length > 0 ? Math.round(((completedCount + failedCount) / selectedChapters.length) * 100) : 0
  );

  async function handleFileSelect(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    if (!input.files?.length) return;
    const file = input.files[0];
    input.value = '';

    step = 'parsing';
    parseError = '';

    try {
      const { groups, emptyFolders, rootFiles } = await extractChaptersFromZip(file);
      // B08-027/028: only missing chapters are selected; existing ones are skipped unless explicitly marked.
      chapters = planBatch(groups, existingChapters, { emptyFolders, rootFiles }).map((item) => ({
        ...item,
        id: item.existingId,
        selected: item.status === 'novo',
        run: 'idle' as const,
        uploadedCount: 0
      }));
      step = 'preview';
    } catch (err) {
      parseError = (err as Error).message || 'Falha ao processar arquivo ZIP.';
      step = 'select';
    }
  }

  function requestStart() {
    if (!selectedChapters.length) return;
    // B08-029: replacing existing chapters needs a second, explicit confirmation listing exactly which ones.
    if (toReplace.length) step = 'confirm';
    else startImport();
  }

  async function uploadPages(ch: ChapterRow): Promise<string[]> {
    const uploadedMediaIds: string[] = [];
    await flushUploads(
      [...ch.files],
      async (file) => {
        currentProgressText = `${label(ch)}: enviando ${file.name} (${uploadedMediaIds.length + 1}/${ch.files.length})…`;
        const results = [];
        // same preference as the chapter editor's "Otimizar para WebP" (M09)
        const optimize = localStorage.getItem('nox-optimize-webp') !== '0';
        const { blobs: slices } = await file.load().then((f) => preparePage(f, optimize)).catch((e) => {
          throw new UploadPermanentError(`${file.name}: imagem ilegível ou corrompida (${(e as Error).message})`);
        });
        for (const blob of slices) {
          const res = await fetch('/api/upload?purpose=staff_chapter', {
            method: 'POST',
            headers: { 'Content-Type': blob.type, 'x-media-purpose': 'staff_chapter' },
            body: blob
          });
          if (res.status === 429) {
            const retryAfter = Number(res.headers.get('Retry-After') || 5);
            const body = await res.json().catch(() => ({}));
            throw new UploadRateLimitError(retryAfter, body.error || 'Rate limit temporário');
          }
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            const message = `${file.name}: ${data.message || `erro ${res.status}`}`;
            if (res.status >= 400 && res.status < 500 && res.status !== 408) throw new UploadPermanentError(message);
            throw new Error(message);
          }
          results.push(data);
        }
        return results;
      },
      (results) => {
        for (const result of results) uploadedMediaIds.push(result.id);
        currentChapterPageDone = uploadedMediaIds.length;
        ch.uploadedCount = uploadedMediaIds.length;
      },
      () => isPaused,
      {
        maxRetries: 6,
        concurrency: 2,
        basePaceMs: 250,
        onRetry: (_file, attempt, waitSeconds) => {
          currentRetryNotice = `Aguardando ${waitSeconds}s (tentativa ${attempt}) antes de prosseguir…`;
        }
      }
    );
    return uploadedMediaIds;
  }

  async function startImport() {
    if (!selectedChapters.length) return;
    step = 'importing';
    isPaused = false;
    cancelRequested = false;

    // B08-033: one chapter at a time, each in its own server transaction; a failure is reported and the batch goes on.
    for (const ch of selectedChapters) {
      if (cancelRequested) break;
      if (ch.run === 'done') continue;
      ch.run = 'uploading';
      ch.error = undefined;
      currentChapterPageTotal = ch.files.length;
      currentChapterPageDone = 0;
      currentProgressText = `${label(ch)}: preparando páginas…`;
      try {
        const pages = await uploadPages(ch);
        currentRetryNotice = '';
        ch.run = 'saving';
        if (ch.status === 'existente') {
          currentProgressText = `${label(ch)}: substituindo páginas…`;
          await action('editor', 'replace_pages', { id: ch.id, work_id: work.id, pages, confirmed_replace: true });
        } else {
          currentProgressText = `${label(ch)}: salvando e publicando…`;
          const display = ch.display!;
          const identity = { displayNumber: display, title: ch.special ? ch.folder : '', kind: ch.special ? 'special' : 'chapter', edition: 'default', language: 'pt-BR' };
          const saved = (await action('editor', 'chapter', {
            work_id: work.id,
            number: ch.special ? null : display,
            display_number: display,
            canonical_chapter_key: canonicalChapterKey(identity),
            chapter_order_key: chapterOrderKey(identity),
            chapter_kind: chapterKindForInput(identity),
            edition: identity.edition,
            language: identity.language,
            title: identity.title,
            pages
          })) as { id: string };
          ch.id = saved.id;
          await action('editor', 'publish', { id: saved.id, confirmed_final: true });
        }
        ch.run = 'done';
      } catch (err) {
        ch.run = 'error';
        ch.error = (err as Error).message || 'Erro durante o envio.';
      }
    }
    currentProgressText = '';
    if (!cancelRequested) step = 'completed';
  }
</script>

<div class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="batch-title">
  <div class="modal-card">
    <div class="modal-header">
      <div class="modal-title-cluster">
        <FolderArchive size={20} class="header-icon" />
        <div>
          <h2 id="batch-title" class="modal-title">Importação em Lote por ZIP</h2>
          <span class="modal-subtitle">{work.title}</span>
        </div>
      </div>
      {#if step !== 'importing'}
        <button type="button" class="btn-close" onclick={onClose} aria-label="Fechar">
          <X size={18} />
        </button>
      {/if}
    </div>

    <div class="modal-body">
      {#if step === 'select'}
        <div class="select-view">
          <div class="info-guide">
            <strong>Estrutura recomendada de pastas dentro do ZIP:</strong>
            <ul>
              <li><code>Capítulo 01/001.jpg</code>, <code>Capítulo 01/002.jpg</code>…</li>
              <li><code>Cap 02/01.png</code>, <code>Cap 02/02.png</code>…</li>
              <li>ou <code>001/01.webp</code>, <code>002/01.webp</code>…</li>
            </ul>
            <p class="guide-note">
              O sistema detecta os números dos capítulos automaticamente, ordena as páginas por ordem natural e permite revisar tudo antes de iniciar o envio.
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
            <span class="dropzone-hint">Formatos aceitos: .zip, .cbz (máx. 800 MB)</span>
            <input
              type="file"
              accept=".zip,.cbz,application/zip,application/x-zip-compressed,application/vnd.comicbook+zip,application/x-cbz"
              onchange={handleFileSelect}
              style="display:none"
            />
          </label>
        </div>

      {:else if step === 'parsing'}
        <div class="loading-view">
          <Loader2 size={36} class="spinner" />
          <p class="loading-msg">Lendo e validando estrutura do arquivo ZIP…</p>
          <span class="loading-sub">Isso pode levar alguns segundos dependendo do tamanho do arquivo.</span>
        </div>

      {:else if step === 'preview'}
        <div class="preview-view">
          <!-- B08-030: full preview before anything is written -->
          <div class="preview-header" data-testid="lote-resumo">
            <span>
              <strong>{chapters.length}</strong> pastas: <strong>{counts.novo}</strong> novos ·
              <strong>{counts.existente}</strong> já publicados (ignorados) · <strong>{counts.conflito}</strong> com conflito
              {#if toReplace.length} · <strong>{toReplace.length}</strong> marcados para substituir{/if}
            </span>
          </div>

          <div class="chapters-preview-table-wrap">
            <table class="preview-table">
              <thead>
                <tr>
                  <th style="width: 40px"><span class="sr-only">Incluir</span></th>
                  <th>Pasta no ZIP</th>
                  <th style="width: 110px">Capítulo</th>
                  <th style="width: 90px">Páginas</th>
                  <th>Situação</th>
                </tr>
              </thead>
              <tbody>
                {#each chapters as ch, idx (ch.folder + idx)}
                  <tr class="preview-row" class:is-disabled={!ch.selected} data-status={ch.status}>
                    <td>
                      {#if ch.status !== 'conflito'}
                        <input
                          type="checkbox"
                          bind:checked={ch.selected}
                          aria-label={ch.status === 'existente' ? `Substituir ${label(ch)}` : `Publicar ${label(ch)}`}
                        />
                      {/if}
                    </td>
                    <td class="folder-cell"><code>{ch.folder}</code></td>
                    <td>{ch.display ? label(ch) : '—'}</td>
                    <td class="pages-cell">{ch.files.length} págs</td>
                    <td>
                      {#if ch.status === 'novo'}
                        <span class="tag-new"><Check size={12} /><span>Novo — será publicado</span></span>
                      {:else if ch.status === 'existente'}
                        <span class="tag-warn">
                          <AlertTriangle size={12} />
                          <span>{ch.selected ? 'Já publicado — SUBSTITUIR páginas' : 'Já publicado — ignorado'}</span>
                        </span>
                      {:else}
                        <span class="tag-err"><AlertCircle size={12} /><span>Conflito: {ch.reason}</span></span>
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
            As páginas destes {toReplace.length} capítulos já publicados serão trocadas pelas do ZIP (o capítulo, seus
            comentários e o histórico são mantidos; a troca fica registrada na auditoria):
          </p>
          <ul class="confirm-list">
            {#each toReplace as ch (ch.folder)}
              <li>{label(ch)} — pasta <code>{ch.folder}</code>, {ch.files.length} páginas</li>
            {/each}
          </ul>
          {#if selectedChapters.length > toReplace.length}
            <p class="confirm-text">Também serão publicados {selectedChapters.length - toReplace.length} capítulos novos.</p>
          {/if}
        </div>

      {:else if step === 'importing'}
        <div class="importing-view">
          <div class="overall-progress-card">
            <div class="progress-bar-wrap">
              <div class="progress-bar-fill" style="width: {overallPercent}%"></div>
            </div>
            <div class="progress-text-row">
              <span class="prog-label">Progresso geral: {completedCount + failedCount} de {selectedChapters.length} capítulos ({overallPercent}%)</span>
            </div>
          </div>

          <div class="current-task-card">
            <div class="task-info">
              <Loader2 size={18} class="spinner" />
              <span class="task-name">{currentProgressText}</span>
            </div>
            {#if currentRetryNotice}
              <div class="retry-notice">
                <AlertCircle size={14} />
                <span>{currentRetryNotice}</span>
              </div>
            {/if}
            {#if currentChapterPageTotal > 0}
              <div class="sub-progress-bar-wrap">
                <div class="sub-progress-bar-fill" style="width: {Math.round((currentChapterPageDone / currentChapterPageTotal) * 100)}%"></div>
              </div>
              <span class="sub-progress-text">{currentChapterPageDone} / {currentChapterPageTotal} páginas enviadas</span>
            {/if}
          </div>

          {@render statusList()}
        </div>

      {:else if step === 'completed'}
        <div class="completed-view" data-testid="lote-resultado">
          {#if failedCount}
            <AlertTriangle size={52} class="icon-err" />
            <h3 class="completed-heading">Lote concluído com falhas</h3>
          {:else}
            <CheckCircle2 size={52} class="icon-success-large" />
            <h3 class="completed-heading">Lote concluído</h3>
          {/if}
          <p class="completed-sub">
            {selectedChapters.filter((c) => c.run === 'done' && c.status === 'novo').length} publicados ·
            {selectedChapters.filter((c) => c.run === 'done' && c.status === 'existente').length} substituídos ·
            {counts.existente - toReplace.length} ignorados (já publicados) · {counts.conflito} com conflito · {failedCount} falharam
          </p>
          {@render statusList()}
          {#if failedCount}
            <p class="completed-sub">Reenviar o mesmo ZIP publica só o que ainda falta, sem duplicar.</p>
          {/if}
        </div>
      {/if}
    </div>

    {#snippet statusList()}
      <div class="chapters-status-list">
        {#each selectedChapters as ch (ch.folder)}
          <div class="status-item" class:is-done={ch.run === 'done'} class:is-err={ch.run === 'error'}>
            {#if ch.run === 'done'}
              <CheckCircle2 size={16} class="icon-done" />
            {:else if ch.run === 'error'}
              <AlertCircle size={16} class="icon-err" />
            {:else if ch.run === 'uploading' || ch.run === 'saving'}
              <Loader2 size={16} class="spinner icon-active" />
            {:else}
              <span class="icon-pending">○</span>
            {/if}
            <span class="status-ch-name">
              {label(ch)} ({ch.files.length} págs){ch.run === 'done' ? (ch.status === 'existente' ? ' — substituído' : ' — publicado') : ''}
            </span>
            {#if ch.error}
              <span class="status-ch-err">— falhou: {ch.error}</span>
            {/if}
          </div>
        {/each}
      </div>
    {/snippet}

    <div class="modal-footer">
      {#if step === 'preview'}
        <button type="button" class="btn-modal-cancel" onclick={() => (step = 'select')}>Voltar</button>
        <button type="button" class="btn-modal-primary" onclick={requestStart} disabled={!selectedChapters.length}>
          <Play size={15} />
          <span>Importar ({selectedChapters.length})</span>
        </button>
      {:else if step === 'confirm'}
        <button type="button" class="btn-modal-cancel" onclick={() => (step = 'preview')}>Cancelar</button>
        <button type="button" class="btn-modal-primary" data-testid="lote-confirmar-sim" onclick={startImport}>
          <span>Substituir {toReplace.length} e importar</span>
        </button>
      {:else if step === 'importing'}
        <button
          type="button"
          class="btn-modal-cancel"
          onclick={() => {
            cancelRequested = true;
            onClose();
          }}
        >
          Parar e Fechar
        </button>
        <button type="button" class="btn-modal-secondary" onclick={() => (isPaused = !isPaused)}>
          {#if isPaused}
            <Play size={15} />
            <span>Continuar</span>
          {:else}
            <Pause size={15} />
            <span>Pausar</span>
          {/if}
        </button>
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
  }

  .modal-card {
    background: #0d101a;
    border: 1px solid rgba(181, 154, 245, 0.2);
    border-radius: 20px;
    width: 100%;
    max-width: 780px;
    max-height: 90vh;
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
