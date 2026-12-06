<script lang="ts">
  import { onMount } from 'svelte';
  import { PRIORITY_LABELS, PRIORITY_NAMES, UPCOMING_PAGE } from '$lib/importer-upcoming';
  import { adminWorkHref } from '$lib/admin-urls';

  let { vista }: { vista: 'obras' | 'capitulos' } = $props();

  const ORDENS = [
    ['prioridade', 'Mais urgente primeiro'],
    ['criado', 'Mais antigo primeiro'],
    ['vencimento', 'Horário previsto']
  ] as const;
  const CONTAGENS = [
    ['READY', 'na fila'],
    ['RUNNING', 'em execução'],
    ['RETRY_WAIT', 'aguardando nova tentativa'],
    ['BLOCKED', 'bloqueados']
  ] as const;
  const FILTROS_URL = ['prioridade', 'obra', 'capitulo', 'ordem', 'depois', 'pagina'];

  const VAZIO = { prioridade: '', obra: '', capitulo: '', ordem: 'prioridade' };
  // aplicado = filtros da lista; rascunho = o que o formulário edita até "Aplicar".
  let aplicado = $state({ ...VAZIO });
  let rascunho = $state({ ...VAZIO });
  // cursores[i] = cursor que abre a página i+1 (null na 1ª). A pilha permite "Anterior" sem reler a ordem.
  let cursores = $state<(string | null)[]>([null]);
  let pagina = $state(1);
  let proximo = $state<string | null>(null);

  let items = $state<any[]>([]);
  let total = $state(0);
  let totalCapped = $state(false);
  let agora = $state(0);
  let atualizadoEm = $state<string | null>(null);
  let error = $state('');
  let loading = $state(false);

  let seq = 0;
  let recoveredBadCursor = false;
  async function carregar() {
    const mine = ++seq;
    loading = true;
    try {
      // eslint-disable-next-line svelte/prefer-svelte-reactivity -- temporário local, não é estado reativo
      const p = new URLSearchParams({ vista });
      if (aplicado.prioridade) p.set('prioridade', aplicado.prioridade);
      if (aplicado.obra.trim()) p.set('obra', aplicado.obra.trim());
      if (vista === 'capitulos') {
        if (aplicado.capitulo.trim()) p.set('capitulo', aplicado.capitulo.trim());
        p.set('ordem', aplicado.ordem);
      }
      const depois = cursores[pagina - 1];
      if (depois) p.set('depois', depois);
      const res = await fetch(`/api/admin/importer/proximos?${p}`);
      const body = await res.json().catch(() => ({}));
      if (mine !== seq) return;
      if (!res.ok) {
        if (res.status === 400 && (pagina > 1 || cursores.length > 1) && !recoveredBadCursor) {
          recoveredBadCursor = true;
          cursores = [null];
          pagina = 1;
          atualizarUrl();
          return carregar();
        }
        items = [];
        error = body.error || `Falha ao carregar a fila (HTTP ${res.status}).`;
        return;
      }
      recoveredBadCursor = false;
      error = '';
      items = body.items ?? [];
      total = body.total ?? 0;
      totalCapped = !!body.totalCapped;
      proximo = body.next ?? null;
      agora = Date.now();
      atualizadoEm = new Date().toLocaleTimeString('pt-BR');
      atualizarUrl();
    } catch {
      if (mine === seq) {
        items = [];
        error = 'Sem conexão com o servidor. Tente novamente.';
      }
    } finally {
      if (mine === seq) loading = false;
    }
  }

  function atualizarUrl() {
    const u = new URL(window.location.href);
    for (const k of FILTROS_URL) u.searchParams.delete(k);
    if (aplicado.prioridade) u.searchParams.set('prioridade', aplicado.prioridade);
    if (aplicado.obra.trim()) u.searchParams.set('obra', aplicado.obra.trim());
    if (vista === 'capitulos') {
      if (aplicado.capitulo.trim()) u.searchParams.set('capitulo', aplicado.capitulo.trim());
      if (aplicado.ordem !== 'prioridade') u.searchParams.set('ordem', aplicado.ordem);
    }
    if (pagina > 1) {
      // depois = cursores das páginas 2..atual, separados por vírgula (base64url não usa vírgula).
      u.searchParams.set('pagina', String(pagina));
      u.searchParams.set('depois', cursores.slice(1, pagina).join(','));
    }
    window.history.replaceState(window.history.state, '', u);
  }

  function aplicar(ev: SubmitEvent) {
    ev.preventDefault();
    aplicado = { ...rascunho };
    cursores = [null];
    pagina = 1;
    carregar();
  }
  function filtrarPrioridadeRapida(prio: string) {
    rascunho.prioridade = prio;
    aplicado = { ...rascunho, prioridade: prio };
    cursores = [null];
    pagina = 1;
    carregar();
  }
  function limpar() {
    rascunho = { ...VAZIO };
    aplicado = { ...VAZIO };
    cursores = [null];
    pagina = 1;
    carregar();
  }
  function proxima() {
    if (!proximo) return;
    cursores[pagina] = proximo;
    pagina += 1;
    carregar();
  }
  function anterior() {
    if (pagina <= 1) return;
    pagina -= 1;
    carregar();
  }

  onMount(() => {
    const q = new URLSearchParams(window.location.search);
    const pr = (q.get('prioridade') || '').toUpperCase();
    const ordem = q.get('ordem') || 'prioridade';
    aplicado = {
      prioridade: (PRIORITY_NAMES as readonly string[]).includes(pr) ? pr : '',
      obra: q.get('obra') || '',
      capitulo: vista === 'capitulos' ? q.get('capitulo') || '' : '',
      ordem: vista === 'capitulos' && ORDENS.some(([k]) => k === ordem) ? ordem : 'prioridade'
    };
    rascunho = { ...aplicado };
    const pilha = (q.get('depois') || '').split(',').filter(Boolean);
    cursores = [null, ...pilha];
    pagina = cursores.length;
    carregar();
  });

  const quando = (v: string | null) =>
    v ? new Date(v).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '—';
  const previsto = (v: string | null) => (v && Date.parse(v) > agora ? `Agendada para ${quando(v)}` : 'Pronta — aguarda a vez');
  const estados = (it: any): Record<string, number> => it.states ?? {};
  const resumoEstados = (it: any) =>
    CONTAGENS.filter(([k]) => estados(it)[k]).map(([k, l]) => `${estados(it)[k]} ${l}`).join(' · ');
  const temAviso = (it: any) => (estados(it).RETRY_WAIT ?? 0) + (estados(it).BLOCKED ?? 0) > 0;
  const rotuloCapitulo = (it: any) =>
    it.task_type === 'CATALOG'
      ? 'Verificar lista de capítulos na fonte'
      : it.task_type === 'PUBLISH'
        ? `Publicar capítulo${it.chapter_number ? ` ${it.chapter_number}` : ''}`
        : `Cap. ${it.chapter_number ?? '—'}`;
  const estadoTarefa = (it: any) =>
    it.state === 'RUNNING'
      ? 'Em execução agora'
      : it.state === 'RETRY_WAIT'
        ? 'Aguardando nova tentativa'
        : previsto(it.next_run_at);
  const filtrado = $derived(!!(aplicado.prioridade || aplicado.obra.trim() || aplicado.capitulo.trim() || aplicado.ordem !== 'prioridade'));
  const resumoTotal = $derived(
    vista === 'obras'
      ? `${total.toLocaleString('pt-BR')} obras na fila`
      : totalCapped
        ? 'mais de 100.000 capítulos'
        : `${total.toLocaleString('pt-BR')} capítulos`
  );
</script>

<section class="up-panel" aria-label={vista === 'obras' ? 'Próximas obras' : 'Próximos capítulos'}>
  <div class="up-head">
    <h3>{vista === 'obras' ? 'Próximas obras' : 'Próximos capítulos'}</h3>
    <div class="up-actions">
      {#if atualizadoEm}<span class="up-muted">Atualizado às {atualizadoEm}</span>{/if}
      <button type="button" class="up-btn" onclick={carregar} disabled={loading}>Atualizar</button>
    </div>
  </div>
  <p class="up-muted">
    {#if vista === 'obras'}
      Ordem em que o Importer vai trabalhar: prioridade, depois quem está publicando, depois rodízio entre obras.
    {:else}
      Capítulos esperando para baixar. A ordem real dentro de cada obra segue a ordem dos capítulos.
    {/if}
  </p>

  <div class="up-pills" role="group" aria-label="Filtro rápido de prioridade">
    <button type="button" class="up-pill" class:active={aplicado.prioridade === ''} onclick={() => filtrarPrioridadeRapida('')}>Todas</button>
    <button type="button" class="up-pill" class:active={aplicado.prioridade === 'STAFF'} onclick={() => filtrarPrioridadeRapida('STAFF')}>Pedidos da Equipe (Staff)</button>
    <button type="button" class="up-pill" class:active={aplicado.prioridade === 'P0'} onclick={() => filtrarPrioridadeRapida('P0')}>Lançamentos (P0)</button>
    <button type="button" class="up-pill" class:active={aplicado.prioridade === 'P1'} onclick={() => filtrarPrioridadeRapida('P1')}>Completar obra (P1)</button>
    <button type="button" class="up-pill" class:active={aplicado.prioridade === 'P2'} onclick={() => filtrarPrioridadeRapida('P2')}>Manutenção (P2)</button>
  </div>

  <form class="up-filters" onsubmit={aplicar}>
    <div class="up-field">
      <label for="up-{vista}-prioridade">Prioridade</label>
      <select id="up-{vista}-prioridade" bind:value={rascunho.prioridade}>
        <option value="">Todas</option>
        {#each PRIORITY_NAMES as p (p)}<option value={p}>{PRIORITY_LABELS[p]}</option>{/each}
      </select>
    </div>
    <div class="up-field">
      <label for="up-{vista}-obra">Obra (título, apelido ou ID)</label>
      <input id="up-{vista}-obra" type="search" bind:value={rascunho.obra} placeholder="ex.: Solo Leveling" autocomplete="off" />
    </div>
    {#if vista === 'capitulos'}
      <div class="up-field">
        <label for="up-{vista}-capitulo">Capítulo</label>
        <input id="up-{vista}-capitulo" type="text" inputmode="decimal" bind:value={rascunho.capitulo} placeholder="ex.: 12,5" autocomplete="off" />
      </div>
      <div class="up-field">
        <label for="up-{vista}-ordem">Ordem</label>
        <select id="up-{vista}-ordem" bind:value={rascunho.ordem}>
          {#each ORDENS as [k, l] (k)}<option value={k}>{l}</option>{/each}
        </select>
      </div>
    {/if}
    <div class="up-actions">
      <button type="submit" class="up-btn" disabled={loading}>Aplicar</button>
      <button type="button" class="up-btn" onclick={limpar} disabled={loading}>Limpar filtros</button>
    </div>
  </form>

  {#if error}
    <p class="up-alert" role="alert">
      {error}
      <button type="button" class="up-btn" onclick={carregar} disabled={loading}>Tentar novamente</button>
    </p>
  {/if}

  <div aria-live="polite">
    <p class="up-summary">
      <strong>{resumoTotal}</strong>
      {#if !loading && !error && items.length > 0}· mostrando {items.length}{/if}
      {#if loading}· Carregando…{/if}
    </p>

    {#if items.length === 0 && !loading && !error}
      <p class="up-muted">
        Nada na fila com esses filtros.
        {#if filtrado}<button type="button" class="up-link" onclick={limpar}>Limpar filtros</button>{/if}
      </p>
    {/if}

    <ol class="up-list">
      {#each items as it, i (vista === 'obras' ? it.work_key : it.id)}
        {#if vista === 'obras'}
          <li class="up-item">
            <div class="up-row">
              <span class="up-pos">#{(pagina - 1) * UPCOMING_PAGE + i + 1}</span>
              {#if it.work_id}
                <a class="up-title" href={adminWorkHref({ id: it.work_id, slug: it.slug })}>{it.title || it.work_id}</a>
              {:else}
                <span class="up-title">{it.work_key}</span>
              {/if}
              <span class="up-tag">{PRIORITY_LABELS[it.priority] ?? it.priority}</span>
            </div>
            <p class="up-meta">
              {it.stage === 'publicar' ? 'Publicando' : 'Importando capítulos'} · {previsto(it.next_run_at)}
            </p>
            {#if it.sources?.length}
              <p class="up-meta">
                Fontes:
                {#each it.sources as s, si (s.id)}
                  {si > 0 ? ', ' : ''}
                  {#if s.home}<a href={s.home} target="_blank" rel="noopener noreferrer">{s.name}</a>{:else}{s.name}{/if}
                {/each}
              </p>
            {/if}
            {#if resumoEstados(it)}<p class="up-meta">{resumoEstados(it)}</p>{/if}
            {#if temAviso(it)}
              <div class="up-warn" role="note">
                {#if it.last_error}<span>Último erro: {it.last_error}</span>{/if}
                <a href="/admin/importer?tab=erros">Ver erros</a>
              </div>
            {/if}
          </li>
        {:else}
          <li class="up-item">
            <div class="up-row">
              {#if it.work_id}
                <a class="up-title" href={adminWorkHref({ id: it.work_id, slug: it.work_slug })}>{it.work_title || it.work_id}</a>
              {:else}
                <span class="up-title">Obra ainda não cadastrada</span>
              {/if}
              <span class="up-tag">{PRIORITY_LABELS[it.priority] ?? it.priority}</span>
            </div>
            <p class="up-meta">
              {rotuloCapitulo(it)} · {estadoTarefa(it)} · criado em {quando(it.created_at)} · {it.attempts} tentativa(s)
            </p>
            <p class="up-meta">
              Fonte: {it.source_name || it.source || '—'}
              {#if it.source_home}
                · <a href={it.source_home} target="_blank" rel="noopener noreferrer">abrir fonte</a>
              {/if}
              {#if it.source_chapter_id}· ID na fonte: {it.source_chapter_id}{/if}
            </p>
          </li>
        {/if}
      {/each}
    </ol>
  </div>

  <nav class="up-pager" aria-label="Paginação">
    <button type="button" class="up-btn" onclick={anterior} disabled={pagina <= 1 || loading}>Anterior</button>
    <span>Página {pagina}</span>
    <button type="button" class="up-btn" onclick={proxima} disabled={!proximo || loading}>Próxima</button>
  </nav>
</section>

<style>
  .up-panel { margin-top: 1rem; min-width: 0; }
  .up-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 0.5rem; }
  .up-head h3 { margin: 0; font-size: 1rem; }
  .up-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
  .up-btn { display: inline-flex; align-items: center; justify-content: center; min-height: 44px; padding: 0.5rem 0.9rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.2); background: rgba(255,255,255,0.06); color: inherit; cursor: pointer; }
  .up-btn:disabled { opacity: 0.6; cursor: progress; }
  .up-link { background: none; border: 0; color: #93c5fd; text-decoration: underline; cursor: pointer; min-height: 44px; }
  .up-muted { color: #a1a1aa; font-size: 0.85rem; line-height: 1.5; }
  .up-summary { margin: 0.6rem 0; line-height: 1.6; overflow-wrap: anywhere; }
  .up-alert { color: #fca5a5; background: rgba(239,68,68,0.08); border: 1px solid rgba(239,68,68,0.3); border-radius: 8px; padding: 0.5rem 0.75rem; display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
  .up-filters { display: flex; flex-wrap: wrap; gap: 0.6rem; align-items: flex-end; margin: 0.75rem 0 0.25rem; }
  .up-pills { display: flex; flex-wrap: wrap; gap: 0.4rem; margin: 0.6rem 0 0.2rem; }
  .up-pill { min-height: 40px; padding: 0.35rem 0.75rem; border-radius: 999px; border: 1px solid rgba(255,255,255,0.16); background: rgba(255,255,255,0.04); color: #d4d4d8; font-size: 0.85rem; cursor: pointer; }
  .up-pill.active { border-color: #d4af37; background: rgba(212,175,55,0.16); color: #fde68a; font-weight: 600; }
  .up-field { display: flex; flex-direction: column; gap: 0.25rem; flex: 1 1 200px; min-width: 0; font-size: 0.8rem; color: #a1a1aa; }
  .up-field select, .up-field input { width: 100%; min-width: 0; min-height: 44px; padding: 0 0.6rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.18); background: #111; color: #f4f4f5; font-size: 1rem; }
  .up-list { list-style: none; padding: 0; margin: 0.5rem 0 0; display: flex; flex-direction: column; gap: 0.4rem; }
  .up-item { border: 1px solid rgba(255,255,255,0.08); border-radius: 10px; padding: 0.5rem 0.8rem; min-width: 0; }
  .up-row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.3rem 0.6rem; min-width: 0; }
  .up-pos { color: #a1a1aa; font-variant-numeric: tabular-nums; font-size: 0.85rem; }
  .up-title { font-weight: 600; overflow-wrap: anywhere; min-width: 0; color: inherit; }
  a.up-title { color: #93c5fd; }
  .up-tag { font-size: 0.72rem; padding: 0.15rem 0.5rem; border-radius: 999px; background: rgba(59,130,246,0.15); }
  .up-meta { margin: 0.3rem 0 0; color: #d4d4d8; font-size: 0.85rem; overflow-wrap: anywhere; }
  .up-meta a { color: #93c5fd; }
  .up-warn { margin-top: 0.4rem; color: #fcd34d; background: rgba(245,158,11,0.08); border: 1px solid rgba(245,158,11,0.3); border-radius: 8px; padding: 0.4rem 0.6rem; font-size: 0.85rem; overflow-wrap: anywhere; display: flex; flex-wrap: wrap; gap: 0.5rem; }
  .up-warn a { color: #93c5fd; min-height: 44px; display: inline-flex; align-items: center; }
  .up-pager { display: flex; flex-wrap: wrap; align-items: center; gap: 0.6rem; margin-top: 0.75rem; }
</style>
