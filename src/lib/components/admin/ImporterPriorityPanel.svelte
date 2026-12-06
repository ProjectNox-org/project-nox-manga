<script lang="ts">
  import { enhance } from '$app/forms';
  import { onMount } from 'svelte';
  import {
    ExternalLink,
    SlidersHorizontal,
    ListOrdered,
    Globe,
    Clock,
    CheckCircle2,
    XCircle,
    AlertTriangle,
    RotateCw,
    BookOpen,
    Sparkles
  } from '@lucide/svelte';
  import { humanizeImporterError } from '$lib/importer-errors';
  import { formatDynamicQueuePosition } from '$lib/importer-priority';
  import { adminWorkHref } from '$lib/admin-urls';

  let { onChanged, onActiveCountChange }: { onChanged?: () => void; onActiveCountChange?: (count: number) => void } = $props();

  let q = $state('');
  let results = $state<any>(null);
  let searching = $state(false);
  let selected = $state<any>(null);
  let reason = $state('');
  let list = $state<any>(null);
  let listError = $state('');
  let notice = $state<{ ok: boolean; text: string } | null>(null);
  let conflict = $state<any>(null);
  let busy = $state('');
  let timer: ReturnType<typeof setTimeout> | undefined;
  let seq = 0;

  async function search() {
    const term = q.trim();
    if (term.length < 2) {
      results = null;
      return;
    }
    const mine = ++seq;
    searching = true;
    try {
      const res = await fetch(`/api/admin/importer/search-candidates?q=${encodeURIComponent(term)}`);
      const body = await res.json().catch(() => ({}));
      if (mine !== seq) return;
      results = res.ok ? body : { candidates: [], error: body.error || `Falha na busca (HTTP ${res.status}).` };
    } catch {
      if (mine === seq) results = { candidates: [], error: 'Sem conexão com o servidor. Tente novamente.' };
    } finally {
      if (mine === seq) searching = false;
    }
  }

  function onInput() {
    clearTimeout(timer);
    timer = setTimeout(search, 350);
  }

  async function loadList() {
    try {
      const res = await fetch('/api/admin/importer/prioridades');
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        listError = body.error || `Falha ao carregar as prioridades (HTTP ${res.status}).`;
        return;
      }
      const activeList = body.active || [];
      const visibleHistory = (body.history || []).filter((r: any) => r.status !== 'CANCELLED');
      list = { ...body, active: activeList, history: visibleHistory };
      onActiveCountChange?.(activeList.length);
      listError = '';
    } catch {
      listError = 'Sem conexão com o servidor. A lista pode estar desatualizada.';
    }
  }

  let sources = $state<any[] | null>(null);
  let sourcesError = $state('');
  let sourceFilter = $state('');
  const AVAIL: Record<string, string> = {
    disponivel: 'Disponível',
    instavel: 'Instável (falhas recentes)',
    'em-pausa': 'Em pausa temporária',
    desativada: 'Desativada'
  };
  const shownSources = $derived(
    (sources || []).filter((s) => {
      const f = sourceFilter.trim().toLowerCase();
      return !f || s.name.toLowerCase().includes(f) || s.host.includes(f);
    })
  );
  const linkHint = $derived.by(() => {
    const t = q.trim();
    if (!sources || !/^(https?:\/\/)?(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(\/|$)/i.test(t)) return '';
    let host = '';
    try {
      host = new URL(/^https?:/i.test(t) ? t : `https://${t}`).hostname.toLowerCase().replace(/^www\./, '');
    } catch {
      return '';
    }
    if (host === location.hostname.replace(/^www\./, '')) return '';
    const src = sources.find((s) => s.host === host);
    if (!src) {
      return `${host} não é uma fonte suportada pelo Importer: links dele não podem ser priorizados. Confira a lista de fontes suportadas abaixo ou busque a obra pelo título.`;
    }
    return src.availability === 'desativada' ? `${src.name} está desativada no Importer: links dela não podem ser priorizados.` : '';
  });

  async function loadSources() {
    try {
      const res = await fetch('/api/admin/importer/fontes-suportadas');
      const body = await res.json().catch(() => ({}));
      if (!res.ok) sourcesError = body.error || `Falha ao carregar as fontes (HTTP ${res.status}).`;
      else {
        sources = body.sources;
        sourcesError = '';
      }
    } catch {
      sourcesError = 'Sem conexão com o servidor.';
    }
  }

  onMount(() => {
    loadList();
    loadSources();
    const t = setInterval(() => document.visibilityState === 'visible' && loadList(), 30_000);
    return () => clearInterval(t);
  });

  const when = (v: string | null) =>
    v ? new Date(v).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '—';
  const n = (v: unknown) => Number(v || 0).toLocaleString('pt-BR');
  const STATUS: Record<string, string> = {
    QUEUED: 'Ativa',
    IMPORTING: 'Ativa',
    RETRYING: 'Em nova tentativa',
    BLOCKED: 'Com bloqueio',
    COMPLETED: 'Concluída',
    CANCELLED: 'Cancelada'
  };
  const WORK_STATUS: Record<string, string> = {
    ONGOING: 'Em andamento',
    COMPLETED: 'Concluída',
    HIATUS: 'Em hiato',
    CANCELLED: 'Cancelada'
  };

  function formatEta(minutes: number | null | undefined, qinfo: any): string {
    if (qinfo?.pending === 0) return 'Sem tarefas pendentes na fila';
    if (typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0) {
      if (minutes < 60) return `Estimativa atual: ~${minutes} min (ritmo recente real)`;
      const h = Math.floor(minutes / 60);
      const m = minutes % 60;
      return `Estimativa atual: ~${h}h${m ? ` ${m}min` : ''} (ritmo recente real)`;
    }
    if ((qinfo?.retry_wait ?? 0) > 0 && qinfo?.next_run_at) {
      return `Aguardando próxima janela (${when(qinfo.next_run_at)}) · estimativa indisponível no momento`;
    }
    return 'Estimativa indisponível no momento — depende da velocidade e janela da fonte';
  }

  function explainWaiting(qinfo: any) {
    if (!qinfo || qinfo.pending === 0 || qinfo.running > 0) return '';
    if ((qinfo.catalog_pending ?? 0) > 0 && (qinfo.chapter_pending ?? 0) === 0) {
      return 'Aguardando a verificação de catálogo na fonte para listar os capítulos.';
    }
    if ((qinfo.retry_wait ?? 0) > 0 && qinfo.next_run_at) {
      return `Em pausa para nova tentativa automática (prevista para ${when(qinfo.next_run_at)}).`;
    }
    if (qinfo.next_run_at && Date.parse(qinfo.next_run_at) > Date.now()) {
      return `Próxima verificação agendada para ${when(qinfo.next_run_at)}.`;
    }
    return 'Na fila prioritária Staff — assume o próximo slot livre do Importer (lançamentos novos P0 continuam à frente).';
  }

  const submit = (key: string, onSuccess?: (data: any) => void) => () => {
    busy = key;
    notice = null;
    return async ({ result }: any) => {
      busy = '';
      if (result.type === 'success' && result.data?.conflict) {
        conflict = result.data;
      } else if (result.type === 'success') {
        notice = { ok: true, text: result.data?.message || 'Feito.' };
        onSuccess?.(result.data);
      } else if (result.type === 'failure') {
        notice = { ok: false, text: result.data?.error || 'Não foi possível concluir.' };
      } else {
        notice = { ok: false, text: 'Sem conexão com o servidor. Nada foi alterado; tente novamente.' };
      }
      await loadList();
      if (result.type === 'success') {
        if (key.startsWith('cancel-') || key.startsWith('done-')) {
          onActiveCountChange?.(0);
        }
        onChanged?.();
      }
    };
  };
  const afterPrioritize = () => {
    conflict = null;
    selected = null;
    reason = '';
    results = null;
    q = '';
  };
</script>

<section class="pr" aria-label="Priorizar obra no Importer">
  <h3>Priorizar obra</h3>
  <p class="pr-muted">
    A obra escolhida passa à frente da fila regular (P1 e P2) com prioridade Staff. Lançamentos acompanhados (P0)
    continuam com prioridade máxima e as demais obras não param.
  </p>

  {#if notice}<p class={notice.ok ? 'pr-ok' : 'pr-alert'} role="status">{notice.text}</p>{/if}

  <label class="pr-search">Buscar obra pelo título ou colar o link da obra numa fonte
    <input
      type="search"
      bind:value={q}
      oninput={onInput}
      placeholder="Ex.: Solo Leveling ou link da obra"
      autocomplete="off"
      maxlength="300"
    />
  </label>
  {#if linkHint}<p class="pr-alert" role="alert">{linkHint}</p>{/if}
  {#if searching}<p class="pr-muted" role="status">Buscando…</p>{/if}
  {#if results && !searching && !linkHint}
    {#if results.note}<p class="pr-info" role="note">{results.note}</p>{/if}
    {#if results.error}<p class="pr-alert" role="alert">{results.error}</p>{/if}
    {#if results.didYouMean}<p class="pr-muted">Nenhum título exato. Você quis dizer:</p>{/if}
    {#if results.candidates?.length}
      <ul class="pr-results" aria-label="Obras encontradas">
        {#each results.candidates as c (c.workId)}
          <li class="pr-cand-wrap" class:sel={selected?.workId === c.workId}>
            <button
              type="button"
              class="pr-cand"
              class:sel={selected?.workId === c.workId}
              aria-pressed={selected?.workId === c.workId}
              onclick={() => (selected = c)}
            >
              {#if c.coverId}<img src="/media/{c.coverId}?size=thumb&v=3" alt="" loading="lazy" />{:else}<span class="pr-nocover">NOX</span>{/if}
              <span class="pr-cand-body">
                <strong>{c.title}</strong>
                {#if c.aliases?.length}<span class="pr-muted">Apelidos: {c.aliases.join(' · ')}</span>{/if}
                <span class="pr-muted">
                  {[c.kind, c.status ? (WORK_STATUS[c.status] || c.status) : null, c.ageRating >= 18 ? '18+' : null, c.releaseYear].filter(Boolean).join(' · ')}
                  {#if [c.kind, c.status, c.releaseYear].some(Boolean)} · {/if}
                  {n(c.chapters)} capítulo(s) no catálogo
                  {#if c.pendingTasks > 0} · {n(c.pendingTasks)} na fila{/if}
                </span>
                {#if c.synopsis}<span class="pr-syn">{c.synopsis}{c.synopsis.length >= 218 ? '…' : ''}</span>{/if}
                <span class="pr-tags-row">
                  {#if c.tracked}<span class="pr-tag ok">Acompanhada pelo Importer</span>{:else}<span class="pr-tag warn">Sem vínculo no Importer</span>{/if}
                  {#if c.prioritized}<span class="pr-tag">já em prioridade</span>{/if}
                  {#if c.matchedBy}<span class="pr-muted">Encontrada por {c.matchedBy}</span>{/if}
                </span>
              </span>
            </button>
            <div class="pr-action-chips">
              <a class="pr-chip-btn" href={`/obra/${c.slug}`} target="_blank" rel="noopener noreferrer">
                <ExternalLink size={14} /><span>Ver obra</span>
              </a>
              <a class="pr-chip-btn" href={adminWorkHref({ id: c.workId, slug: c.slug })}>
                <SlidersHorizontal size={14} /><span>Gerenciar</span>
              </a>
              {#each (c.sourceLinks || []) as sl (sl.id)}
                {#if sl.url}
                  <a class="pr-chip-btn" href={sl.url} target="_blank" rel="noopener noreferrer">
                    <Globe size={14} /><span>{sl.name}</span>
                  </a>
                {:else}
                  <span class="pr-chip-btn static"><Globe size={14} /><span>{sl.name}</span></span>
                {/if}
              {/each}
            </div>
          </li>
        {/each}
      </ul>
    {/if}
  {/if}

  {#if selected}
    <form method="POST" action="?/prioritize&tab=prioridades" class="pr-confirm" use:enhance={submit('prioritize', afterPrioritize)}>
      <h4>Confirmar prioridade</h4>
      <div class="pr-confirm-work">
        {#if selected.coverId}<img src="/media/{selected.coverId}?size=thumb&v=3" alt="Capa de {selected.title}" />{/if}
        <dl>
          <dt>Obra</dt><dd>{selected.title}{#if selected.aliases?.length} <span class="pr-muted">({selected.aliases.slice(0, 2).join(', ')})</span>{/if}</dd>
          <dt>Atalhos</dt>
          <dd class="pr-action-chips flush">
            <a class="pr-chip-btn" href={`/obra/${selected.slug}`} target="_blank" rel="noopener noreferrer">
              <ExternalLink size={14} /><span>Ver obra</span>
            </a>
            <a class="pr-chip-btn" href={adminWorkHref({ id: selected.workId, slug: selected.slug })}>
              <SlidersHorizontal size={14} /><span>Gerenciar</span>
            </a>
          </dd>
          <dt>Fontes ligadas</dt>
          <dd class="pr-action-chips flush">
            {#if (selected.sourceLinks || []).length}
              {#each selected.sourceLinks as sl (sl.id)}
                {#if sl.url}
                  <a class="pr-chip-btn" href={sl.url} target="_blank" rel="noopener noreferrer"><Globe size={14} /><span>{sl.name}</span></a>
                {:else}
                  <span class="pr-chip-btn static"><Globe size={14} /><span>{sl.name}</span></span>
                {/if}
              {/each}
            {:else}
              <span class="pr-muted">{selected.sources.join(', ') || 'nenhuma mapeada'}</span>
            {/if}
          </dd>
          <dt>Prioridade destino</dt><dd>Pedido da Equipe (Staff — acima de P1/P2, abaixo de lançamentos P0)</dd>
        </dl>
      </div>
      <input type="hidden" name="work_id" value={selected.workId} />
      <label>Motivo (opcional)<input name="reason" bind:value={reason} maxlength="300" /></label>
      <div class="pr-actions">
        <button type="submit" class="pr-btn pr-primary" disabled={busy !== ''}>
          <Sparkles size={15} /><span>{busy === 'prioritize' ? 'Registrando…' : 'Confirmar prioridade'}</span>
        </button>
        <button type="button" class="pr-btn" onclick={() => (selected = null)}>Trocar obra</button>
      </div>
    </form>
  {/if}

  {#if conflict}
    <div class="pr-conflict" role="alertdialog" aria-labelledby="pr-conflict-title">
      <h4 id="pr-conflict-title">Substituir a prioridade atual?</h4>
      <p>{conflict.message} A atual ("{conflict.activeWorkTitle}") será substituída e registrada apenas na auditoria interna, sem apagar nenhum capítulo publicado.</p>
      <form method="POST" action="?/prioritize&tab=prioridades" use:enhance={submit('replace', afterPrioritize)}>
        <input type="hidden" name="work_id" value={conflict.workId} />
        <input type="hidden" name="reason" value={reason} />
        <input type="hidden" name="force_replace" value="true" />
        <div class="pr-actions">
          <button type="submit" class="pr-btn pr-primary" disabled={busy !== ''}>{busy === 'replace' ? 'Substituindo…' : 'Substituir'}</button>
          <button type="button" class="pr-btn" onclick={() => (conflict = null)}>Manter a atual</button>
        </div>
      </form>
    </div>
  {/if}

  <details class="pr-sources">
    <summary>Fontes suportadas{sources ? ` (${sources.filter((x) => x.availability !== 'desativada').length} ativas de ${sources.length})` : ''}: links destes sites podem ser colados acima</summary>
    {#if sourcesError}<p class="pr-alert" role="alert">{sourcesError} <button type="button" class="pr-link" onclick={loadSources}>Tentar novamente</button></p>
    {:else if !sources}<p class="pr-muted" role="status">Carregando fontes…</p>
    {:else}
      <label class="pr-search">Filtrar fontes por nome ou domínio
        <input type="search" bind:value={sourceFilter} placeholder="Ex.: manhastro" autocomplete="off" />
      </label>
      <p class="pr-muted">O link deve ser da página da obra (ou de um capítulo dela) e conter o identificador do exemplo.</p>
      {#if shownSources.length === 0}<p class="pr-muted">Nenhuma fonte com "{sourceFilter}". O site não é suportado pelo Importer.</p>{/if}
      <div class="pr-table-wrap">
        <table class="pr-table">
          <thead><tr><th>Fonte</th><th>Domínio</th><th>Situação agora</th><th>Exemplo de link válido</th></tr></thead>
          <tbody>
            {#each shownSources as s (s.id)}
              <tr>
                <td>{s.name}</td><td><code>{s.host}</code></td>
                <td><span class="pr-av pr-av-{s.availability}">{AVAIL[s.availability]}</span></td>
                <td>{#if s.example}<code class="pr-ex">{s.example}</code>{:else}<span class="pr-muted">sem obra mapeada ainda</span>{/if}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  </details>

  <h4 class="pr-sub">Prioridade ativa</h4>
  {#if listError}<p class="pr-alert" role="alert">{listError} <button type="button" class="pr-link" onclick={loadList}>Tentar novamente</button></p>{/if}
  {#if list}
    {#if list.active.length === 0}<p class="pr-muted">Nenhuma obra em prioridade agora.</p>{/if}
    <ul class="pr-list">
      {#each list.active as r (r.id)}
        {@const qinfo = r.queue || {}}
        {@const prog = r.progress || { catalogPublished: r.total_published || 0, publishedSinceRequest: qinfo.published || 0, pending: qinfo.pending || 0, blocked: qinfo.blocked || 0, percent: 0, totalDiscovered: 0, completed: 0 }}
        {@const posInfo = formatDynamicQueuePosition({ ...(qinfo.ready_rank || {}), running: qinfo.running, blocked: qinfo.blocked, pending: qinfo.pending, retryWait: qinfo.retry_wait, nextRunAt: qinfo.next_run_at })}
        {@const waitReason = explainWaiting(qinfo)}
        {@const humanErr = qinfo.last_error ? humanizeImporterError(qinfo.last_error) : null}

        <li class="pr-card rich">
          <div class="pr-card-top">
            {#if r.cover_id}
              <img src="/media/{r.cover_id}?size=thumb&v=3" alt="Capa de {r.title}" class="pr-card-cover" loading="lazy" />
            {:else}
              <div class="pr-nocover large">NOX</div>
            {/if}

            <div class="pr-card-main">
              <div class="pr-card-head-row">
                <strong class="pr-card-title">{r.title || 'Obra removida'}</strong>
                <span class="pr-pos-pill tone-{posInfo.tone}">{posInfo.badge}</span>
              </div>

              {#if r.aliases?.length}
                <span class="pr-muted">Outros títulos: {r.aliases.slice(0, 3).join(' · ')}</span>
              {/if}

              <div class="pr-meta-chips">
                {#if r.kind}<span class="pr-meta-pill">{r.kind}</span>{/if}
                {#if r.work_status}<span class="pr-meta-pill">{WORK_STATUS[r.work_status] || r.work_status}</span>{/if}
                {#if r.year}<span class="pr-meta-pill">{r.year}</span>{/if}
                {#if r.age_rating >= 18}<span class="pr-meta-pill warn">18+</span>{/if}
                {#each (r.genres || []).slice(0, 3) as genre (genre)}
                  <span class="pr-meta-pill">{genre}</span>
                {/each}
                <span class="pr-meta-pill">Solicitada por @{r.requester || 'staff'} em {when(r.created_at)}</span>
                {#if r.reason}<span class="pr-meta-pill reason">Motivo: {r.reason}</span>{/if}
              </div>

              {#if r.synopsis}
                <p class="pr-syn">{r.synopsis}{r.synopsis.length >= 218 ? '…' : ''}</p>
              {/if}
            </div>
          </div>

          <!-- Progress & Coverage Separation -->
          <div class="pr-progress-box">
            <div class="pr-progress-head">
              <span>
                {#if qinfo.pending === 0 && qinfo.blocked === 0}
                  Solicitação concluída · {n(prog.publishedSinceRequest)} novo(s) importado(s)
                {:else}
                  Progresso desta solicitação: <strong>{n(prog.completed)}</strong> de <strong>{n(prog.totalDiscovered)}</strong> ({prog.percent}%)
                {/if}
              </span>
              <span class="pr-muted">Já no catálogo: <strong>{n(prog.catalogPublished)}</strong> publicado(s)</span>
            </div>

            <div class="pr-bar-track" aria-hidden="true">
              <div class="pr-bar-fill" style="width: {Math.max(prog.percent > 0 ? 4 : 0, Math.min(100, prog.percent))}%"></div>
            </div>

            <div class="pr-kpi-strip">
              <span><strong>{n(prog.publishedSinceRequest)}</strong> publicados desde o pedido</span>
              <span><strong>{n(qinfo.pending)}</strong> na fila ({n(qinfo.running)} em execução · {n(qinfo.catalog_pending)} catálogo · {n(qinfo.chapter_pending)} capítulos)</span>
              {#if (qinfo.blocked ?? 0) > 0}
                <span class="is-err"><strong>{n(qinfo.blocked)}</strong> com falha</span>
              {/if}
            </div>

            <p class="pr-eta-line">
              <Clock size={14} />
              <span>{posInfo.detail} {formatEta(r.eta_minutes, qinfo)}.</span>
            </p>
            {#if waitReason && posInfo.tone !== 'waiting'}
              <p class="pr-muted" style="margin:0;">{waitReason}</p>
            {/if}
          </div>

          <!-- Chapter Queue Sequence -->
          {#if qinfo.next_chapters?.length}
            <div class="pr-seq-box">
              <span class="pr-seq-title">Próximos capítulos na ordem de processamento:</span>
              <div class="pr-seq-chips">
                {#each qinfo.next_chapters as nc (`${nc.task_type}:${nc.num}:${nc.state}`)}
                  <span class="pr-seq-chip st-{String(nc.state || '').toLowerCase()}">
                    {nc.task_type === 'CATALOG' ? 'Catálogo' : `Cap. ${nc.num}`}
                    <small>
                      {nc.state === 'RUNNING' ? '· importando' : nc.state === 'READY' ? '· na fila' : nc.state === 'RETRY_WAIT' ? '· aguardando' : '· bloqueado'}
                    </small>
                  </span>
                {/each}
              </div>
            </div>
          {/if}

          <!-- Humanized Error Notice + Collapsible Raw Details -->
          {#if humanErr && (qinfo.blocked > 0 || qinfo.retry_wait > 0)}
            <div class="pr-err-card">
              <div class="pr-err-title">
                <AlertTriangle size={15} />
                <strong>{humanErr.title}</strong>
              </div>
              <p>{humanErr.summary} {humanErr.suggestion}</p>
              {#if humanErr.technicalCode}
                <details class="pr-err-details">
                  <summary>Detalhes técnicos</summary>
                  <code>{humanErr.technicalCode}</code>
                </details>
              {/if}
            </div>
          {/if}

          {#if qinfo.pending === 0 && qinfo.blocked === 0}
            <p class="pr-info">
              Sem tarefas pendentes: todos os capítulos conhecidos já avançaram.
              {#if (qinfo.metadata_paused ?? 0) > 0}
                ({n(qinfo.metadata_paused)} tarefa(s) interna(s) de metadados em pausa não impedem encerrar.)
              {/if}
              Encerre para voltar ao monitoramento normal.
            </p>
          {/if}

          <!-- Styled Action Bar with Icons -->
          <div class="pr-action-chips">
            {#if r.slug}
              <a class="pr-chip-btn" href={`/obra/${r.slug}`} target="_blank" rel="noopener noreferrer">
                <ExternalLink size={14} /><span>Ver obra</span>
              </a>
            {/if}
            {#if r.work_id}
              <a class="pr-chip-btn" href={adminWorkHref({ id: r.work_id, slug: r.slug }, '#capitulos')}>
                <BookOpen size={14} /><span>Capítulos</span>
              </a>
              <a class="pr-chip-btn" href={adminWorkHref({ id: r.work_id, slug: r.slug })}>
                <SlidersHorizontal size={14} /><span>Gerenciar</span>
              </a>
              <a class="pr-chip-btn" href={`/admin/importer?tab=proximos-capitulos&prioridade=STAFF&obra=${r.work_id}`}>
                <ListOrdered size={14} /><span>Fila detalhada</span>
              </a>
            {/if}
            {#each (r.source_links || []) as sl (sl.id)}
              {#if sl.home}
                <a class="pr-chip-btn" href={sl.home} target="_blank" rel="noopener noreferrer">
                  <Globe size={14} /><span>{sl.name}</span>
                </a>
              {:else}
                <span class="pr-chip-btn static"><Globe size={14} /><span>{sl.name}</span></span>
              {/if}
            {/each}
          </div>

          <div class="pr-actions">
            {#if (qinfo.blocked ?? 0) > 0}
              <form method="POST" action="?/retryBlocked&tab=prioridades" use:enhance={submit('retry-' + r.id)}>
                <input type="hidden" name="request_id" value={r.id} />
                <input type="hidden" name="work_id" value={r.work_id} />
                <button type="submit" class="pr-btn" disabled={busy !== ''}>
                  <RotateCw size={15} /><span>{busy === 'retry-' + r.id ? 'Reativando…' : 'Tentar bloqueadas'}</span>
                </button>
              </form>
            {/if}
            {#if qinfo.pending === 0 && qinfo.blocked === 0}
              <form method="POST" action="?/cancel&tab=prioridades" use:enhance={submit('done-' + r.id)}>
                <input type="hidden" name="request_id" value={r.id} />
                <input type="hidden" name="mode" value="completed" />
                <button type="submit" class="pr-btn pr-primary" disabled={busy !== ''}>
                  <CheckCircle2 size={15} /><span>Encerrar prioridade (concluída)</span>
                </button>
              </form>
            {/if}
            <form
              method="POST"
              action="?/cancel&tab=prioridades"
              use:enhance={({ cancel }) => {
                if (!confirm(`Cancelar a prioridade de "${r.title}"? As tarefas voltam à prioridade normal e nenhum capítulo publicado é apagado.`)) {
                  return cancel();
                }
                return submit('cancel-' + r.id)();
              }}
            >
              <input type="hidden" name="request_id" value={r.id} />
              <button type="submit" class="pr-btn pr-danger" disabled={busy !== ''}>
                <XCircle size={15} /><span>{busy === 'cancel-' + r.id ? 'Cancelando…' : 'Cancelar prioridade'}</span>
              </button>
            </form>
          </div>
        </li>
      {/each}
    </ul>

    {@const visibleHistory = (list.history || []).filter((r: any) => r.status !== 'CANCELLED')}
    <h4 class="pr-sub">Histórico de prioridades</h4>
    {#if visibleHistory.length === 0}<p class="pr-muted">Nenhuma prioridade concluída recentemente.</p>{/if}
    <ul class="pr-list">
      {#each visibleHistory as r (r.id)}
        <li class="pr-hist">
          <div class="pr-hist-top">
            <strong>{r.title || 'Obra removida'}</strong>
            <span class="pr-hist-status st-{String(r.status || '').toLowerCase()}">{STATUS[r.status] || r.status}</span>
          </div>
          <span class="pr-muted">
            Pedida em {when(r.created_at)} por @{r.requester || 'staff'} · concluída em {when(r.cancelled_at || r.updated_at)}{r.closer ? ` por @${r.closer}` : ''}{r.cancel_reason ? ` · ${r.cancel_reason}` : ''}
          </span>
        </li>
      {/each}
    </ul>
  {:else if !listError}
    <p class="pr-muted">Carregando prioridades…</p>
  {/if}
</section>

<style>
  .pr { min-width: 0; display: grid; gap: 0.7rem; }
  .pr h3 { margin: 0; font-size: 1.05rem; }
  .pr-sub { margin: 0.9rem 0 0.2rem; font-size: 0.92rem; }
  .pr-muted { color: #a1a1aa; font-size: 0.84rem; overflow-wrap: anywhere; }
  .pr-alert { color: #fca5a5; background: rgba(239,68,68,0.08); border: 1px solid rgba(239,68,68,0.3); border-radius: 8px; padding: 0.55rem 0.75rem; overflow-wrap: anywhere; }
  .pr-ok { color: #86efac; background: rgba(34,197,94,0.08); border: 1px solid rgba(34,197,94,0.3); border-radius: 8px; padding: 0.55rem 0.75rem; }
  .pr-info { color: #bae6fd; background: rgba(56,189,248,0.08); border: 1px solid rgba(56,189,248,0.25); border-radius: 8px; padding: 0.55rem 0.75rem; margin: 0; }
  .pr-search { display: flex; flex-direction: column; gap: 0.3rem; font-size: 0.85rem; color: #a1a1aa; }
  .pr-search input, .pr-confirm input { min-height: 44px; padding: 0 0.75rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.18); background: #111; color: #f4f4f5; font-size: 1rem; width: 100%; box-sizing: border-box; }
  .pr-results, .pr-list { list-style: none; margin: 0.25rem 0; padding: 0; display: flex; flex-direction: column; gap: 0.65rem; }
  .pr-cand-wrap { border-radius: 10px; border: 1px solid rgba(255,255,255,0.08); overflow: hidden; padding-bottom: 0.5rem; }
  .pr-cand-wrap.sel { border-color: #d4af37; background: rgba(212,175,55,0.08); }
  .pr-cand { width: 100%; display: flex; gap: 0.7rem; align-items: flex-start; text-align: left; padding: 0.6rem; border: 0; background: none; color: inherit; cursor: pointer; min-height: 44px; }
  .pr-cand img, .pr-nocover { width: 46px; height: 66px; object-fit: cover; border-radius: 6px; flex: none; display: grid; place-items: center; background: #222; font-size: 0.7rem; font-weight: 700; color: #a1a1aa; }
  .pr-nocover.large, .pr-card-cover { width: 64px; height: 92px; object-fit: cover; border-radius: 8px; flex: none; }
  .pr-cand-body { display: flex; flex-direction: column; gap: 0.2rem; min-width: 0; }
  .pr-syn { font-size: 0.81rem; color: #d4d4d8; line-height: 1.4; margin: 0.15rem 0 0; }
  .pr-tags-row { display: flex; flex-wrap: wrap; gap: 0.35rem; align-items: center; }
  .pr-tag { align-self: flex-start; font-size: 0.72rem; padding: 0.12rem 0.55rem; border-radius: 999px; background: rgba(212,175,55,0.15); color: #fcd34d; }
  .pr-tag.ok { background: rgba(34,197,94,0.15); color: #86efac; }
  .pr-tag.warn { background: rgba(239,68,68,0.15); color: #fca5a5; }

  .pr-action-chips { display: flex; flex-wrap: wrap; gap: 0.45rem; padding: 0 0.6rem; }
  .pr-action-chips.flush { padding: 0; }
  .pr-chip-btn {
    display: inline-flex; align-items: center; gap: 0.35rem; min-height: 36px; padding: 0.35rem 0.7rem;
    border-radius: 8px; border: 1px solid rgba(148,163,184,0.24); background: rgba(255,255,255,0.05);
    color: #e2e8f0; font-size: 0.8rem; font-weight: 600; text-decoration: none;
    transition: background 0.15s ease, border-color 0.15s ease;
  }
  .pr-chip-btn:hover { background: rgba(139,92,246,0.18); border-color: rgba(167,139,250,0.45); color: #fff; }
  .pr-chip-btn.static { opacity: 0.8; cursor: default; }

  .pr-card.rich {
    border: 1px solid rgba(255,255,255,0.12); background: rgba(255,255,255,0.02);
    border-radius: 14px; padding: 0.9rem; display: flex; flex-direction: column; gap: 0.75rem;
  }
  .pr-card.rich .pr-action-chips { padding: 0; }
  .pr-card-top { display: flex; gap: 0.85rem; align-items: flex-start; }
  .pr-card-main { display: flex; flex-direction: column; gap: 0.3rem; min-width: 0; flex: 1; }
  .pr-card-head-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.45rem; }
  .pr-card-title { font-size: 1.02rem; color: #ffffff; }

  .pr-pos-pill { font-size: 0.74rem; font-weight: 700; padding: 0.2rem 0.6rem; border-radius: 999px; border: 1px solid transparent; }
  .pr-pos-pill.tone-active { background: rgba(34,197,94,0.16); border-color: rgba(34,197,94,0.35); color: #86efac; }
  .pr-pos-pill.tone-queued { background: rgba(139,92,246,0.18); border-color: rgba(167,139,250,0.4); color: #ddd6fe; }
  .pr-pos-pill.tone-waiting { background: rgba(245,158,11,0.16); border-color: rgba(245,158,11,0.35); color: #fde68a; }
  .pr-pos-pill.tone-blocked { background: rgba(239,68,68,0.16); border-color: rgba(239,68,68,0.4); color: #fca5a5; }
  .pr-pos-pill.tone-done { background: rgba(56,189,248,0.16); border-color: rgba(56,189,248,0.35); color: #bae6fd; }

  .pr-meta-chips { display: flex; flex-wrap: wrap; gap: 0.35rem; }
  .pr-meta-pill { font-size: 0.75rem; color: #cbd5e1; background: rgba(255,255,255,0.06); padding: 0.15rem 0.5rem; border-radius: 6px; }
  .pr-meta-pill.warn { background: rgba(239,68,68,0.18); color: #fca5a5; }
  .pr-meta-pill.reason { background: rgba(212,175,55,0.14); color: #fde68a; }

  .pr-progress-box {
    display: grid; gap: 0.45rem; padding: 0.7rem 0.8rem; border-radius: 10px;
    background: rgba(15, 18, 30, 0.7); border: 1px solid rgba(255,255,255,0.07);
  }
  .pr-progress-head { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 0.4rem; font-size: 0.85rem; }
  .pr-bar-track { height: 7px; border-radius: 999px; background: rgba(255,255,255,0.08); overflow: hidden; }
  .pr-bar-fill { height: 100%; border-radius: 999px; background: linear-gradient(90deg, #8b5cf6, #38bdf8); transition: width 0.25s ease; }
  .pr-kpi-strip { display: flex; flex-wrap: wrap; gap: 0.35rem 1rem; font-size: 0.8rem; color: #cbd5e1; }
  .pr-kpi-strip .is-err { color: #fca5a5; }
  .pr-eta-line { display: flex; align-items: flex-start; gap: 0.4rem; margin: 0; font-size: 0.82rem; color: #94a3b8; }

  .pr-seq-box { display: grid; gap: 0.35rem; }
  .pr-seq-title { font-size: 0.79rem; color: #94a3b8; font-weight: 600; }
  .pr-seq-chips { display: flex; flex-wrap: wrap; gap: 0.35rem; }
  .pr-seq-chip { font-size: 0.77rem; padding: 0.2rem 0.55rem; border-radius: 6px; background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.08); }
  .pr-seq-chip.st-running { background: rgba(34,197,94,0.15); border-color: rgba(34,197,94,0.35); color: #86efac; }
  .pr-seq-chip.st-blocked { background: rgba(239,68,68,0.14); border-color: rgba(239,68,68,0.35); color: #fca5a5; }
  .pr-seq-chip.st-retry_wait { background: rgba(245,158,11,0.14); border-color: rgba(245,158,11,0.3); color: #fde68a; }
  .pr-seq-chip small { opacity: 0.8; }

  .pr-err-card {
    display: grid; gap: 0.3rem; padding: 0.65rem 0.75rem; border-radius: 10px;
    background: rgba(239,68,68,0.09); border: 1px solid rgba(239,68,68,0.28); font-size: 0.83rem;
  }
  .pr-err-title { display: flex; align-items: center; gap: 0.4rem; color: #fca5a5; }
  .pr-err-card p { margin: 0; color: #fecaca; line-height: 1.45; }
  .pr-err-details { font-size: 0.77rem; color: #cbd5e1; }
  .pr-err-details summary { cursor: pointer; }
  .pr-err-details code { display: block; margin-top: 0.25rem; word-break: break-word; }

  .pr-confirm, .pr-conflict { border: 1px solid rgba(212,175,55,0.4); border-radius: 12px; padding: 0.85rem; margin: 0.5rem 0; display: flex; flex-direction: column; gap: 0.65rem; }
  .pr-confirm h4, .pr-conflict h4 { margin: 0; }
  .pr-confirm label { display: flex; flex-direction: column; gap: 0.25rem; font-size: 0.85rem; color: #a1a1aa; }
  .pr-confirm-work { display: flex; gap: 0.8rem; align-items: flex-start; flex-wrap: wrap; }
  .pr-confirm-work img { width: 72px; height: 104px; object-fit: cover; border-radius: 8px; }
  .pr-confirm-work dl { display: grid; grid-template-columns: max-content 1fr; gap: 0.35rem 0.7rem; margin: 0; min-width: 0; flex: 1 1 14rem; font-size: 0.88rem; }
  .pr-confirm-work dt { color: #a1a1aa; }
  .pr-confirm-work dd { margin: 0; overflow-wrap: anywhere; }

  .pr-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
  .pr-btn {
    display: inline-flex; align-items: center; justify-content: center; gap: 0.4rem;
    min-height: 42px; padding: 0.45rem 0.9rem; border-radius: 9px;
    border: 1px solid rgba(255,255,255,0.2); background: rgba(255,255,255,0.06);
    color: inherit; font-weight: 600; font-size: 0.84rem; cursor: pointer;
  }
  .pr-primary { background: #d4af37; color: #111; border-color: #d4af37; font-weight: 700; }
  .pr-btn.pr-danger { border-color: rgba(239,68,68,0.4); color: #fca5a5; background: rgba(239,68,68,0.1); }
  .pr-btn.pr-danger:hover:not(:disabled) { background: rgba(239,68,68,0.2); }
  .pr-btn:disabled { opacity: 0.6; cursor: progress; }
  .pr-link { background: none; border: 0; color: #93c5fd; text-decoration: underline; cursor: pointer; min-height: 44px; }

  .pr-hist { display: grid; gap: 0.2rem; padding: 0.55rem 0.65rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.07); background: rgba(255,255,255,0.02); }
  .pr-hist-top { display: flex; justify-content: space-between; align-items: center; gap: 0.5rem; flex-wrap: wrap; }
  .pr-hist-status { font-size: 0.74rem; padding: 0.12rem 0.5rem; border-radius: 999px; background: rgba(255,255,255,0.08); }
  .pr-hist-status.st-completed { background: rgba(34,197,94,0.16); color: #86efac; }
  .pr-hist-status.st-cancelled { background: rgba(148,163,184,0.16); color: #cbd5e1; }

  .pr-table-wrap { overflow-x: auto; max-width: 100%; }
  .pr-sources { margin: 0.4rem 0; }
  .pr-sources summary { cursor: pointer; font-weight: 600; }
  .pr-table { width: 100%; border-collapse: collapse; font-size: 0.85rem; margin-top: 0.5rem; }
  .pr-table th, .pr-table td { text-align: left; padding: 0.35rem 0.5rem; border-bottom: 1px solid rgba(255, 255, 255, 0.08); vertical-align: top; }
  .pr-ex { word-break: break-all; }
  .pr-av { white-space: nowrap; }
  .pr-av-disponivel { color: #4ade80; }
  .pr-av-instavel, .pr-av-em-pausa { color: #fbbf24; }
  .pr-av-desativada { color: #f87171; }
  @media (max-width: 520px) {
    .pr-confirm-work dl { grid-template-columns: 1fr; }
    .pr-card-top { flex-direction: column; }
  }
</style>
