<script lang="ts">
  import {
    ACTIVITY_STATUS,
    ACTIVITY_WINDOWS,
    TASK_TYPE_LABELS,
    type ActivityStatus
  } from '$lib/importer-activity';
  import { adminWorkHref } from '$lib/admin-urls';

  const REFRESH_MS = 15_000;

  let janela = $state('1h');
  let status = $state('');
  let obra = $state('');
  let capitulo = $state('');
  let fonte = $state('');
  let ordem = $state<'desc' | 'asc'>('desc');
  let auto = $state(true);

  let items = $state<any[]>([]);
  let totals = $state<Record<string, number>>({});
  let next = $state<string | null>(null);
  let computedAt = $state<string | null>(null);
  let error = $state('');
  let loading = $state(false);
  let details = $state<Record<string, any>>({});

  const query = $derived.by(() => {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- temporário local, não é estado reativo
    const p = new URLSearchParams({ janela });
    if (status) p.set('status', status);
    if (obra.trim()) p.set('obra', obra.trim());
    if (capitulo.trim()) p.set('capitulo', capitulo.trim());
    if (fonte.trim()) p.set('fonte', fonte.trim());
    if (ordem === 'asc') p.set('ordem', 'asc');
    return p.toString();
  });

  let seq = 0;
  async function fetchPage(cursor: string | null) {
    const mine = ++seq;
    loading = true;
    try {
      const res = await fetch(`/api/admin/importer/atividade?${query}${cursor ? `&depois=${encodeURIComponent(cursor)}` : ''}`);
      const body = await res.json().catch(() => ({}));
      if (mine !== seq) return null; // a newer filter won
      if (!res.ok) {
        error = body.error || `Falha ao carregar a atividade (HTTP ${res.status}).`;
        return null;
      }
      error = '';
      totals = body.totals || {};
      computedAt = body.computedAt;
      return body;
    } catch {
      if (mine === seq) error = 'Sem conexão com o servidor. Tente novamente.';
      return null;
    } finally {
      if (mine === seq) loading = false;
    }
  }

  async function reload() {
    const body = await fetchPage(null);
    if (body) {
      items = body.items;
      next = body.next;
    }
  }
  async function more() {
    if (!next) return;
    const body = await fetchPage(next);
    if (body) {
      const seen = new Set(items.map((i) => i.id));
      items = [...items, ...body.items.filter((i: any) => !seen.has(i.id))];
      next = body.next;
    }
  }
  // Auto refresh: re-reads the first page and merges by job id (a job that changed state moves, never doubles).
  async function refresh() {
    const body = await fetchPage(null);
    if (!body) return;
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- temporário local, não é estado reativo
    const byId = new Map(items.map((i) => [i.id, i]));
    for (const i of body.items) byId.set(i.id, i);
    const sign = ordem === 'asc' ? 1 : -1;
    items = [...byId.values()].sort(
      (a, b) => sign * (Date.parse(a.updated_at) - Date.parse(b.updated_at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    );
    for (const id of Object.keys(details)) if (byId.get(id)?.updated_at !== details[id]?.seenAt) delete details[id];
  }

  let debounce: ReturnType<typeof setTimeout>;
  let mountedLoad = false;
  $effect(() => {
    void query;
    clearTimeout(debounce);
    if (!mountedLoad) {
      mountedLoad = true;
      void reload();
      return;
    }
    debounce = setTimeout(reload, 250);
    return () => clearTimeout(debounce);
  });
  $effect(() => {
    if (!auto) return;
    const t = setInterval(() => {
      if (document.visibilityState === 'visible' && !loading) refresh();
    }, REFRESH_MS);
    return () => clearInterval(t);
  });

  async function openDetail(item: any, ev: Event) {
    if (!(ev.currentTarget as HTMLDetailsElement).open || details[item.id]?.job) return;
    details[item.id] = { loading: true, seenAt: item.updated_at };
    try {
      const res = await fetch(`/api/admin/importer/atividade?id=${item.id}`);
      const body = await res.json().catch(() => ({}));
      details[item.id] = res.ok
        ? { job: body.job, seenAt: item.updated_at }
        : { error: body.error || `Falha ao abrir a tarefa (HTTP ${res.status}).`, seenAt: item.updated_at };
    } catch {
      details[item.id] = { error: 'Sem conexão com o servidor.', seenAt: item.updated_at };
    }
  }

  const total = $derived(Object.values(totals).reduce((a, b) => a + Number(b), 0));
  const when = (v: string | null) => (v ? new Date(v).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'medium' }) : '—');
  const kb = (n: number | null) => (n == null ? '—' : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`);
  const label = (s: string) => ACTIVITY_STATUS[s as ActivityStatus] || s;
  function clearFilters() {
    status = obra = capitulo = fonte = '';
    ordem = 'desc';
  }
</script>

<section class="act-panel" aria-label="Atividade do Importer">
  <div class="act-head">
    <h3>Histórico de tarefas</h3>
    <div class="act-actions">
      <label class="act-check"><input type="checkbox" bind:checked={auto} /> Atualizar a cada 15 s</label>
      <button type="button" class="act-btn" onclick={reload} disabled={loading}>{loading ? 'Atualizando…' : 'Atualizar'}</button>
      <a class="act-btn" href={`/api/admin/importer/atividade?${query}&formato=csv`} download>Exportar CSV</a>
    </div>
  </div>
  <p class="act-muted">
    Cada linha é uma tarefa do Importer na sua situação mais recente; tentativas repetidas aparecem como contador, não como linhas
    novas. O CSV traz até 1.000 linhas dos filtros atuais, sem endereços de origem nem dados de armazenamento.
  </p>

  <div class="act-filters">
    <label>Período
      <select bind:value={janela}>
        {#each Object.entries(ACTIVITY_WINDOWS) as [k, w] (k)}<option value={k}>{w.label}</option>{/each}
      </select>
    </label>
    <label>Status
      <select bind:value={status}>
        <option value="">Todos ({total})</option>
        {#each Object.entries(ACTIVITY_STATUS) as [k, l] (k)}<option value={k}>{l} ({totals[k] || 0})</option>{/each}
      </select>
    </label>
    <label>Obra (título, nome alternativo ou ID)
      <input type="search" bind:value={obra} placeholder="ex.: Solo Leveling" autocomplete="off" />
    </label>
    <label>Capítulo
      <input type="text" inputmode="decimal" bind:value={capitulo} placeholder="ex.: 12,5" autocomplete="off" />
    </label>
    <label>Fonte (ID)
      <input type="search" bind:value={fonte} placeholder="ex.: mangadex" autocomplete="off" />
    </label>
    <label>Ordem
      <select bind:value={ordem}>
        <option value="desc">Mais recentes primeiro</option>
        <option value="asc">Mais antigas primeiro</option>
      </select>
    </label>
  </div>

  {#if error}
    <p class="act-alert" role="alert">
      {error}{#if computedAt} Exibindo dados de {when(computedAt)}.{/if}
      <button type="button" class="act-btn" onclick={reload} disabled={loading}>Tentar novamente</button>
    </p>
  {/if}

  <p class="act-summary" aria-live="polite">
    <strong>{total.toLocaleString('pt-BR')}</strong> tarefas em {ACTIVITY_WINDOWS[janela as keyof typeof ACTIVITY_WINDOWS].label.toLowerCase()}
    {#each Object.entries(ACTIVITY_STATUS) as [k, l] (k)}{#if totals[k]}<span class="act-count st-{k}">{totals[k].toLocaleString('pt-BR')} {l.toLowerCase()}</span>{/if}{/each}
    {#if computedAt}· dados de {when(computedAt)}{/if} · mostrando {items.length}
  </p>

  {#if items.length === 0 && !loading && !error}
    <p class="act-muted">
      Nenhuma tarefa com esses filtros neste período.
      {#if status || obra || capitulo || fonte}<button type="button" class="act-link" onclick={clearFilters}>Limpar filtros</button>{/if}
    </p>
  {/if}

  <ul class="act-list">
    {#each items as it (it.id)}
      <li class="act-item">
        <details ontoggle={(e) => openDetail(it, e)}>
          <summary>
            <time datetime={it.updated_at}>{when(it.updated_at)}</time>
            <span class="act-tag st-{it.status}">{label(it.status)}</span>
            <span class="act-title">{it.work_title || 'Obra ainda não cadastrada'}{#if it.chapter_number} · cap. {it.chapter_number}{/if}</span>
            <span class="act-meta">{TASK_TYPE_LABELS[it.task_type] || it.task_type}{#if it.source} · {it.source}{/if}{#if it.attempts} · {it.attempts}/{it.max_attempts} tentativas{/if}</span>
            {#if it.reason}<span class="act-reason">{it.reason}</span>{/if}
          </summary>
          {#if details[it.id]?.loading}
            <p class="act-muted">Carregando detalhes…</p>
          {:else if details[it.id]?.error}
            <p class="act-alert" role="alert">{details[it.id].error}</p>
          {:else if details[it.id]?.job}
            {@const j = details[it.id].job}
            {@const bytes = j.pages.reduce((a: number, p: any) => a + (p.bytes || 0), 0)}
            <dl class="act-dl">
              <dt>Job ID</dt><dd><code>{j.id}</code></dd>
              <dt>Tipo</dt><dd>{TASK_TYPE_LABELS[j.task_type] || j.task_type} · estado {j.state} · prioridade P{j.priority}</dd>
              <dt>Obra</dt>
              <dd>{#if j.work_id}<a href={adminWorkHref({ id: j.work_id, slug: j.work_slug })}>{j.work_title || j.work_id}</a>{:else}ainda não cadastrada{/if}</dd>
              <dt>Capítulo</dt><dd>{j.chapter_number ?? '—'}{#if j.chapter_key} · <code>{j.chapter_key}</code>{/if}</dd>
              <dt>Fonte</dt><dd>{j.selected_source || j.requested_source || '—'}{#if !j.selected_source && j.requested_source} (pedida; ainda não usada){:else if j.requested_source && j.requested_source !== j.selected_source} (pedida: {j.requested_source}){/if}</dd>
              <dt>Tentativas</dt><dd>{j.attempts} de {j.max_attempts}</dd>
              <dt>Motivo</dt><dd>{j.reason || '—'}</dd>
              <dt>Worker</dt><dd>{j.lease_owner ? `${j.lease_owner} (até ${when(j.lease_until)})` : 'nenhum no momento'}</dd>
              <dt>Criada em</dt><dd>{when(j.created_at)}</dd>
              <dt>Última mudança</dt><dd>{when(j.updated_at)}</dd>
              <dt>Próxima execução</dt><dd>{j.state === 'READY' || j.state === 'RETRY_WAIT' ? when(j.next_run_at) : '—'}</dd>
              <dt>Publicado em</dt><dd>{j.published_at ? when(j.published_at) : 'não publicado'}</dd>
              <dt>Páginas</dt>
              <dd>
                {#if j.pages.length === 0}nenhuma página enviada{:else}
                  {j.pages.length} página(s) · {kb(bytes)}
                  <ol class="act-pages">
                    {#each j.pages as pg (pg.position)}
                      <li>
                        {pg.position}: {pg.state} · {kb(pg.bytes)}{#if pg.mime} · {pg.mime}{/if}
                        {#if pg.media_id} · <a href={`/media/${pg.media_id}`} target="_blank" rel="noopener">ver</a>{/if}
                      </li>
                    {/each}
                  </ol>
                {/if}
              </dd>
            </dl>
          {/if}
        </details>
      </li>
    {/each}
  </ul>
  {#if next}
    <button type="button" class="act-btn act-more" onclick={more} disabled={loading}>{loading ? 'Carregando…' : 'Carregar mais 50'}</button>
  {/if}
</section>

<style>
  .act-panel { margin-top: 1rem; }
  .act-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 0.5rem; }
  .act-head h3 { margin: 0; font-size: 1rem; }
  .act-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
  .act-check { display: inline-flex; align-items: center; gap: 0.4rem; min-height: 44px; font-size: 0.85rem; }
  .act-btn { display: inline-flex; align-items: center; min-height: 44px; padding: 0.5rem 0.9rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.2); background: rgba(255,255,255,0.06); color: inherit; cursor: pointer; text-decoration: none; }
  .act-btn:disabled { opacity: 0.6; cursor: progress; }
  .act-link { background: none; border: 0; color: #93c5fd; text-decoration: underline; cursor: pointer; min-height: 44px; }
  .act-more { margin-top: 0.75rem; }
  .act-summary { margin: 0.6rem 0; line-height: 1.6; }
  .act-count { margin-left: 0.5rem; color: #a1a1aa; }
  .act-alert { color: #fca5a5; background: rgba(239,68,68,0.08); border: 1px solid rgba(239,68,68,0.3); border-radius: 8px; padding: 0.5rem 0.75rem; display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
  .act-muted { color: #a1a1aa; font-size: 0.85rem; }
  .act-filters { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(200px, 100%), 1fr)); gap: 0.6rem; margin: 0.75rem 0 0.25rem; }
  .act-filters label { display: flex; flex-direction: column; gap: 0.25rem; font-size: 0.8rem; color: #a1a1aa; }
  .act-filters select, .act-filters input { min-height: 44px; padding: 0 0.6rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.18); background: #111; color: #f4f4f5; font-size: 1rem; }
  .act-list { list-style: none; padding: 0; margin: 0.5rem 0 0; display: flex; flex-direction: column; gap: 0.4rem; }
  .act-item { border: 1px solid rgba(255,255,255,0.08); border-radius: 10px; padding: 0.5rem 0.8rem; min-width: 0; }
  .act-item summary { cursor: pointer; display: flex; flex-wrap: wrap; align-items: center; gap: 0.3rem 0.6rem; min-height: 44px; }
  .act-item time { font-variant-numeric: tabular-nums; color: #d4d4d8; font-size: 0.85rem; }
  .act-title { font-weight: 600; overflow-wrap: anywhere; }
  .act-meta { color: #a1a1aa; font-size: 0.8rem; }
  .act-reason { font-family: monospace; font-size: 0.75rem; color: #fca5a5; overflow-wrap: anywhere; }
  .act-tag { font-size: 0.72rem; padding: 0.15rem 0.5rem; border-radius: 999px; background: rgba(255,255,255,0.08); }
  .st-sucesso { color: #86efac; } .act-tag.st-sucesso { background: rgba(34,197,94,0.15); }
  .st-pendente, .st-retry { color: #fcd34d; } .act-tag.st-pendente, .act-tag.st-retry { background: rgba(245,158,11,0.15); }
  .st-erro { color: #fca5a5; } .act-tag.st-erro { background: rgba(239,68,68,0.15); }
  .st-executando { color: #93c5fd; } .act-tag.st-executando { background: rgba(59,130,246,0.15); }
  .act-dl { display: grid; grid-template-columns: max-content 1fr; gap: 0.3rem 0.8rem; margin: 0.6rem 0; font-size: 0.85rem; }
  .act-dl dt { color: #a1a1aa; }
  .act-dl dd { margin: 0; overflow-wrap: anywhere; min-width: 0; }
  .act-dl a { color: #93c5fd; }
  .act-pages { margin: 0.3rem 0 0; padding-left: 1.2rem; max-height: 16rem; overflow: auto; }
  @media (max-width: 480px) {
    .act-dl { grid-template-columns: 1fr; }
    .act-dl dt { margin-top: 0.3rem; }
  }
</style>
