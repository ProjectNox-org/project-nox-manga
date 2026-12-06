<script lang="ts">
  import { onMount } from 'svelte';
  import { enhance } from '$app/forms';
  import { gapState, GAP_FILTERS, type GapFilter } from '$lib/importer-gaps';
  import { adminChapterHref, adminWorkHref } from '$lib/admin-urls';
  import { humanizeImporterError } from '$lib/importer-errors';

  const LABELS: Record<GapFilter, string> = {
    todas: 'Todas as analisadas',
    lacunas: 'Com lacunas',
    saudaveis: 'Saudáveis',
    reconciliando: 'Reconciliando',
    irresolviveis: 'Aguardando recuperação'
  };

  let { onSummaryChange }: { onSummaryChange?: (summary: any) => void } = $props();
  let filtro = $state<GapFilter>('lacunas');
  let q = $state('');
  let busca = $state('');
  let pagina = $state(1);
  let data = $state<any>(null);
  let error = $state('');
  let loading = $state(false);
  let aberta = $state('');
  let detalhe = $state<any>(null);
  let detalheErro = $state('');
  let busy = $state('');
  let notice = $state<{ ok: boolean; text: string; href?: string } | null>(null);
  // B-098: last image check of the open work (cleared when the work is reopened)
  let imgs = $state<{ running: boolean; done: number; total: number; broken: any[]; error: string; finished: boolean } | null>(null);

  const n = (v: unknown) => Number(v || 0).toLocaleString('pt-BR');
  const when = (v: string | null) => (v ? new Date(v).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '—');
  const count = (f: GapFilter) =>
    !data ? 0 : { todas: data.analyzed, lacunas: data.worksWithGaps, saudaveis: data.healthy, reconciliando: data.worksReconciling, irresolviveis: data.worksBlocked }[f];

  let seq = 0;
  async function load(fresh = false) {
    const mine = ++seq;
    loading = true;
    try {
      const qs = `filtro=${filtro}&pagina=${pagina}${q ? `&q=${encodeURIComponent(q)}` : ''}${fresh ? '&fresh=1' : ''}`;
      const res = await fetch(`/api/admin/importer/gaps?${qs}`);
      const body = await res.json().catch(() => ({}));
      if (mine !== seq) return;
      if (!res.ok) {
        error = body.error || `Falha ao calcular lacunas (HTTP ${res.status}).`;
        return;
      }
      error = '';
      data = body;
      onSummaryChange?.(body);
      const u = new URL(window.location.href);
      u.searchParams.set('filtro', filtro);
      if (q) u.searchParams.set('q', q);
      else u.searchParams.delete('q');
      if (pagina > 1) u.searchParams.set('pagina', String(pagina));
      else u.searchParams.delete('pagina');
      window.history.replaceState(window.history.state, '', u);
    } catch {
      if (mine === seq) error = 'Sem conexão com o servidor. Tente novamente.';
    } finally {
      if (mine === seq) loading = false;
    }
  }

  async function abrir(workId: string, force = false) {
    if (aberta === workId && !force) {
      aberta = '';
      return;
    }
    aberta = workId;
    detalhe = null;
    detalheErro = '';
    imgs = null;
    try {
      const res = await fetch(`/api/admin/importer/gaps?work=${workId}`);
      const body = await res.json().catch(() => ({}));
      if (aberta !== workId) return;
      if (!res.ok) detalheErro = body.error || `Falha ao abrir a obra (HTTP ${res.status}).`;
      else detalhe = body;
    } catch {
      if (aberta === workId) detalheErro = 'Sem conexão com o servidor. Tente novamente.';
    }
  }

  async function verificarImagens(workId: string) {
    imgs = { running: true, done: 0, total: 0, broken: [] as any[], error: '', finished: false };
    const st = imgs;
    let desde: number | null = 0;
    try {
      while (desde !== null) {
        const res: Response = await fetch(`/api/admin/importer/gaps?work=${workId}&imagens=1&desde=${desde}`);
        const body: any = await res.json().catch(() => ({}));
        if (imgs !== st || aberta !== workId) return;
        if (!res.ok) {
          st.error = body.error || `Falha ao verificar as imagens (HTTP ${res.status}).`;
          break;
        }
        st.total = body.total;
        st.done = body.desde + body.verificadas;
        st.broken = [...st.broken, ...body.quebradas];
        desde = body.proximo;
      }
      st.finished = !st.error;
    } catch {
      if (imgs === st) st.error = 'Sem conexão com o servidor. Tente novamente.';
    } finally {
      if (imgs === st) st.running = false;
    }
  }

  const escolher = (f: GapFilter) => {
    filtro = f;
    pagina = 1;
    aberta = '';
    load();
  };
  const buscar = (ev: SubmitEvent) => {
    ev.preventDefault();
    q = busca.trim();
    pagina = 1;
    aberta = '';
    load();
  };
  const ir = (p: number) => {
    pagina = p;
    aberta = '';
    load();
  };

  // action result: message, then the gap list and the open work read again (a retry or priority changes their state)
  const after = (key: string, workId: string) => () => {
    busy = key;
    notice = null;
    return async ({ result }: any) => {
      busy = '';
      if (result.type === 'success' && result.data?.conflict)
        notice = { ok: false, text: result.data.message || 'Outra obra já está em prioridade.', href: '?tab=prioridades' };
      else if (result.type === 'success') notice = { ok: true, text: result.data?.message || 'Feito.' };
      else if (result.type === 'failure') notice = { ok: false, text: result.data?.error || 'Não foi possível concluir.' };
      else notice = { ok: false, text: 'Sem conexão com o servidor. Nada foi alterado; tente novamente.' };
      await Promise.all([load(true), abrir(workId, true)]);
    };
  };

  onMount(() => {
    const u = new URL(window.location.href);
    const f = u.searchParams.get('filtro');
    if (f && (GAP_FILTERS as readonly string[]).includes(f)) filtro = f as GapFilter;
    q = busca = u.searchParams.get('q') || '';
    pagina = Math.max(1, Number(u.searchParams.get('pagina')) || 1);
    load();
  });
</script>

<section class="gp-panel" aria-label="Capítulos faltando (reconciliação)">
  <header class="gp-head">
    <div>
      <h2>Capítulos faltando</h2>
      <p class="gp-rule">
        Lacuna = capítulo que pelo menos uma fonte confirma, numerado antes do último capítulo legível da obra, e que o leitor não tem
        (publicado com páginas). Sem confirmação de fonte não há lacuna: capítulo 0, decimais como 1.5 e números pulados só contam se uma
        fonte os confirma. Extras e especiais aparecem à parte e não contam como lacuna.
      </p>
    </div>
    <button type="button" class="gp-btn" onclick={() => load(true)} disabled={loading}>{loading ? 'Calculando…' : 'Recalcular agora'}</button>
  </header>

  {#if notice}
    <p class={notice.ok ? 'gp-ok' : 'gp-alert'} role="status">
      {notice.text}{#if notice.href}&nbsp;<a href={notice.href}>Abrir Prioridades para substituir</a>{/if}
    </p>
  {/if}

  {#if error}
    <div class="gp-alert" role="alert">
      <span>{error}</span>
      <button type="button" class="gp-btn" onclick={() => load(true)} disabled={loading}>Tentar novamente</button>
    </div>
  {:else if !data}
    <p class="gp-muted">Calculando lacunas a partir das fontes confirmadas e do leitor…</p>
  {:else}
    {#if data.analyzed === 0}
      <p class="gp-warn" role="status">Nenhuma obra analisada ainda: nenhuma fonte confirmou capítulos de obras publicadas. Isso não significa catálogo 100% saudável.</p>
    {/if}
    <div class="gp-kpis">
      <div><strong>{n(data.analyzed)}</strong><span>obras analisadas</span></div>
      <div><strong>{n(data.healthy)}</strong><span>saudáveis{data.analyzed ? ` (${((data.healthy / data.analyzed) * 100).toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%)` : ''}</span></div>
      <div><strong>{n(data.worksWithGaps)}</strong><span>obras com lacunas</span></div>
      <div><strong>{n(data.totalGaps)}</strong><span>capítulos faltando</span></div>
      <div><strong>{n(data.totalReconciling)}</strong><span>reconciliando</span></div>
      <div class="is-blocked"><strong>{n(data.totalBlocked)}</strong><span>em recuperação / reavaliação</span></div>
    </div>
    <p class="gp-muted">
      Calculado em {new Date(data.computedAt).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'medium' })} (atualiza a cada 6 min; "Recalcular agora" refaz na hora).{#if data.specials}&nbsp;{n(data.specials)} extras/especiais confirmados por fontes ainda não estão no leitor (não contam como lacuna).{/if}
    </p>

    <div class="gp-filters" role="radiogroup" aria-label="Filtro de obras">
      {#each GAP_FILTERS as f (f)}
        <button type="button" role="radio" aria-checked={filtro === f} class:active={filtro === f} onclick={() => escolher(f)} disabled={loading}>
          {LABELS[f]} <small>{n(count(f))}</small>
        </button>
      {/each}
    </div>
    <form class="gp-search" onsubmit={buscar}>
      <label for="gp-q">Buscar obra</label>
      <input id="gp-q" type="search" placeholder="Título ou slug" bind:value={busca} maxlength="120" />
      <button type="submit" class="gp-btn" disabled={loading}>Buscar</button>
    </form>

    <p class="gp-muted" aria-live="polite">
      {n(data.matching)} obra(s) em "{LABELS[data.filter as GapFilter]}"{data.q ? ` com "${data.q}"` : ''} · página {data.page} de {data.pages}
    </p>

    {#if data.works.length === 0}
      <p class="gp-muted">
        {data.q ? `Nenhuma obra deste filtro corresponde a "${data.q}".` : data.filter === 'lacunas' ? 'Nenhuma lacuna: toda obra analisada está completa até o último capítulo legível.' : 'Nenhuma obra neste filtro.'}
      </p>
    {:else}
      <ul class="gp-list">
        {#each data.works as w (w.work_id)}
          <li class:open={aberta === w.work_id}>
            <div class="gp-row">
              <div class="gp-title">
                <a href={`/obra/${w.slug}`} target="_blank" rel="noopener">{w.title}</a>
                <a class="gp-admin-link" href={adminWorkHref(w)}>Admin</a>
              </div>
              <div class="gp-states">
                {#if w.gaps === 0}<span class="st-ok">Saudável</span>{:else}<span class="st-gap">{n(w.gaps)} faltando</span>{/if}
                {#if w.reconciling}<span class="st-rec">{n(w.reconciling)} reconciliando</span>{/if}
                {#if w.blocked}<span class="st-blocked">{n(w.blocked)} aguardando reavaliação</span>{/if}
                {#if w.gaps - w.reconciling - w.blocked > 0}<span class="st-det">{n(w.gaps - w.reconciling - w.blocked)} sem tarefa</span>{/if}
              </div>
              {#if w.first_missing?.length}<p class="gp-first">Faltam: {w.first_missing.join(', ')}{w.gaps > w.first_missing.length ? '…' : ''}</p>{/if}
              <button type="button" class="gp-btn" aria-expanded={aberta === w.work_id} onclick={() => abrir(w.work_id)}>
                {aberta === w.work_id ? 'Fechar detalhes' : 'Detalhes'}
              </button>
            </div>

            {#if aberta === w.work_id}
              <div class="gp-detail">
                {#if detalheErro}
                  <p class="gp-alert" role="alert">{detalheErro}</p>
                {:else if !detalhe}
                  <p class="gp-muted">Verificando a obra agora…</p>
                {:else}
                  <div class="gp-detail-actions">
                    <form method="POST" action="?/prioritize&tab=capitulos-faltando" use:enhance={after('prio', w.work_id)}>
                      <input type="hidden" name="work_id" value={w.work_id} />
                      <input type="hidden" name="reason" value="Capítulos faltando" />
                      <button type="submit" class="gp-btn" disabled={busy !== '' || detalhe.chapters.length === 0}>
                        {busy === 'prio' ? 'Priorizando…' : 'Priorizar obra no Importer'}
                      </button>
                    </form>
                    <a class="gp-btn" href={adminWorkHref(w, '#capitulos')}>Enviar capítulo manualmente</a>
                    <button type="button" class="gp-btn" disabled={imgs?.running} onclick={() => verificarImagens(w.work_id)}>
                      {imgs?.running ? `Verificando imagens… ${imgs.done} de ${imgs.total || '?'}` : 'Verificar imagens'}
                    </button>
                    <span class="gp-muted">Verificado agora: {when(detalhe.checkedAt)}</span>
                  </div>
                  {#if imgs && !imgs.running}
                    {#if imgs.broken.length}
                      <div class="gp-alert" role="alert">
                        <p>{imgs.broken.length} {imgs.broken.length === 1 ? 'página não abre' : 'páginas não abrem'} no leitor</p>
                        <ul class="gp-recovered">
                          {#each imgs.broken as b (b.chapter_id + ':' + b.position)}
                            <li>Capítulo {b.display_number} · página {b.position}: {b.motivo} · <a href={adminChapterHref(w, b)}>Editar capítulo</a></li>
                          {/each}
                        </ul>
                      </div>
                    {:else if imgs.finished}
                      <p class="gp-ok">{imgs.total ? `${n(imgs.total)} páginas verificadas agora: todas abrem no leitor.` : 'Nenhum capítulo publicado com páginas.'}</p>
                    {/if}
                    {#if imgs.error}<p class="gp-alert" role="alert">{imgs.error} ({n(imgs.done)} de {n(imgs.total)} páginas verificadas)</p>{/if}
                  {/if}
                  {#if detalhe.chapters.length === 0}
                    <p class="gp-ok">Nenhuma lacuna nesta obra agora: todo capítulo confirmado pelas fontes está no leitor com páginas.</p>
                  {:else}
                    <ul class="gp-chapters">
                      {#each detalhe.chapters as ch (ch.chapter_key)}
                        {@const st = gapState(ch.state, ch.reason)}
                        {@const humanErr = ch.reason ? humanizeImporterError(ch.reason) : null}
                        <li class={`gp-ch st-${st.key}`}>
                          <strong>{ch.special ? 'Extra' : 'Capítulo'} {ch.number}</strong>
                          <span>{ch.special ? 'Extra/especial (não conta como lacuna)' : st.label}</span>
                          <span>Fontes: {ch.sources.join(', ')}</span>
                          <span>
                            {#if !ch.chapter_id}
                              Ainda não importado no catálogo
                            {:else if !ch.published && ch.pages === 0}
                              Rascunho vazio do Importer (0 páginas · não publicado)
                            {:else if !ch.published}
                              Rascunho não publicado ({ch.pages} página(s))
                            {:else}
                              Publicado sem páginas ({ch.pages})
                            {/if}
                          </span>
                          {#if humanErr}
                            <span class="gp-err-human">Motivo: <strong>{humanErr.title}</strong> — {humanErr.summary}</span>
                            {#if humanErr.technicalCode}
                              <details class="gp-err-tech"><summary>Detalhes técnicos</summary><code>{humanErr.technicalCode}</code></details>
                            {/if}
                          {/if}
                          <div class="gp-ch-actions">
                            {#if ch.state === 'BLOCKED'}
                              <form method="POST" action="?/retryTask&tab=capitulos-faltando" use:enhance={after(ch.task_id, w.work_id)}>
                                <input type="hidden" name="task_id" value={ch.task_id} />
                                <button type="submit" class="gp-btn" disabled={busy !== ''}>{busy === ch.task_id ? 'Reenviando…' : 'Tentar de novo'}</button>
                              </form>
                            {/if}
                            {#if ch.chapter_id}<a class="gp-btn" href={adminChapterHref(w, { id: ch.chapter_id, display_number: ch.display_number ?? ch.number, chapter_kind: ch.chapter_kind, edition: ch.edition, language: ch.language, title: ch.title })}>Editar capítulo</a>{/if}
                          </div>
                        </li>
                      {/each}
                    </ul>
                  {/if}
                  {#if detalhe.recovered.length}
                    <h4>Lacunas preenchidas (últimos 90 dias)</h4>
                    <ul class="gp-recovered">
                      {#each detalhe.recovered as r (r.id)}
                        <li>Capítulo {r.display_number} · publicado {when(r.published_at)} · {String(r.origin).toUpperCase() === 'IMPORTER' ? 'Importer' : 'envio manual'}</li>
                      {/each}
                    </ul>
                  {/if}
                {/if}
              </div>
            {/if}
          </li>
        {/each}
      </ul>
      {#if data.pages > 1}
        <nav class="gp-pager" aria-label="Páginas">
          <button type="button" class="gp-btn" onclick={() => ir(data.page - 1)} disabled={loading || data.page <= 1}>Anterior</button>
          <span>Página {data.page} de {data.pages}</span>
          <button type="button" class="gp-btn" onclick={() => ir(data.page + 1)} disabled={loading || data.page >= data.pages}>Próxima</button>
        </nav>
      {/if}
    {/if}
  {/if}
</section>

<style>
  .gp-panel { margin-top: 1rem; min-width: 0; display: grid; gap: 0.75rem; }
  .gp-head { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 0.75rem; align-items: flex-start; }
  .gp-head h2 { margin: 0 0 0.25rem; font-size: 1.1rem; }
  .gp-rule, .gp-muted { margin: 0; font-size: 0.85rem; opacity: 0.8; overflow-wrap: anywhere; }
  .gp-btn { display: inline-flex; align-items: center; justify-content: center; min-height: 44px; padding: 0.5rem 0.9rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.2); background: rgba(255,255,255,0.06); color: inherit; cursor: pointer; text-decoration: none; }
  .gp-btn:disabled { opacity: 0.5; cursor: not-allowed; }
  .gp-ok, .gp-alert, .gp-warn { margin: 0; padding: 0.6rem 0.8rem; border-radius: 8px; overflow-wrap: anywhere; }
  .gp-ok { background: rgba(34,197,94,0.12); }
  .gp-alert { background: rgba(239,68,68,0.14); }
  .gp-warn { background: rgba(234,179,8,0.14); }
  .gp-kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 0.5rem; }
  .gp-kpis div { display: grid; padding: 0.6rem; border-radius: 8px; background: rgba(255,255,255,0.05); }
  .gp-kpis strong { font-size: 1.2rem; }
  .gp-kpis .is-blocked strong { color: #f87171; }
  .gp-filters { display: flex; flex-wrap: wrap; gap: 0.4rem; }
  .gp-filters button { min-height: 44px; padding: 0.4rem 0.8rem; border-radius: 999px; border: 1px solid rgba(255,255,255,0.2); background: transparent; color: inherit; cursor: pointer; }
  .gp-filters button.active { background: rgba(139,92,246,0.3); border-color: rgba(139,92,246,0.8); }
  .gp-search { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
  .gp-search input { flex: 1 1 200px; min-height: 44px; padding: 0 0.6rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.2); background: rgba(0,0,0,0.2); color: inherit; }
  .gp-list, .gp-chapters, .gp-recovered { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.5rem; }
  .gp-list > li { border: 1px solid rgba(255,255,255,0.1); border-radius: 10px; padding: 0.6rem; min-width: 0; }
  .gp-row { display: grid; gap: 0.4rem; }
  .gp-title { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: baseline; min-width: 0; }
  .gp-title a { font-weight: 600; overflow-wrap: anywhere; }
  .gp-id { font-size: 0.75rem; opacity: 0.7; overflow-wrap: anywhere; }
  .gp-states { display: flex; flex-wrap: wrap; gap: 0.35rem; }
  .gp-states span { font-size: 0.8rem; padding: 0.15rem 0.5rem; border-radius: 999px; background: rgba(255,255,255,0.08); }
  .st-ok { background: rgba(34,197,94,0.2) !important; }
  .st-blocked { background: rgba(239,68,68,0.25) !important; }
  .st-rec { background: rgba(59,130,246,0.25) !important; }
  .st-gap, .st-det { background: rgba(234,179,8,0.2) !important; }
  .gp-first { margin: 0; font-size: 0.85rem; overflow-wrap: anywhere; }
  .gp-detail { margin-top: 0.6rem; display: grid; gap: 0.5rem; }
  .gp-detail h4 { margin: 0.4rem 0 0; font-size: 0.9rem; }
  .gp-detail-actions, .gp-ch-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
  .gp-ch { display: grid; gap: 0.2rem; padding: 0.5rem; border-radius: 8px; background: rgba(255,255,255,0.04); font-size: 0.85rem; overflow-wrap: anywhere; }
  .gp-ch.st-irresolvivel { border-left: 3px solid #f87171; }
  .gp-ch.st-reconciliando { border-left: 3px solid #60a5fa; }
  .gp-ch.st-detectada { border-left: 3px solid #facc15; }
  .gp-err-human { color: #fca5a5; }
  .gp-err-tech { font-size: 0.78rem; color: #a1a1aa; }
  .gp-err-tech summary { cursor: pointer; }
  .gp-pager { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; justify-content: center; }
</style>
