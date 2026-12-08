<script lang="ts">
  import { untrack } from 'svelte';
  import { beforeNavigate, goto, invalidateAll } from '$app/navigation';
  import { adminWorkHref, adminChapterHref } from '$lib/admin-urls';
  import { resolveMediaResizeUrl } from '$lib/covers';
  import { action } from '$lib/actions';
  import { canonicalChapterKey, chapterKindForInput, chapterOrderKey, chapterIdentityLabel } from '$lib/chapter-identity';
  import { expandFiles, preparePage } from '$lib/uploads';
  import { flushUploads, UploadPermanentError, UploadRateLimitError } from '$lib/upload-queue';
  import DeleteContent from '$lib/components/DeleteContent.svelte';
  import {
    CheckCircle2,
    AlertCircle,
    Loader2,
    Layers,
    FileText,
    Clock,
    Shield,
    RefreshCw
  } from '@lucide/svelte';

  let { data } = $props();
  const initial = untrack(() => data);
  let pages = $state(initial.pages.map((p) => ({ id: p.media_id, name: `Página ${p.position}` }))),
    number = $state(String(initial.chapter?.display_number ?? initial.chapter?.number ?? 1)),
    title = $state(initial.chapter?.title || ''),
    notice = $state(''),
    busy = $state(false),
    progress = $state(0),
    confirmed = $state(false);
  let selectedScanIds = $state<string[]>((initial.chapterScans || []).map((cs: any) => cs.scan_id));
  let chapterKind = $state(initial.chapter?.chapter_kind || 'chapter');
  let edition = $state(initial.chapter?.edition || 'default');
  let language = $state(initial.chapter?.language || 'pt-BR');
  let finals = $state<{ id: string; number: string; title: string | null }[]>([]);
  let sourceChapter = $state('');
  let loadingFinals = $state(false), finalsChecked = $state(false);
  let pendingUploads = $state<File[]>([]),
    pauseRequested = $state(false),
    uploading = $state(false);
  let uploadSpeedMBs = $state(0),
    isRateLimited = $state(false),
    rateLimitSeconds = $state(0),
    isRetryingTransient = $state(false),
    transientRetrySeconds = $state(0),
    transientAttempt = $state(0),
    lastProgressTime = $state(Date.now());
  // B-085: counters are per batch; pages.length also counts pages the chapter already had, and uploads run 2 at a time
  let batchFiles: File[] = [];
  let batchDone = $state(0);
  let batchTotal = $state(0),
    savedNavigation = false;

  function formatAuditDate(value: string | null | undefined) {
    if (!value) return '—';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('pt-BR');
  }
  let savedVersion = $state(
    JSON.stringify({
      number: String(initial.chapter?.display_number ?? initial.chapter?.number ?? 1),
      title: initial.chapter?.title || '',
      chapterKind: initial.chapter?.chapter_kind || 'chapter',
      edition: initial.chapter?.edition || 'default',
      language: initial.chapter?.language || 'pt-BR',
      pages: initial.pages.map((p) => p.media_id)
    })
  );
  let dirty = $derived(JSON.stringify({ number, title, chapterKind, edition, language, pages: pages.map((p) => p.id) }) !== savedVersion);
  // B-084: pages uploaded in this visit and not saved in the chapter yet. If the staff member gives them up
  // (removes the page or leaves without saving) the media is discarded instead of staying orphaned in STAFF_STORAGE.
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- temporário local, não é estado reativo
  const unsavedUploads = new Set<string>();
  function discardUnsaved(ids: string[], beacon = false) {
    const gone = ids.filter((id) => unsavedUploads.delete(id));
    if (!gone.length) return;
    const body = JSON.stringify({ ids: gone });
    if (beacon) navigator.sendBeacon('/api/upload/discard', new Blob([body], { type: 'text/plain' }));
    else void fetch('/api/upload/discard', { method: 'POST', body, keepalive: true }).catch(() => {});
  }
  function removePage(index: number) {
    const id = pages[index]?.id;
    pages = pages.filter((_, i) => i !== index);
    if (id && !pages.some((p) => p.id === id)) discardUnsaved([id]);
  }
  beforeNavigate(({ cancel, willUnload }) => {
    if (savedNavigation || (!dirty && !pendingUploads.length && !uploading)) return;
    if (willUnload || !window.confirm('Há páginas pendentes ou alterações não salvas. Sair desta página?')) {
      cancel();
      return;
    }
    discardUnsaved([...unsavedUploads]);
  });
  $effect(() => {
    // real unload only: a page kept in the back/forward cache still shows these pages and may save them
    const onHide = (e: PageTransitionEvent) => {
      if (!e.persisted && !savedNavigation) discardUnsaved([...unsavedUploads], true);
    };
    window.addEventListener('pagehide', onHide);
    return () => window.removeEventListener('pagehide', onHide);
  });
  async function loadFinals() {
    loadingFinals = true;
    try {
      const response = await fetch(`/api/staff?work=${data.work.id}`);
      if (!response.ok) throw new Error('Consulta indisponível');
      finals = (await response.json()).chapters;
      finalsChecked = true;
      if (!finals.length) notice = 'Nenhum capítulo final disponível para importação. O upload local continua disponível.';
    } catch {
      notice = 'A central está indisponível no momento. Você ainda pode selecionar arquivos locais.';
    } finally {
      loadingFinals = false;
    }
  }
  async function importFinal() {
    if (!sourceChapter || busy || pendingUploads.length) return;
    busy = true;
    try {
      const response = await fetch(`/api/staff?chapter=${sourceChapter}`);
      const result = await response.json();
      if (!response.ok) throw new Error(result.message);
      notice = 'Baixando somente o arquivo final aprovado…';
      const download = await fetch(result.url);
      if (!download.ok) throw new Error('Não foi possível baixar o arquivo final.');
      const file = new File([await download.blob()], result.name);
      number = String(result.number ?? '');
      title = result.title || '';
      await uploadFiles([file]);
    } catch (e) {
      notice = (e as Error).message;
    } finally {
      busy = false;
    }
  }
  async function upload(event: Event) {
    const element = event.currentTarget as HTMLInputElement;
    const input = element.files;
    if (!input) return;
    const selected = Array.from(input);
    element.value = '';
    await uploadFiles(selected);
  }
  // B-083: repeated pages are legitimate (credit pages), but a file picked twice must not slip by unnoticed
  let repeatNote = '';
  // M09: manual-upload preference only (covers and Scans keep their own pipelines)
  let optimizeWebp = $state(typeof localStorage === 'undefined' || localStorage.getItem('nox-optimize-webp') !== '0');
  let sizeStats = { original: 0, final: 0, converted: 0, kept: 0, fallbacks: [] as string[] };
  const mb = (n: number) => (n < 1_048_576 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1_048_576).toFixed(1)} MB`);
  const sizeSummary = () =>
    sizeStats.converted + sizeStats.kept
      ? ` ${mb(sizeStats.original)} → ${mb(sizeStats.final)} (${Math.round((1 - sizeStats.final / sizeStats.original) * 100)}% menor); ${sizeStats.converted} convertida(s) para WebP, ${sizeStats.kept} original(is) preservada(s).` +
        (sizeStats.fallbacks.length ? ` Enviadas no original por ${sizeStats.fallbacks.slice(0, 3).join('; ')}${sizeStats.fallbacks.length > 3 ? ` e mais ${sizeStats.fallbacks.length - 3}` : ''}.` : '')
      : '';
  async function uploadFiles(input: File[]) {
    if (pendingUploads.length) return;
    busy = true;
    notice = 'Processando arquivos…';
    progress = 0;
    try {
      const files = await expandFiles(input);
      if (pages.length + files.length > 500) throw new Error('Limite de 500 páginas por capítulo.');
      const repeated = files
        .filter((f, i) => files.findIndex((g) => g.name === f.name && g.size === f.size) !== i)
        .map((f) => f.name);
      repeatNote = repeated.length ? ` Atenção: ${repeated.length} página(s) repetida(s) na seleção: ${repeated.join(', ')}. Remova se não for intencional.` : '';
      sizeStats = { original: 0, final: 0, converted: 0, kept: 0, fallbacks: [] };
      pendingUploads = files;
      batchTotal = files.length;
      batchFiles = files;
      batchDone = 0;
      await resumeUploads();
    } catch (e) {
      notice = (e as Error).message;
    } finally {
      busy = false;
    }
  }
  $effect(() => {
    if (!uploading || pauseRequested || !pendingUploads.length) return;
    const interval = setInterval(() => {
      // If stalled for > 20s while not in active rate limit or transient retry wait
      if (
        uploading &&
        !pauseRequested &&
        pendingUploads.length > 0 &&
        !isRateLimited &&
        !isRetryingTransient &&
        Date.now() - lastProgressTime > 20000
      ) {
        lastProgressTime = Date.now();
        resumeUploads();
      }
    }, 5000);
    return () => clearInterval(interval);
  });

  async function resumeUploads() {
    if (uploading || !pendingUploads.length) return;
    busy = uploading = true;
    pauseRequested = false;
    confirmed = false;
    lastProgressTime = Date.now();
    try {
      await flushUploads(
        pendingUploads,
        async (file) => {
          notice = `Página ${batchFiles.indexOf(file) + 1}/${batchTotal}: ${optimizeWebp ? 'otimizando' : 'preparando'} ${file.name}`;
          // shortcut: a retry re-sends every slice of the page, leaving orphan media for slices already sent; fine while retries are rare.
          const results = [];
          const prepared = await preparePage(file, optimizeWebp).catch((e) => {
            throw new UploadPermanentError(`${file.name}: imagem ilegível ou corrompida (${(e as Error).message})`);
          });
          notice = `Página ${batchFiles.indexOf(file) + 1}/${batchTotal}: enviando ${file.name} — ${prepared.converted ? 'convertida para WebP' : 'original preservado'}, ${mb(prepared.originalBytes)} → ${mb(prepared.finalBytes)} (${Math.round((1 - prepared.finalBytes / prepared.originalBytes) * 100)}% menor)`;
          for (const image of prepared.blobs) {
            const response = await fetch('/api/upload?purpose=staff_chapter', {
              method: 'POST',
              headers: {
                'Content-Type': image.type,
                'x-media-purpose': 'staff_chapter'
              },
              body: image
            });
            if (response.status === 429) {
              const body = await response.json().catch(() => ({}));
              const retryAfter = Number(response.headers.get('Retry-After') || body.retryAfter) || 15;
              throw new UploadRateLimitError(retryAfter, body.error || 'Rate limit temporário');
            }
            const result = await response.json().catch(() => ({}));
            if (!response.ok) {
              const message = `${file.name}: ${result.message || `erro ${response.status}`}`;
              // 4xx (except timeout) is a verdict on this file; only network/5xx errors are worth retrying.
              if (response.status >= 400 && response.status < 500 && response.status !== 408) throw new UploadPermanentError(message);
              throw new Error(message);
            }
            results.push(result);
          }
          sizeStats.original += prepared.originalBytes;
          sizeStats.final += prepared.finalBytes;
          sizeStats[prepared.converted ? 'converted' : 'kept']++;
          if (prepared.fallback) sizeStats.fallbacks.push(`${prepared.fallback} (${file.name})`);
          return results;
        },
        (results, file) => {
          results.forEach((result: any, n: number) => {
            unsavedUploads.add(result.id);
            pages.push({ id: result.id, name: results.length > 1 ? `${file.name} (parte ${n + 1}/${results.length})` : file.name });
          });
          batchDone++;
          progress = Math.round((batchDone / batchTotal) * 100);
          lastProgressTime = Date.now();
          isRateLimited = false;
          rateLimitSeconds = 0;
          isRetryingTransient = false;
          transientRetrySeconds = 0;
        },
        () => pauseRequested,
        {
          maxRetries: 6,
          concurrency: 4,
          basePaceMs: 40,
          onRetry: (_file, attempt, waitSeconds, isRateLimit) => {
            lastProgressTime = Date.now();
            if (isRateLimit) {
              isRateLimited = waitSeconds > 0;
              rateLimitSeconds = waitSeconds;
              isRetryingTransient = false;
              transientRetrySeconds = 0;
              notice = waitSeconds > 0
                ? `Rate limit temporário do servidor. Aguardando ${waitSeconds}s…`
                : 'Retomando envio…';
            } else {
              isRateLimited = false;
              rateLimitSeconds = 0;
              isRetryingTransient = waitSeconds > 0;
              transientRetrySeconds = waitSeconds;
              transientAttempt = attempt;
              notice = waitSeconds > 0
                ? `Instabilidade de rede. Tentativa (${attempt}/6) em ${waitSeconds}s…`
                : `Tentando novamente (${attempt}/6)…`;
            }
          },
          onProgress: (stats) => {
            lastProgressTime = Date.now();
            uploadSpeedMBs = stats.speedMBs;
            isRateLimited = stats.isRateLimited;
            rateLimitSeconds = stats.rateLimitSecondsRemaining ?? 0;
            isRetryingTransient = stats.isRetryingTransient;
            transientRetrySeconds = stats.transientRetrySecondsRemaining ?? 0;
            transientAttempt = stats.transientAttempt ?? 0;
          }
        }
      );
      notice = pendingUploads.length
        ? 'Envio pausado. As páginas já enviadas foram preservadas.'
        : `Páginas enviadas. Confira a ordem e salve o rascunho.${sizeSummary()}${repeatNote}`;
    } catch (e) {
      isRateLimited = false;
      isRetryingTransient = false;
      notice = `${(e as Error).message} As páginas já enviadas foram preservadas. Tente novamente para continuar.`;
    } finally {
      busy = uploading = false;
    }
  }
  function move(index: number, delta: number) {
    const copy = [...pages];
    [copy[index], copy[index + delta]] = [copy[index + delta], copy[index]];
    pages = copy;
  }
  let actionState = $state<'idle' | 'saving' | 'saved' | 'publishing' | 'published' | 'unpublishing' | 'error'>('idle');

  async function save() {
    busy = true;
    actionState = 'saving';
    notice = '';
    try {
      const displayNumber = number.trim() || title.trim();
      if (!displayNumber) throw new Error('Informe um número/rótulo ou um título para o capítulo.');
      const identity = {
        displayNumber,
        title,
        kind: chapterKind,
        edition,
        language
      };
      const result = await action('editor', 'chapter', {
        id: data.chapter?.id,
        work_id: data.work.id,
        // `number` is only a legacy nullable projection.  The canonical key
        // and display label retain the authored text (for example 12.10).
        number: /^\d+(?:[.,]\d+)?$/.test(number.trim()) ? number.trim().replace(',', '.') : null,
        display_number: displayNumber,
        canonical_chapter_key: canonicalChapterKey(identity),
        chapter_order_key: chapterOrderKey(identity),
        chapter_kind: chapterKindForInput(identity),
        edition: edition.trim() || 'default',
        language: language.trim() || 'und',
        title,
        pages: pages.map((p) => p.id),
        scans: selectedScanIds
      });
      savedVersion = JSON.stringify({ number, title, chapterKind, edition, language, pages: pages.map((p) => p.id) });
      unsavedUploads.clear(); // now linked to the chapter
      confirmed = false;
      if (!data.chapter) {
        savedNavigation = true;
        try {
          await goto(adminChapterHref(data.work, result.chapterSlug || result.id));
        } finally {
          savedNavigation = false;
        }
      } else if (result.chapterSlug && data.chapterSlug && result.chapterSlug !== data.chapterSlug) {
        savedNavigation = true;
        try {
          await goto(adminChapterHref(data.work, result.chapterSlug), { replaceState: true });
        } finally {
          savedNavigation = false;
        }
      } else {
        notice = 'Rascunho salvo.';
        actionState = 'saved';
        await invalidateAll();
        setTimeout(() => {
          if (actionState === 'saved') actionState = 'idle';
        }, 3500);
      }
    } catch (e) {
      notice = (e as Error).message;
      actionState = 'error';
    } finally {
      busy = false;
    }
  }
  async function publish(unpublish = false) {
    if (!unpublish && (dirty || pendingUploads.length)) {
      notice = 'Salve as alterações e confira a prévia antes de publicar.';
      return;
    }
    busy = true;
    actionState = unpublish ? 'unpublishing' : 'publishing';
    notice = '';
    try {
      await action('editor', unpublish ? 'unpublish' : 'publish', {
        id: data.chapter?.id,
        confirmed_final: confirmed
      });
      notice = unpublish
        ? 'Capítulo despublicado. Você já pode corrigir as páginas.'
        : 'Publicado! O capítulo já está disponível no site.';
      actionState = unpublish ? 'idle' : 'published';
      await invalidateAll();
      setTimeout(() => {
        if (actionState === 'published') actionState = 'idle';
      }, 4000);
    } catch (e) {
      notice = (e as Error).message;
      actionState = 'error';
    } finally {
      busy = false;
    }
  }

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
</script>

<svelte:head>
  <title>Capítulo {number || 'Especial'} · {data.work.title} | Project Nox Admin</title>
</svelte:head>

<div class="chapter-editor-view">
  <!-- Top Breadcrumb & Status Bar -->
  <header class="editor-header">
    <div class="breadcrumb">
      <a href={adminWorkHref(data.work)}>{data.work.title}</a>
      <span>/</span>
      <span>{data.chapter ? `Capítulo ${number || 'Especial'}` : 'Adicionar capítulo'}</span>
      {#if data.chapter}
        <button type="button" class="btn-copy" data-testid="copiar-id-capitulo" onclick={() => copyText(String(data.chapter?.id || ''), 'ID do capítulo')}>Copiar ID</button>
        {#if copyMsg}<span class="copy-msg" role="status">{copyMsg}</span>{/if}
      {/if}
    </div>

    <div class="header-title-bar">
      <div class="title-group">
        <h1 style="font-size:32px">Uma página de cada vez.</h1>
        <p class="small">1. Dados do capítulo → 2. Enviar páginas → 3. Conferir → 4. Publicar</p>
      </div>

      <div class="status-badge-area">
        {#if actionState === 'saving'}
          <span class="action-pill saving"><Loader2 size={13} class="spin" /> Salvando rascunho…</span>
        {:else if actionState === 'saved'}
          <span class="action-pill saved"><CheckCircle2 size={13} /> Rascunho salvo</span>
        {:else if actionState === 'publishing'}
          <span class="action-pill publishing"><Loader2 size={13} class="spin" /> Publicando no site…</span>
        {:else if actionState === 'published'}
          <span class="action-pill published"><CheckCircle2 size={13} /> Publicado no ar</span>
        {:else if actionState === 'unpublishing'}
          <span class="action-pill saving"><Loader2 size={13} class="spin" /> Despublicando…</span>
        {:else if actionState === 'error'}
          <span class="action-pill error"><AlertCircle size={13} /> Erro na operação</span>
        {:else if data.chapter?.published_at}
          <span class="action-pill live"><span class="dot-live"></span> Publicado</span>
        {:else if data.chapter}
          <span class="action-pill draft"><span class="dot-draft"></span> Rascunho</span>
        {:else}
          <span class="action-pill draft"><span class="dot-draft"></span> Novo Capítulo</span>
        {/if}
      </div>
    </div>
  </header>

  {#if notice}
    <div class="notice" role="status">{notice}</div>
  {/if}

  {#if data.chapterProvenance}
    <details class="chapter-origin-panel">
      <summary>
        <span>Origem do capítulo</span>
        <strong>{data.chapterProvenance.name}</strong>
      </summary>
      <div class="chapter-origin-content">
        <dl>
          <div><dt>Fonte</dt><dd>{data.chapterProvenance.name} <code>{data.chapterProvenance.id}</code></dd></div>
          <div><dt>Source Chapter ID</dt><dd><code>{data.chapterProvenance.sourceChapterId}</code></dd></div>
          <div><dt>Capítulo canônico</dt><dd><code>{data.chapterProvenance.canonicalChapterId}</code></dd></div>
          <div><dt>Work ID</dt><dd><code>{data.chapterProvenance.workId}</code></dd></div>
          <div><dt>Importado em</dt><dd>{formatAuditDate(data.chapterProvenance.importedAt)}</dd></div>
          <div><dt>Mapping</dt><dd>{data.chapterProvenance.status}{data.chapterProvenance.pageProvider ? ' · provedor de páginas' : ''}</dd></div>
        </dl>
        {#if data.chapterProvenance.sourceUrl}
          <a href={data.chapterProvenance.sourceUrl} target="_blank" rel="noopener noreferrer">Abrir capítulo na fonte</a>
        {/if}
        {#if data.chapterProvenance.alternatives.length > 0}
          <p>
            Outras fontes registradas:
            {data.chapterProvenance.alternatives.map((alternative) => alternative.name).join(', ')}
          </p>
        {/if}
      </div>
    </details>
  {/if}

  <!-- Main Workspace -->
  <div class="editor-grid">
    <!-- Chapter Metadata Card -->
    <section class="panel form-panel">
      <div class="panel-header">
        <FileText size={18} class="panel-icon" />
        <h2>Dados do Capítulo</h2>
      </div>

      {#if !data.chapter?.published_at && !finalsChecked}
        <details class="staff-import-accordion">
          <summary>Importação opcional da central</summary>
          <div class="staff-import-body">
            <p class="small muted">
              Para arquivos deste computador, use o upload abaixo. A central só será consultada se você solicitar.
            </p>
            <button class="button secondary compact" onclick={loadFinals} disabled={busy || loadingFinals}>
              {#if loadingFinals}
                <Loader2 size={14} class="spin" />
                <span>Consultando…</span>
              {:else}
                <span>Consultar capítulos finais da central</span>
              {/if}
            </button>
          </div>
        </details>
      {/if}

      {#if finals.length && !data.chapter?.published_at}
        <div class="finals-picker-card">
          <div class="finals-picker-info">
            <strong>Capítulos aprovados na central</strong>
            <p class="small muted">Importe o arquivo final e confira as páginas antes de publicar.</p>
          </div>
          <div class="finals-picker-controls">
            <select class="control" bind:value={sourceChapter} aria-label="Capítulo final da central">
              <option value="">Selecionar capítulo</option>
              {#each finals as final (final.id)}
                <option value={final.id}>Capítulo {final.number}{final.title ? ` — ${final.title}` : ''}</option>
              {/each}
            </select>
            <button
              class="button secondary"
              onclick={importFinal}
              disabled={busy || !!pendingUploads.length || !sourceChapter}
            >
              Importar páginas finais
            </button>
          </div>
        </div>
      {/if}

      <div class="form-grid">
        <label class="field">
          Número/rótulo do capítulo
          <input
            type="text"
            bind:value={number}
            disabled={!!data.chapter?.published_at}
            maxlength="80"
            placeholder="12.10 ou Prólogo"
          />
        </label>

        <label class="field">
          Título opcional
          <input
            type="text"
            bind:value={title}
            maxlength="200"
            disabled={!!data.chapter?.published_at}
          />
        </label>

        <label class="field">
          Tipo
          <select bind:value={chapterKind} disabled={!!data.chapter?.published_at}>
            <option value="chapter">Capítulo</option>
            <option value="special">Especial</option>
          </select>
        </label>

        <label class="field">
          Edição
          <input type="text" bind:value={edition} maxlength="80" disabled={!!data.chapter?.published_at} placeholder="default" />
        </label>

        <label class="field">
          Idioma
          <input type="text" bind:value={language} maxlength="35" disabled={!!data.chapter?.published_at} placeholder="pt-BR" />
        </label>

        <!-- Scan Attribution Selector -->
        <div class="field col-full">
          <span class="field-label">Scans / Tradução deste Capítulo</span>
          <div class="chapter-scans-chips">
            {#each data.allScans as scan (scan.id)}
              <label class="scan-chip-label" class:active={selectedScanIds.includes(scan.id)} class:is-official={scan.is_official}>
                <input
                  type="checkbox"
                  bind:group={selectedScanIds}
                  value={scan.id}
                  class="scan-checkbox"
                  disabled={!!data.chapter?.published_at}
                />
                {#if scan.is_official}
                  <Shield size={13} class="icon-gold" />
                {/if}
                <span>{scan.name}</span>
                {#if scan.is_official}
                  <span class="badge-official-mini">OFICIAL</span>
                {/if}
              </label>
            {/each}
          </div>
          <small class="small muted">
            {#if !selectedScanIds.length}
              Nenhuma scan selecionada (o capítulo não exibirá nome de scan falso).
            {:else}
              Scan(s) vinculada(s): {data.allScans.filter((s: any) => selectedScanIds.includes(s.id)).map((s: any) => s.name).join(' × ')}
            {/if}
          </small>
        </div>
      </div>

      {#if !data.chapter?.published_at}
        <div class="upload-section">
          <label
            class="upload-zone"
            ondragover={(e) => { e.preventDefault(); e.stopPropagation(); }}
            ondrop={async (e) => {
              e.preventDefault();
              e.stopPropagation();
              if (busy || pendingUploads.length) return;
              const dt = e.dataTransfer;
              if (!dt || !dt.files || !dt.files.length) return;
              await uploadFiles(Array.from(dt.files));
            }}
          >
            <span aria-hidden="true">+</span>
            <strong>Selecione imagens ou um arquivo ZIP / CBZ</strong>
            <small>Formatos aceitos: ZIP, CBZ, PNG, JPEG, WebP, AVIF. Ordenação automática por nome.</small>
            <span class="file-choice">Escolher arquivos</span>
            <input
              type="file"
              aria-label="Selecionar imagens ou arquivo ZIP/CBZ"
              multiple
              accept=".zip,.cbz,image/png,image/jpeg,image/webp,image/avif,application/zip,application/x-zip-compressed,application/vnd.comicbook+zip,application/x-cbz"
              onchange={upload}
              disabled={busy || !!pendingUploads.length}
            />
          </label>
          <label class="optimize-toggle">
            <input
              type="checkbox"
              bind:checked={optimizeWebp}
              onchange={() => localStorage.setItem('nox-optimize-webp', optimizeWebp ? '1' : '0')}
              disabled={busy || !!pendingUploads.length}
            />
            Conversão automática para WebP (recomendado; o servidor garante WebP final para carregamento mais rápido)
          </label>
        </div>
      {/if}

      {#if uploading}
        <div class="upload-live-metrics-card">
          <div class="metrics-header-row">
            <span class="metrics-title">
              Enviando página <strong>{Math.min(batchTotal, batchDone + 1)}</strong> de <strong>{batchTotal}</strong>
            </span>
            <div class="metrics-chips">
              {#if uploadSpeedMBs > 0}
                <span class="metric-chip speed">{uploadSpeedMBs} MB/s</span>
              {/if}
              <span class="metric-chip percent">{progress}%</span>
            </div>
          </div>

          <div class="progress" style="margin:8px 0">
            <span style="width:{progress}%"></span>
          </div>

          {#if isRateLimited && rateLimitSeconds > 0}
            <div class="cooldown-alert">
              <Clock size={13} class="spin" />
              <span>Rate limit temporário do servidor. Cooldown: <strong>{rateLimitSeconds}s</strong> · Retomada automática imediata.</span>
            </div>
          {:else if isRetryingTransient && transientRetrySeconds > 0}
            <div class="cooldown-alert transient-alert">
              <RefreshCw size={13} class="spin" />
              <span>Instabilidade temporária de rede. Nova tentativa ({transientAttempt}/6) em <strong>{transientRetrySeconds}s</strong>…</span>
            </div>
          {/if}
        </div>
      {:else if busy && progress > 0}
        <div class="progress" style="margin:20px 0">
          <span style="width:{progress}%"></span>
        </div>
      {/if}

      {#if pendingUploads.length}
        <div class="row" style="margin-top:16px">
          <span class="small">{pendingUploads.length} páginas pendentes</span>
          {#if uploading}
            <button
              class="button secondary compact"
              disabled={pauseRequested}
              onclick={() => (pauseRequested = true)}
            >
              {pauseRequested ? 'Pausando após esta página…' : 'Pausar envio'}
            </button>
          {:else}
            <button class="button secondary compact" onclick={resumeUploads} disabled={busy}>
              Continuar envio
            </button>
            <button
              class="button secondary compact"
              disabled={busy}
              onclick={() => {
                if (
                  window.confirm(
                    'Descartar as páginas ainda não enviadas? As páginas recebidas serão preservadas.'
                  )
                ) {
                  pendingUploads = [];
                  notice = 'Pendências descartadas. Confira as páginas recebidas antes de salvar.';
                }
              }}
            >
              Descartar pendentes
            </button>
          {/if}
        </div>
      {/if}
    </section>

    <!-- Pages Gallery Card -->
    <section class="panel pages-panel">
      <div class="row between" style="margin:0 0 20px">
        <div class="title-with-icon">
          <Layers size={18} class="panel-icon" />
          <h3 style="margin:0">{pages.length} páginas</h3>
        </div>
        <span class="small muted">Ordem de leitura: esquerda para direita</span>
      </div>

      {#if pages.length === 0}
        <div class="empty-pages-state">
          <Layers size={40} class="empty-icon" />
          <h3>Nenhuma página carregada</h3>
          <p class="small muted">Envie imagens ou um arquivo ZIP acima para montar o capítulo.</p>
        </div>
      {:else}
        <div class="page-grid">
          {#each pages as page, index (`${index}:${page.id}`)}<!-- B-078: position in the key; the same media can repeat in a chapter (4k cases in production) -->
            <div class="page-tile">
              <img
                src={resolveMediaResizeUrl(page.id, 256)}
                alt="Página {index + 1}: {page.name}"
                loading="lazy"
                decoding="async"
                width="160"
                height="220"
              />
              <div>
                <strong>{index + 1}</strong>
                <span>{page.name}</span>
              </div>
              {#if !data.chapter?.published_at}
                <div class="page-controls">
                  <button
                    aria-label="Mover página {index + 1} para antes"
                    disabled={index === 0 || busy}
                    onclick={() => move(index, -1)}
                  >
                    ←
                  </button>
                  <button
                    aria-label="Mover página {index + 1} para depois"
                    disabled={index === pages.length - 1 || busy}
                    onclick={() => move(index, 1)}
                  >
                    →
                  </button>
                  <button
                    aria-label="Remover página {index + 1}"
                    disabled={busy}
                    onclick={() => removePage(index)}
                  >
                    Remover
                  </button>
                </div>
              {/if}
            </div>
          {/each}
        </div>
      {/if}

      <!-- Bottom Actions for Draft/Preview -->
      <div class="row" style="margin-top:30px">
        {#if !data.chapter?.published_at}
          <button
            class="button"
            onclick={save}
            disabled={busy || !!pendingUploads.length || !pages.length}
          >
            {#if actionState === 'saving'}
              <Loader2 size={15} class="spin" />
              <span>Salvando…</span>
            {:else}
              Salvar rascunho
            {/if}
          </button>
        {/if}

        {#if data.chapter}
          <a
            class="button secondary"
            href="/ler/{data.chapter.id}?preview=1"
            target="_blank"
            rel="noreferrer"
          >
            Visualizar capítulo ↗
          </a>
        {/if}
      </div>
    </section>

    <!-- Publication Control Panel -->
    {#if data.chapter}
      <section class="panel publication-panel">
        <h2 style="font-size:23px">{data.chapter.published_at ? 'Capítulo publicado' : 'Tudo conferido?'}</h2>

        {#if data.chapter.published_at}
          <p class="small">
            Despublique antes de fazer correções. As páginas deixam de ser acessíveis publicamente.
          </p>
          <button
            class="button secondary"
            onclick={() => publish(true)}
            disabled={busy}
          >
            {#if actionState === 'unpublishing'}
              <Loader2 size={15} class="spin" />
              <span>Despublicando…</span>
            {:else}
              Despublicar para corrigir
            {/if}
          </button>
        {:else}
          <p class="small">
            {dirty
              ? 'Há alterações não salvas. Salve o rascunho antes de conferir e publicar.'
              : 'Abra a prévia e confira todas as páginas antes de publicar.'}
          </p>

          <label class="small row" style="margin:20px 0">
            <input type="checkbox" bind:checked={confirmed} />
            Confirmo que são páginas finais, revisadas e autorizadas para publicação.
          </label>

          <button
            class="button"
            onclick={() => publish()}
            disabled={busy || !!pendingUploads.length || !confirmed || dirty}
          >
            {#if actionState === 'publishing'}
              <Loader2 size={15} class="spin" />
              <span>Publicando…</span>
            {:else}
              Publicar capítulo
            {/if}
          </button>
        {/if}
      </section>
    {/if}

    <!-- ADMIN Zone: Delete Chapter -->
    {#if data.role === 'ADMIN' && data.chapter}
      <DeleteContent
        id={data.chapter.id}
        label={`Capítulo ${chapterIdentityLabel(data.chapter)}`}
        kind="chapter"
        destination={adminWorkHref(data.work)}
      />
    {/if}
  </div>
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
  .chapter-editor-view {
    display: flex;
    flex-direction: column;
    gap: 24px;
  }

  .editor-header {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .breadcrumb {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
    color: var(--muted);
  }

  .breadcrumb a {
    color: var(--muted);
    text-decoration: none;
    transition: color 0.15s ease;
  }

  .breadcrumb a:hover {
    color: var(--fg);
  }

  .header-title-bar {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
  }

  .title-group h1 {
    font-size: 28px;
    font-weight: 700;
    margin: 0 0 4px;
    color: #f8fafc;
    letter-spacing: -0.02em;
  }

  .status-badge-area {
    display: flex;
    align-items: center;
  }

  .action-pill {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 6px 14px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.02em;
  }

  .action-pill.saving {
    background: rgba(245, 158, 11, 0.15);
    color: #f59e0b;
    border: 1px solid rgba(245, 158, 11, 0.3);
  }

  .action-pill.saved {
    background: rgba(16, 185, 129, 0.15);
    color: #10b981;
    border: 1px solid rgba(16, 185, 129, 0.3);
  }

  .action-pill.publishing {
    background: rgba(168, 85, 247, 0.18);
    color: #c084fc;
    border: 1px solid rgba(168, 85, 247, 0.35);
  }

  .action-pill.published {
    background: rgba(16, 185, 129, 0.18);
    color: #34d399;
    border: 1px solid rgba(16, 185, 129, 0.35);
  }

  .action-pill.error {
    background: rgba(239, 68, 68, 0.15);
    color: #f87171;
    border: 1px solid rgba(239, 68, 68, 0.3);
  }

  .action-pill.live {
    background: rgba(16, 185, 129, 0.1);
    color: #34d399;
    border: 1px solid rgba(16, 185, 129, 0.25);
  }

  .action-pill.draft {
    background: rgba(148, 163, 184, 0.1);
    color: #94a3b8;
    border: 1px solid rgba(148, 163, 184, 0.2);
  }

  .dot-live {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: #10b981;
    box-shadow: 0 0 6px rgba(16, 185, 129, 0.7);
  }

  .dot-draft {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: #94a3b8;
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

  .editor-grid {
    display: flex;
    flex-direction: column;
    gap: 24px;
  }

  .panel {
    background: #110d1a;
    border: 1px solid #231b31;
    border-radius: 14px;
    padding: 24px;
  }

  .panel-header {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 20px;
  }

  .title-with-icon {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  :global(.panel-icon) {
    color: var(--purple, #a78bfa);
  }

  .panel-header h2 {
    font-size: 18px;
    font-weight: 600;
    color: #f1f5f9;
    margin: 0;
  }

  /* Staff accordion */
  .staff-import-accordion {
    margin-bottom: 20px;
    background: #181224;
    border: 1px solid #2d213f;
    border-radius: 10px;
    overflow: hidden;
  }

  .staff-import-accordion summary {
    padding: 12px 16px;
    font-size: 13px;
    font-weight: 500;
    color: #c4b5fd;
    cursor: pointer;
    user-select: none;
  }

  .staff-import-body {
    padding: 14px 16px 18px;
    border-top: 1px solid #2d213f;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .finals-picker-card {
    background: #181224;
    border: 1px solid #3d2b56;
    border-radius: 10px;
    padding: 16px;
    margin-bottom: 20px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .finals-picker-controls {
    display: flex;
    gap: 12px;
    flex-wrap: wrap;
  }

  .form-grid {
    display: grid;
    grid-template-columns: 1fr 2fr;
    gap: 18px;
    margin-bottom: 20px;
  }

  @media (max-width: 680px) {
    .form-grid {
      grid-template-columns: 1fr;
    }

    .panel {
      padding: 16px 14px;
    }

    .panel-header {
      flex-wrap: wrap;
    }

    .header-title-bar {
      flex-direction: column;
      align-items: stretch;
    }

    .title-group h1 {
      font-size: 22px;
      overflow-wrap: anywhere;
    }

    .page-grid {
      grid-template-columns: repeat(auto-fill, minmax(120px, 1fr));
      gap: 10px;
    }

    .page-controls button {
      min-height: 36px;
      flex: 1 1 0;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: 8px;
    font-size: 12px;
    font-weight: 600;
    color: #cbd5e1;
  }

  .field input {
    background: #090610;
    border: 1px solid #2a2039;
    color: #f1f5f9;
    padding: 10px 14px;
    border-radius: 8px;
    font-size: 14px;
    transition: border-color 0.15s ease;
  }

  .field input:focus {
    outline: none;
    border-color: #9333ea;
  }

  .field input:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  .col-full {
    grid-column: 1 / -1;
  }

  .field-label {
    font-size: 12px;
    font-weight: 700;
    color: #dfc28d;
  }

  .chapter-scans-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 4px;
  }

  .scan-chip-label {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 6px 12px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.08);
    font-size: 12px;
    color: #cbd5e1;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .scan-chip-label:hover {
    background: rgba(255, 255, 255, 0.08);
    color: #ffffff;
  }

  .scan-chip-label.active {
    background: rgba(139, 92, 246, 0.2);
    border-color: rgba(139, 92, 246, 0.5);
    color: #ffffff;
    font-weight: 600;
  }

  .scan-chip-label.is-official {
    border-color: rgba(201, 170, 115, 0.35);
  }

  .scan-chip-label.is-official.active {
    background: rgba(201, 170, 115, 0.2);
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

  /* Upload dropzone */
  .upload-zone {
    position: relative;
    border: 1px dashed #70518d;
    border-radius: 12px;
    padding: 35px 20px;
    display: flex;
    align-items: center;
    flex-direction: column;
    gap: 12px;
    background: #1b1424;
    cursor: pointer;
    text-align: center;
    transition: all 0.2s ease;
  }

  .upload-zone:hover {
    border-color: #a855f7;
    background: #20172b;
  }

  .upload-zone > span {
    font-size: 30px;
    color: var(--purple);
  }

  .upload-zone strong {
    font-size: 14px;
    color: #f1f5f9;
  }

  .upload-zone small {
    font-size: 11px;
    color: var(--muted);
  }

  .upload-zone input {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    opacity: 0;
    cursor: pointer;
  }

  .upload-zone:focus-within {
    outline: 2px solid var(--purple);
    outline-offset: 4px;
  }

  .upload-zone:has(input:disabled) {
    opacity: 0.55;
  }

  .upload-zone .file-choice {
    font-size: 12px;
    font-weight: 650;
    padding: 9px 16px;
    border-radius: 8px;
    background: #352643;
    border: 1px solid #684781;
    color: #e9d5ff;
  }

  /* Progress */
  .progress {
    height: 8px;
    background: #20172e;
    border-radius: 999px;
    position: relative;
    overflow: hidden;
  }

  .progress > span {
    display: block;
    height: 100%;
    background: linear-gradient(90deg, #9333ea, #c084fc);
    transition: width 0.2s ease;
  }

  .chapter-origin-panel {
    border: 1px solid rgba(223, 194, 141, 0.24);
    border-radius: 10px;
    background: rgba(223, 194, 141, 0.06);
  }

  .chapter-origin-panel summary {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 11px 14px;
    cursor: pointer;
    color: #dce2ee;
    font-size: 12px;
  }

  .chapter-origin-panel summary strong {
    color: #f1d59d;
  }

  .chapter-origin-content {
    padding: 0 14px 13px;
    color: #c5ccda;
    font-size: 12px;
  }

  .chapter-origin-content dl {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px 16px;
    margin: 0;
  }

  .chapter-origin-content dl > div {
    min-width: 0;
  }

  .chapter-origin-content dt {
    color: #8490a5;
    font-size: 10px;
    font-weight: 750;
    letter-spacing: 0.04em;
    text-transform: uppercase;
  }

  .chapter-origin-content dd {
    margin: 2px 0 0;
    overflow-wrap: anywhere;
  }

  .chapter-origin-content code {
    color: #b6bfd2;
    font-size: 11px;
  }

  .chapter-origin-content a {
    display: inline-flex;
    margin-top: 11px;
    color: #dfc28d;
    font-size: 11px;
    font-weight: 700;
  }

  .chapter-origin-content p {
    margin: 10px 0 0;
    color: #98a2b8;
  }

  @media (max-width: 620px) {
    .chapter-origin-content dl {
      grid-template-columns: 1fr;
    }
  }

  /* Pages gallery */
  .empty-pages-state {
    padding: 48px 24px;
    text-align: center;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
  }

  :global(.empty-icon) {
    color: #3b2a52;
  }

  .empty-pages-state h3 {
    margin: 0;
    font-size: 16px;
    color: #cbd5e1;
  }

  .page-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(130px, 1fr));
    gap: 16px;
  }

  .page-tile {
    background: #0e0c14;
    border: 1px solid #302538;
    border-radius: 8px;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    transition: border-color 0.15s ease;
  }

  .page-tile:hover {
    border-color: #553e68;
  }

  .page-tile > img {
    width: 100%;
    height: 180px;
    object-fit: contain;
    background: #18131e;
  }

  .page-tile > div {
    padding: 9px;
    display: flex;
    gap: 8px;
    align-items: center;
  }

  .page-tile strong {
    color: var(--gold);
    font-size: 12px;
  }

  .page-tile span {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    font-size: 9px;
    color: var(--muted);
  }

  .page-controls {
    display: flex;
    align-items: center;
    gap: 4px;
    border-top: 1px solid #1f1826;
    background: #0a080f;
  }

  .page-controls button {
    background: #27202e;
    border: 0;
    padding: 6px;
    font-size: 10px;
    border-radius: 4px;
    color: #cbd5e1;
    cursor: pointer;
    transition: background 0.15s ease;
  }

  .page-controls button:hover:not(:disabled) {
    background: #3c2a4f;
    color: #ffffff;
  }

  .page-controls button:last-child {
    margin-left: auto;
  }

  .upload-live-metrics-card {
    background: rgba(223, 194, 141, 0.04);
    border: 1px solid rgba(223, 194, 141, 0.2);
    border-radius: 10px;
    padding: 14px 16px;
    margin: 18px 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .metrics-header-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 13px;
    flex-wrap: wrap;
    gap: 8px;
  }

  .metrics-title {
    color: #e2e8f0;
  }

  .metrics-title strong {
    color: #dfc28d;
  }

  .metrics-chips {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .metric-chip {
    font-size: 11px;
    font-weight: 700;
    padding: 2px 8px;
    border-radius: 6px;
    font-variant-numeric: tabular-nums;
  }

  .metric-chip.speed {
    background: rgba(16, 185, 129, 0.15);
    color: #34d399;
    border: 1px solid rgba(16, 185, 129, 0.3);
  }

  .metric-chip.percent {
    background: rgba(223, 194, 141, 0.15);
    color: #dfc28d;
    border: 1px solid rgba(223, 194, 141, 0.3);
  }

  .cooldown-alert {
    display: flex;
    align-items: center;
    gap: 8px;
    background: rgba(245, 158, 11, 0.12);
    border: 1px solid rgba(245, 158, 11, 0.3);
    color: #fbbf24;
    padding: 6px 12px;
    border-radius: 6px;
    font-size: 11.5px;
    margin-top: 4px;
  }

  .cooldown-alert.transient-alert {
    background: rgba(59, 130, 246, 0.12);
    border: 1px solid rgba(59, 130, 246, 0.3);
    color: #60a5fa;
  }
.optimize-toggle { display: flex; gap: 0.5rem; align-items: flex-start; margin-top: 0.75rem; font-size: 0.85rem; cursor: pointer; }
  .optimize-toggle input { margin-top: 0.2rem; }
</style>
