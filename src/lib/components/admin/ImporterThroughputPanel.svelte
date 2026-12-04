<script lang="ts">
  import { onMount } from 'svelte';
  import { THROUGHPUT_WINDOWS, PERCENTILE_MIN_SAMPLE, throughputCsv } from '$lib/importer-throughput';

  let { bands }: { bands: { floor: number; source: string } } = $props();

  let janela = $state<keyof typeof THROUGHPUT_WINDOWS>('1h');
  let obra = $state('');
  let data = $state<any>(null);
  let error = $state('');
  let loading = $state(false);
  let selAt = $state<string | null>(null);

  async function load() {
    loading = true;
    try {
      const res = await fetch(`/api/internal/importer/vazao?janela=${janela}${obra ? `&obra=${obra}` : ''}`);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        error = body.error || `Falha ao carregar a vazão (HTTP ${res.status}).`;
        return;
      }
      data = body;
      error = '';
    } catch {
      error = 'Sem conexão com o servidor. Os números abaixo podem estar desatualizados.';
    } finally {
      loading = false;
    }
  }

  $effect(() => {
    void [janela, obra];
    selAt = null;
    load();
  });

  onMount(() => {
    const t = setInterval(() => {
      if (document.visibilityState === 'visible' && !loading) load();
    }, 30_000);
    return () => clearInterval(t);
  });

  const n = (v: number) => Number(v || 0).toLocaleString('pt-BR');
  const rate = (v: number) => Number(v || 0).toLocaleString('pt-BR', { maximumFractionDigits: 2 });
  const hm = (iso: string) => new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  const full = (iso: string | null) =>
    iso ? new Date(iso).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'medium' }) : '—';
  const span = (iso: string) => {
    const end = new Date(Date.parse(iso) + data.stepMinutes * 60_000).toISOString();
    return data.stepMinutes >= 360 ? `${full(iso).slice(0, -3)} – ${hm(end)}` : `${hm(iso)} – ${hm(end)}`;
  };
  const secs = (v: number | null) =>
    v == null ? null : v < 120 ? `${rate(v)} s` : v < 7200 ? `${rate(v / 60)} min` : `${rate(v / 3600)} h`;

  const peak = $derived(Math.max(1, data?.peak || 0));
  // tooltip follows the bucket's time, so a refresh shows the new value of the same bar (or closes if it left the window)
  const sel = $derived(data?.series.find((b: any) => b.at === selAt) ?? null);
  const sumSource = $derived((data?.bySource || []).reduce((a: number, s: any) => a + s.n, 0));
  const sumPriority = $derived((data?.byPriority || []).reduce((a: number, s: any) => a + s.n, 0));

  function exportCsv() {
    const blob = new Blob(['﻿' + throughputCsv(data.series, data.stepMinutes)], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `importer-vazao-${janela}-${data.computedAt.slice(0, 16).replace(':', '')}Z.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  function keyNav(e: KeyboardEvent, i: number) {
    const j = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : -1;
    if (j < 0 || j >= data.series.length) return;
    e.preventDefault();
    selAt = data.series[j].at;
    (document.querySelectorAll('.tp-bar')[j] as HTMLElement | undefined)?.focus();
  }
</script>

<section class="tp" aria-label="Vazão do Importer">
  <div class="tp-head">
    <div>
      <h3>Capítulos publicados pelo Importer</h3>
      <p class="tp-muted">Fonte: capítulos canônicos visíveis no site (tabela chapters, origem importer), cada capítulo contado uma vez.</p>
    </div>
    <div class="tp-actions">
      <label>Janela
        <select bind:value={janela}>
          {#each Object.entries(THROUGHPUT_WINDOWS) as [k, w] (k)}<option value={k}>{w.label}</option>{/each}
        </select>
      </label>
      <button type="button" class="tp-btn" onclick={load} disabled={loading}>{loading ? 'Atualizando…' : 'Atualizar'}</button>
      <button type="button" class="tp-btn" onclick={exportCsv} disabled={!data}>Exportar CSV</button>
    </div>
  </div>

  {#if error}<p class="tp-alert" role="alert">{error} <button type="button" class="tp-link" onclick={load}>Tentar novamente</button></p>{/if}

  {#if data}
    {#if data.status === 'stalled'}
      <p class="tp-alert" role="status">
        <strong>Parado com fila:</strong> nenhum capítulo publicado nos últimos 5 min, com {n(data.readyDue)} capítulos prontos aguardando na fila.
        Última publicação: {full(data.lastPublishedAt)}.
      </p>
    {:else if data.status === 'idle'}
      <p class="tp-info" role="status">
        <strong>Ocioso:</strong> nenhum capítulo publicado nos últimos 5 min e nenhum capítulo pronto na fila. Última publicação: {full(data.lastPublishedAt)}.
      </p>
    {/if}

    {#if obra}
      <p class="tp-info">Mostrando só a obra <strong>{data.byWork[0]?.title ?? 'selecionada'}</strong>.
        <button type="button" class="tp-link" onclick={() => (obra = '')}>Voltar para todas as obras</button></p>
    {/if}

    <dl class="tp-kpis">
      <div><dt>Total na janela</dt><dd>{n(data.published)} <small>capítulos</small></dd></div>
      <div>
        <dt>Média da janela</dt>
        <dd>{rate(data.average)} <small>cap/min</small></dd>
        {#if !obra}
          <dd class={data.average < bands.floor ? 'tp-warn' : 'tp-ok'}>
            {data.average < bands.floor ? 'Abaixo' : 'Dentro ou acima'} do piso de {bands.floor} cap/min ({bands.source})
          </dd>
        {/if}
      </div>
      <div><dt>Pico</dt><dd>{n(data.peak)} <small>capítulos em {data.stepMinutes >= 60 ? `${data.stepMinutes / 60} h` : `${data.stepMinutes} min`}</small></dd></div>
      <div><dt>Últimos 5 min</dt><dd>{n(data.recent5)} <small>capítulos</small></dd></div>
    </dl>

    <div class="tp-chart" role="group" aria-label="Capítulos por intervalo: {data.label}">
      {#each data.series as b, i (b.at)}
        <button type="button" class="tp-bar" class:sel={b.at === selAt}
          aria-label="{span(b.at)}: {b.n} capítulos"
          onmouseenter={() => (selAt = b.at)} onfocus={() => (selAt = b.at)} onclick={() => (selAt = b.at)}
          onkeydown={(e) => keyNav(e, i)}>
          <span class="tp-fill" style="height: {b.n ? Math.max(3, (b.n / peak) * 100) : 0}%"></span>
        </button>
      {/each}
    </div>
    <div class="tp-axis tp-muted"><span>{data.series[0] ? hm(data.series[0].at) : ''}</span><span>agora</span></div>
    <p class="tp-tip" aria-live="polite">
      {#if sel}
        <strong>{span(sel.at)}</strong> · {n(sel.n)} capítulos · {rate(sel.n / data.stepMinutes)} cap/min
      {:else}
        Passe o mouse, toque ou use as setas numa barra para ver o valor.
      {/if}
    </p>
    {#if data.gaps.length}
      <p class="tp-muted">Intervalos sem nenhuma publicação (Importer parado ou reiniciando):
        {#each data.gaps as g, i (g.from)}{i ? '; ' : ''}{full(g.from)} → {hm(g.to)} ({g.minutes} min){/each}</p>
    {/if}
    <p class="tp-muted">{data.label} · calculado em {full(data.computedAt)} · atualiza a cada 30 s com a aba aberta.</p>

    <div class="tp-grid">
      <section>
        <h4>Por fonte</h4>
        <ul class="tp-list">
          {#each data.bySource.slice(0, 15) as s (s.source)}<li><span>{s.source}</span><strong>{n(s.n)}</strong></li>{/each}
        </ul>
        <p class="tp-muted">Soma de todas as {data.bySource.length} fontes: {n(sumSource)} = total {n(data.published)}.</p>
      </section>
      <section>
        <h4>Por prioridade</h4>
        <ul class="tp-list">
          {#each data.byPriority as s (s.label)}<li><span>{s.label}</span><strong>{n(s.n)}</strong></li>{/each}
        </ul>
        <p class="tp-muted">Soma: {n(sumPriority)} = total {n(data.published)}. Prioridade da tarefa que publicou o capítulo.</p>
      </section>
      <section>
        <h4>Por obra</h4>
        <ul class="tp-list">
          {#each data.byWork as w (w.workId)}
            <li><button type="button" class="tp-link" onclick={() => (obra = w.workId)} disabled={obra === w.workId}>{w.title}</button><strong>{n(w.n)}</strong></li>
          {/each}
        </ul>
        {#if !obra}<p class="tp-muted">As 20 obras com mais capítulos na janela; clique para ver só uma.</p>{/if}
      </section>
      <section>
        <h4>Duração por capítulo</h4>
        <p class="tp-muted">Do envio da 1ª página até a conclusão da tarefa. Amostra: {n(data.durations.n)} capítulos{data.durations.matched > data.durations.n ? ` (os mais recentes de ${n(data.durations.matched)})` : ''}.</p>
        <ul class="tp-list">
          {#each [['p50', 'Mediana (p50)'], ['p95', 'p95'], ['p99', 'p99']] as [k, label] (k)}
            <li><span>{label}</span>
              {#if data.durations[k] != null}<strong>{secs(data.durations[k])}</strong>
              {:else}<span class="tp-muted">amostra insuficiente (precisa de {PERCENTILE_MIN_SAMPLE[k as 'p50']}, há {n(data.durations.n)})</span>{/if}
            </li>
          {/each}
        </ul>
      </section>
    </div>
  {:else if loading}
    <p class="tp-muted">Carregando vazão…</p>
  {/if}
</section>

<style>
  .tp { min-width: 0; }
  .tp-head { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 0.75rem; }
  .tp-head h3 { margin: 0; font-size: 1rem; }
  .tp-actions { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 0.5rem; }
  .tp-actions label { display: flex; flex-direction: column; gap: 0.2rem; font-size: 0.8rem; color: #a1a1aa; }
  .tp-actions select { min-height: 44px; padding: 0 0.6rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.18); background: #111; color: #f4f4f5; font-size: 1rem; max-width: 100%; }
  .tp-btn { min-height: 44px; padding: 0.5rem 0.9rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.2); background: rgba(255,255,255,0.06); color: inherit; cursor: pointer; }
  .tp-btn:disabled { opacity: 0.6; }
  .tp-link { background: none; border: 0; color: #93c5fd; text-decoration: underline; cursor: pointer; min-height: 44px; padding: 0 0.2rem; text-align: left; overflow-wrap: anywhere; }
  .tp-link:disabled { color: inherit; text-decoration: none; cursor: default; }
  .tp-muted { color: #a1a1aa; font-size: 0.82rem; }
  .tp-alert { color: #fca5a5; background: rgba(239,68,68,0.08); border: 1px solid rgba(239,68,68,0.3); border-radius: 8px; padding: 0.5rem 0.75rem; }
  .tp-info { color: #bae6fd; background: rgba(56,189,248,0.08); border: 1px solid rgba(56,189,248,0.25); border-radius: 8px; padding: 0.5rem 0.75rem; }
  .tp-kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(150px, 100%), 1fr)); gap: 0.6rem; margin: 0.8rem 0; }
  .tp-kpis div { border: 1px solid rgba(255,255,255,0.08); border-radius: 10px; padding: 0.6rem 0.8rem; }
  .tp-kpis dt { color: #a1a1aa; font-size: 0.78rem; }
  .tp-kpis dd { margin: 0.2rem 0 0; font-size: 1.3rem; font-weight: 700; }
  .tp-kpis dd small { font-size: 0.75rem; font-weight: 400; color: #a1a1aa; }
  .tp-kpis dd.tp-warn, .tp-kpis dd.tp-ok { font-size: 0.78rem; font-weight: 400; }
  .tp-warn { color: #fca5a5; }
  .tp-ok { color: #86efac; }
  .tp-chart { display: flex; align-items: flex-end; gap: 1px; height: 160px; border-bottom: 1px solid rgba(255,255,255,0.15); }
  .tp-bar { flex: 1 1 0; min-width: 0; height: 100%; display: flex; align-items: flex-end; padding: 0; border: 0; background: none; cursor: pointer; }
  .tp-bar:hover, .tp-bar.sel { background: rgba(255,255,255,0.06); }
  .tp-bar:focus-visible { outline: 2px solid #d4af37; outline-offset: -2px; }
  .tp-fill { display: block; width: 100%; background: #d4af37; border-radius: 2px 2px 0 0; }
  .tp-bar.sel .tp-fill { background: #fde68a; }
  .tp-axis { display: flex; justify-content: space-between; }
  .tp-tip { min-height: 1.5em; margin: 0.4rem 0; }
  .tp-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(260px, 100%), 1fr)); gap: 1rem; margin-top: 1rem; }
  .tp-grid h4 { margin: 0 0 0.3rem; font-size: 0.9rem; }
  .tp-list { list-style: none; margin: 0; padding: 0; }
  .tp-list li { display: flex; justify-content: space-between; align-items: center; gap: 0.6rem; padding: 0.2rem 0; border-bottom: 1px solid rgba(255,255,255,0.05); min-width: 0; }
  .tp-list li > span:first-child { overflow-wrap: anywhere; }
</style>
