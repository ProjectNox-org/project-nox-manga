<script lang="ts">
  import { enhance } from '$app/forms';
  import { onMount } from 'svelte';

  let { onChanged }: { onChanged?: () => void } = $props();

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
      // a slower earlier answer must not overwrite the latest one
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
      list = body;
      listError = '';
    } catch {
      listError = 'Sem conexão com o servidor. A lista pode estar desatualizada.';
    }
  }

  let sources = $state<any[] | null>(null);
  let sourcesError = $state('');
  let sourceFilter = $state('');
  const AVAIL: Record<string, string> = { disponivel: 'Disponível', instavel: 'Instável (falhas recentes)', 'em-pausa': 'Em pausa temporária', desativada: 'Desativada' };
  const shownSources = $derived(
    (sources || []).filter((s) => {
      const f = sourceFilter.trim().toLowerCase();
      return !f || s.name.toLowerCase().includes(f) || s.host.includes(f);
    })
  );
  // instant answer for a pasted link from a domain the Importer does not read (the server checks again)
  const linkHint = $derived.by(() => {
    const t = q.trim();
    if (!sources || !/^(https?:\/\/)?(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(\/|$)/i.test(t)) return '';
    let host = '';
    try { host = new URL(/^https?:/i.test(t) ? t : `https://${t}`).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
    if (host === location.hostname.replace(/^www\./, '')) return '';
    const src = sources.find((s) => s.host === host);
    if (!src) return `${host} não é uma fonte suportada pelo Importer: links dele não podem ser priorizados. Confira a lista de fontes suportadas abaixo ou busque a obra pelo título.`;
    return src.availability === 'desativada' ? `${src.name} está desativada no Importer: links dela não podem ser priorizados.` : '';
  });

  async function loadSources() {
    try {
      const res = await fetch('/api/admin/importer/fontes-suportadas');
      const body = await res.json().catch(() => ({}));
      if (!res.ok) sourcesError = body.error || `Falha ao carregar as fontes (HTTP ${res.status}).`;
      else { sources = body.sources; sourcesError = ''; }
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
    QUEUED: 'Ativa', IMPORTING: 'Ativa', RETRYING: 'Ativa', COMPLETED: 'Encerrada', CANCELLED: 'Cancelada'
  };
  const WORK_STATUS: Record<string, string> = {
    ONGOING: 'Em andamento', COMPLETED: 'Concluída', HIATUS: 'Em hiato', CANCELLED: 'Cancelada'
  };

  function explainWaiting(qinfo: any) {
    if (!qinfo || qinfo.pending === 0 || qinfo.running > 0) return '';
    if ((qinfo.catalog_pending ?? 0) > 0 && (qinfo.chapter_pending ?? 0) === 0) {
      return 'Aguardando o próximo turno de coleta de catálogo nas fontes para listar capítulos.';
    }
    if ((qinfo.retry_wait ?? 0) > 0 && qinfo.next_run_at) {
      return `Em pausa para nova tentativa automática (próxima prevista para ${when(qinfo.next_run_at)}).`;
    }
    if (qinfo.next_run_at && Date.parse(qinfo.next_run_at) > Date.now()) {
      return `Próxima verificação agendada para ${when(qinfo.next_run_at)}.`;
    }
    return 'Na fila prioritária — assume a próxima vaga livre do Importer (atrás apenas de lançamentos novos P0).';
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
        onChanged?.();
      } else if (result.type === 'failure') {
        notice = { ok: false, text: result.data?.error || 'Não foi possível concluir.' };
      } else {
        notice = { ok: false, text: 'Sem conexão com o servidor. Nada foi alterado; tente novamente.' };
      }
      await loadList();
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
    A obra escolhida passa à frente das tarefas P1 e P2 do Importer (prioridade Staff). Não é exclusiva: tarefas P0
    (lançamentos acompanhados) continuam acima e as outras obras seguem sendo processadas. Uma obra por vez.
  </p>

  {#if notice}<p class={notice.ok ? 'pr-ok' : 'pr-alert'} role="status">{notice.text}</p>{/if}

  <label class="pr-search">Buscar obra pelo título ou colar o link da obra numa fonte
    <input type="search" bind:value={q} oninput={onInput} placeholder="Ex.: Solo Leveling ou o link da obra numa fonte suportada" autocomplete="off" maxlength="300" />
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
            <button type="button" class="pr-cand" class:sel={selected?.workId === c.workId} aria-pressed={selected?.workId === c.workId} onclick={() => (selected = c)}>
              {#if c.coverId}<img src="/media/{c.coverId}?size=thumb&v=3" alt="" loading="lazy" />{:else}<span class="pr-nocover">NOX</span>{/if}
              <span class="pr-cand-body">
                <strong>{c.title}</strong>
                {#if c.aliases?.length}<span class="pr-muted">Apelidos: {c.aliases.join(' · ')}</span>{/if}
                <span class="pr-muted">
                  {[c.kind, c.status ? (WORK_STATUS[c.status] || c.status) : null, c.ageRating >= 18 ? '18+' : null, c.releaseYear].filter(Boolean).join(' · ')}
                  {#if [c.kind, c.status, c.releaseYear].some(Boolean)} · {/if}
                  {n(c.chapters)} capítulos no site
                  {#if c.pendingTasks > 0} · {n(c.pendingTasks)} tarefa(s) na fila{/if}
                </span>
                {#if c.synopsis}<span class="pr-syn">{c.synopsis}{c.synopsis.length >= 218 ? '…' : ''}</span>{/if}
                <span class="pr-tags-row">
                  {#if c.tracked}<span class="pr-tag ok">Acompanhada pelo Importer</span>{:else}<span class="pr-tag warn">Sem vínculo no Importer</span>{/if}
                  {#if c.prioritized}<span class="pr-tag">já em prioridade</span>{/if}
                  {#if c.matchedBy}<span class="pr-muted">Encontrada por {c.matchedBy}</span>{/if}
                </span>
              </span>
            </button>
            <div class="pr-cand-links">
              <a href={`/obra/${c.slug}`} target="_blank" rel="noopener noreferrer">Ver no Nox</a>
              <a href={`/admin/obras/${c.workId}`}>Abrir no Admin</a>
              {#each (c.sourceLinks || []) as sl (sl.id)}
                {#if sl.url}
                  <a href={sl.url} target="_blank" rel="noopener noreferrer">{sl.name}</a>
                {:else}
                  <span class="pr-muted">{sl.name}</span>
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
          <dt>Links da obra</dt>
          <dd class="pr-inline-links">
            <a href={`/obra/${selected.slug}`} target="_blank" rel="noopener noreferrer">Ver no Nox</a>
            <a href={`/admin/obras/${selected.workId}`}>Abrir no Admin</a>
            <code>{selected.workId}</code>
          </dd>
          <dt>Fontes ligadas</dt>
          <dd class="pr-inline-links">
            {#if (selected.sourceLinks || []).length}
              {#each selected.sourceLinks as sl (sl.id)}
                {#if sl.url}<a href={sl.url} target="_blank" rel="noopener noreferrer">{sl.name}</a>{:else}{sl.name}{/if}
              {/each}
            {:else}
              {selected.sources.join(', ') || 'nenhuma mapeada'}
            {/if}
          </dd>
          <dt>Prioridade destino</dt><dd>Pedido da Equipe (Staff — acima de P1/P2, abaixo de lançamentos P0)</dd>
        </dl>
      </div>
      <input type="hidden" name="work_id" value={selected.workId} />
      <label>Motivo (opcional)<input name="reason" bind:value={reason} maxlength="300" /></label>
      <div class="pr-actions">
        <button type="submit" class="pr-btn pr-primary" disabled={busy !== ''}>{busy === 'prioritize' ? 'Registrando…' : 'Confirmar prioridade'}</button>
        <button type="button" class="pr-btn" onclick={() => (selected = null)}>Trocar obra</button>
      </div>
    </form>
  {/if}

  {#if conflict}
    <div class="pr-conflict" role="alertdialog" aria-labelledby="pr-conflict-title">
      <h4 id="pr-conflict-title">Substituir a prioridade atual?</h4>
      <p>{conflict.message} A atual ("{conflict.activeWorkTitle}") será cancelada e registrada no histórico.</p>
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
      <p class="pr-muted">O link deve ser da página da obra (ou de um capítulo dela) e conter o identificador que aparece no exemplo. Sites fora desta lista não são lidos pelo Importer.</p>
      {#if shownSources.length === 0}<p class="pr-muted">Nenhuma fonte com "{sourceFilter}". O site não é suportado pelo Importer.</p>{/if}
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
    {/if}
  </details>

  <h4 class="pr-sub">Prioridade ativa</h4>
  {#if listError}<p class="pr-alert" role="alert">{listError} <button type="button" class="pr-link" onclick={loadList}>Tentar novamente</button></p>{/if}
  {#if list}
    {#if list.active.length === 0}<p class="pr-muted">Nenhuma obra em prioridade agora.</p>{/if}
    <ul class="pr-list">
      {#each list.active as r (r.id)}
        {@const waitReason = explainWaiting(r.queue)}
        <li class="pr-card">
          <div class="pr-card-top">
            {#if r.cover_id}<img src="/media/{r.cover_id}?size=thumb&v=3" alt="" class="pr-card-cover" loading="lazy" />{/if}
            <div class="pr-card-main">
              <strong>{r.title || 'Obra removida'}</strong>
              {#if r.aliases?.length}<span class="pr-muted">Apelidos: {r.aliases.slice(0, 3).join(' · ')}</span>{/if}
              <span class="pr-muted">desde {when(r.created_at)} por @{r.requester || 'staff'}{r.reason ? ` · motivo: ${r.reason}` : ''}</span>
              <div class="pr-cand-links">
                {#if r.slug}<a href={`/obra/${r.slug}`} target="_blank" rel="noopener noreferrer">Ver no Nox</a>{/if}
                {#if r.work_id}<a href={`/admin/obras/${r.work_id}`}>Abrir no Admin</a>{/if}
                {#if r.work_id}<a href={`/admin/importer?tab=proximos-capitulos&prioridade=STAFF&obra=${r.work_id}`}>Ver na fila</a>{/if}
                {#each (r.source_links || []) as sl (sl.id)}
                  {#if sl.home}<a href={sl.home} target="_blank" rel="noopener noreferrer">{sl.name}</a>{:else}<span class="pr-muted">{sl.name}</span>{/if}
                {/each}
              </div>
            </div>
          </div>
          <span>
            Na fila do Importer: <strong>{n(r.queue.pending)}</strong> tarefa(s) pendente(s)
            ({n(r.queue.running)} em execução, {n(r.queue.catalog_pending)} de catálogo, {n(r.queue.chapter_pending)} de capítulos)
            · {n(r.queue.blocked)} bloqueadas · {n(r.queue.published)} capítulo(s) publicado(s) desde o pedido ({n(r.total_published)} no total)
          </span>
          {#if waitReason}
            <p class="pr-muted" style="margin:0;">{waitReason}{#if r.queue.last_error} · Último aviso: <code>{r.queue.last_error}</code>{/if}</p>
          {/if}
          {#if r.queue.pending === 0}
            <p class="pr-info">Sem tarefas pendentes: todos os capítulos conhecidos já avançaram.{#if (r.queue.metadata_paused ?? 0) > 0} ({n(r.queue.metadata_paused)} tarefa(s) interna(s) de metadados em pausa não impedem encerrar.){/if} Encerre para voltar ao monitoramento normal.</p>
          {/if}
          <div class="pr-actions">
            {#if r.queue.pending === 0}
              <form method="POST" action="?/cancel&tab=prioridades" use:enhance={submit('done-' + r.id)}>
                <input type="hidden" name="request_id" value={r.id} /><input type="hidden" name="mode" value="completed" />
                <button type="submit" class="pr-btn pr-primary" disabled={busy !== ''}>Encerrar prioridade (concluída)</button>
              </form>
            {/if}
            <form method="POST" action="?/cancel&tab=prioridades" use:enhance={({ cancel }) => {
              if (!confirm(`Cancelar a prioridade de "${r.title}"? As tarefas voltam à prioridade normal.`)) return cancel();
              return submit('cancel-' + r.id)();
            }}>
              <input type="hidden" name="request_id" value={r.id} />
              <button type="submit" class="pr-btn" disabled={busy !== ''}>{busy === 'cancel-' + r.id ? 'Cancelando…' : 'Cancelar prioridade'}</button>
            </form>
          </div>
        </li>
      {/each}
    </ul>

    <h4 class="pr-sub">Histórico</h4>
    {#if list.history.length === 0}<p class="pr-muted">Nenhum pedido anterior.</p>{/if}
    <ul class="pr-list">
      {#each list.history as r (r.id)}
        <li class="pr-hist">
          <span><strong>{r.title || 'Obra removida'}</strong> · {STATUS[r.status] || r.status}</span>
          <span class="pr-muted">pedida {when(r.created_at)} por @{r.requester || 'staff'} · {r.status === 'COMPLETED' ? 'encerrada' : 'cancelada'} {when(r.cancelled_at)}{r.closer ? ` por @${r.closer}` : ''}{r.cancel_reason ? ` · ${r.cancel_reason}` : ''}</span>
        </li>
      {/each}
    </ul>
  {:else if !listError}
    <p class="pr-muted">Carregando prioridades…</p>
  {/if}
</section>

<style>
  .pr { min-width: 0; }
  .pr h3 { margin: 0 0 0.3rem; font-size: 1rem; }
  .pr-sub { margin: 1.2rem 0 0.4rem; font-size: 0.9rem; }
  .pr-muted { color: #a1a1aa; font-size: 0.85rem; overflow-wrap: anywhere; }
  .pr-alert { color: #fca5a5; background: rgba(239,68,68,0.08); border: 1px solid rgba(239,68,68,0.3); border-radius: 8px; padding: 0.5rem 0.75rem; overflow-wrap: anywhere; }
  .pr-ok { color: #86efac; background: rgba(34,197,94,0.08); border: 1px solid rgba(34,197,94,0.3); border-radius: 8px; padding: 0.5rem 0.75rem; }
  .pr-info { color: #bae6fd; background: rgba(56,189,248,0.08); border: 1px solid rgba(56,189,248,0.25); border-radius: 8px; padding: 0.5rem 0.75rem; }
  .pr-search { display: flex; flex-direction: column; gap: 0.3rem; font-size: 0.85rem; color: #a1a1aa; margin-top: 0.6rem; }
  .pr-search input, .pr-confirm input { min-height: 44px; padding: 0 0.7rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.18); background: #111; color: #f4f4f5; font-size: 1rem; width: 100%; box-sizing: border-box; }
  .pr-results, .pr-list { list-style: none; margin: 0.5rem 0; padding: 0; display: flex; flex-direction: column; gap: 0.5rem; }
  .pr-cand-wrap { border-radius: 10px; border: 1px solid rgba(255,255,255,0.08); overflow: hidden; }
  .pr-cand-wrap.sel { border-color: #d4af37; background: rgba(212,175,55,0.08); }
  .pr-cand { width: 100%; display: flex; gap: 0.7rem; align-items: flex-start; text-align: left; padding: 0.55rem; border: 0; background: none; color: inherit; cursor: pointer; min-height: 44px; }
  .pr-cand-links, .pr-inline-links { display: flex; flex-wrap: wrap; gap: 0.3rem 0.75rem; font-size: 0.82rem; align-items: center; }
  .pr-cand-links { padding: 0 0.55rem 0.5rem; }
  .pr-cand-links a, .pr-inline-links a { color: #93c5fd; text-decoration: underline; }
  .pr-cand img, .pr-nocover { width: 44px; height: 64px; object-fit: cover; border-radius: 6px; flex: none; display: grid; place-items: center; background: #222; font-size: 0.7rem; }
  .pr-cand-body { display: flex; flex-direction: column; gap: 0.15rem; min-width: 0; }
  .pr-syn { font-size: 0.8rem; color: #d4d4d8; line-height: 1.35; }
  .pr-tags-row { display: flex; flex-wrap: wrap; gap: 0.35rem; align-items: center; }
  .pr-tag { align-self: flex-start; font-size: 0.72rem; padding: 0.1rem 0.5rem; border-radius: 999px; background: rgba(212,175,55,0.15); color: #fcd34d; }
  .pr-tag.ok { background: rgba(34,197,94,0.15); color: #86efac; }
  .pr-tag.warn { background: rgba(239,68,68,0.15); color: #fca5a5; }
  .pr-card-top { display: flex; gap: 0.7rem; align-items: flex-start; }
  .pr-card-cover { width: 48px; height: 70px; object-fit: cover; border-radius: 6px; flex: none; }
  .pr-card-main { display: flex; flex-direction: column; gap: 0.2rem; min-width: 0; }
  .pr-confirm, .pr-conflict { border: 1px solid rgba(212,175,55,0.4); border-radius: 12px; padding: 0.8rem; margin: 0.8rem 0; display: flex; flex-direction: column; gap: 0.6rem; }
  .pr-confirm h4, .pr-conflict h4 { margin: 0; }
  .pr-confirm label { display: flex; flex-direction: column; gap: 0.25rem; font-size: 0.85rem; color: #a1a1aa; }
  .pr-confirm-work { display: flex; gap: 0.8rem; align-items: flex-start; flex-wrap: wrap; }
  .pr-confirm-work img { width: 72px; height: 104px; object-fit: cover; border-radius: 8px; }
  .pr-confirm-work dl { display: grid; grid-template-columns: max-content 1fr; gap: 0.25rem 0.7rem; margin: 0; min-width: 0; flex: 1 1 14rem; font-size: 0.88rem; }
  .pr-confirm-work dt { color: #a1a1aa; }
  .pr-confirm-work dd { margin: 0; overflow-wrap: anywhere; }
  .pr-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
  .pr-btn { min-height: 44px; padding: 0.5rem 0.9rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.2); background: rgba(255,255,255,0.06); color: inherit; cursor: pointer; }
  .pr-primary { background: #d4af37; color: #111; border-color: #d4af37; font-weight: 600; }
  .pr-btn:disabled { opacity: 0.6; cursor: progress; }
  .pr-link { background: none; border: 0; color: #93c5fd; text-decoration: underline; cursor: pointer; min-height: 44px; }
  .pr-card { border: 1px solid rgba(255,255,255,0.1); border-radius: 10px; padding: 0.7rem; display: flex; flex-direction: column; gap: 0.35rem; }
  .pr-hist { display: flex; flex-direction: column; padding: 0.35rem 0; border-bottom: 1px solid rgba(255,255,255,0.06); }
  @media (max-width: 480px) { .pr-confirm-work dl { grid-template-columns: 1fr; } }
  .pr-sources { margin: 1rem 0; }
  .pr-sources summary { cursor: pointer; font-weight: 600; }
  .pr-table { width: 100%; border-collapse: collapse; font-size: 0.85rem; margin-top: 0.5rem; }
  .pr-table th, .pr-table td { text-align: left; padding: 0.35rem 0.5rem; border-bottom: 1px solid rgba(255, 255, 255, 0.08); vertical-align: top; }
  .pr-ex { word-break: break-all; }
  .pr-av { white-space: nowrap; }
  .pr-av-disponivel { color: #4ade80; }
  .pr-av-instavel, .pr-av-em-pausa { color: #fbbf24; }
  .pr-av-desativada { color: #f87171; }
</style>
