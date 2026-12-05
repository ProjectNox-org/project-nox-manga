<script lang="ts">
  import { enhance } from '$app/forms';
  import {
    SOURCE_STATE_LABELS,
    classifySourceError,
    cooldownDeadline,
    errorHostMismatch,
    sourceState,
    type SourceState
  } from '$lib/importer-sources';

  let data = $state<any>(null);
  let error = $state('');
  let loading = $state(false);
  let notice = $state<{ ok: boolean; text: string } | null>(null);
  let filterState = $state<'all' | 'operational' | SourceState>('all');
  let filterName = $state('');
  let filterRate = $state<'all' | 'low' | 'mid' | 'high'>('all');
  let now = $state(Date.now());

  async function load(force = false) {
    loading = true;
    error = '';
    try {
      const res = await fetch(`/api/internal/importer/fontes${force ? '?atualizar=1' : ''}`);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) error = body.error || `Falha ao carregar as fontes (HTTP ${res.status}).`;
      else data = body;
      now = Date.now();
    } catch {
      error = 'Sem conexão com o servidor. Tente novamente.';
    } finally {
      loading = false;
    }
  }
  $effect(() => {
    load();
  });

  const rows = $derived(
    ((data?.sources ?? []) as any[]).map((s) => {
      const state = sourceState(s, now);
      const deadline = cooldownDeadline(s);
      return {
        ...s,
        state,
        deadline,
        waiting: s.enabled === true && deadline != null && deadline > now,
        err: classifySourceError(s.last_error),
        otherHost: errorHostMismatch(s.base_url, s.last_error)
      };
    })
  );
  const counts = $derived(
    rows.reduce(
      (acc: Record<string, number>, r) => ((acc[r.state] = (acc[r.state] || 0) + 1), acc),
      {} as Record<string, number>
    )
  );
  const operationalCount = $derived((counts.healthy || 0) + (counts.degraded || 0));
  const enabledCount = $derived(rows.filter((r) => r.enabled === true).length);
  const rateBand = (r: number) => (r <= 1 ? 'low' : r <= 2 ? 'mid' : 'high');
  const fold = (t: string) => t.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const visible = $derived(
    rows.filter(
      (r) =>
        (filterState === 'all' ||
          (filterState === 'operational' ? r.state === 'healthy' || r.state === 'degraded' : r.state === filterState)) &&
        (filterRate === 'all' || rateBand(Number(r.rate_limit_per_second)) === filterRate) &&
        (!filterName.trim() || fold(`${r.name} ${r.id} ${r.base_url || ''}`).includes(fold(filterName.trim())))
    )
  );
  // newest health write across sources: when the Importer stops, every state shown is as old as this
  const healthAgeMin = $derived.by(() => {
    const times = rows.map((r) => (r.health_updated_at ? Date.parse(r.health_updated_at) : NaN)).filter((t) => !Number.isNaN(t));
    return times.length ? Math.round((now - Math.max(...times)) / 60000) : null;
  });
  const when = (v: string | null) => (v ? new Date(v).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'medium' }) : '—');
  const ago = (v: string | null) => {
    if (!v) return 'nunca';
    const m = Math.round((now - Date.parse(v)) / 60000);
    return m < 1 ? 'agora' : m < 60 ? `há ${m} min` : m < 2880 ? `há ${Math.round(m / 60)} h` : `há ${Math.round(m / 1440)} dias`;
  };
</script>

<section class="src-panel" aria-label="Fontes do Importer">
  <div class="src-head">
    <h3>Fontes do Importer</h3>
    <button type="button" class="src-btn" onclick={() => load(true)} disabled={loading}>
      {loading ? 'Atualizando…' : 'Atualizar fontes'}
    </button>
  </div>

  {#if error}
    <p class="src-alert" role="alert">{error}{#if data} Exibindo dados de {when(data.computedAt)}.{/if}</p>
  {/if}
  {#if notice}
    <p class={notice.ok ? 'src-ok' : 'src-alert'} role="status">{notice.text}</p>
  {/if}

  {#if data}
    <p class="src-summary">
      <strong>{operationalCount}</strong> operacionais de <strong>{enabledCount}</strong> habilitadas ·
      {#each Object.entries(SOURCE_STATE_LABELS) as [key, label] (key)}
        {#if counts[key]}<span class="src-count">{counts[key]} {label.toLowerCase()}</span>{/if}
      {/each}
      · {rows.length} cadastradas · dados de {when(data.computedAt)}
    </p>
    {#if healthAgeMin != null && healthAgeMin > 30}
      <p class="src-alert" role="alert">
        A saúde das fontes foi gravada pela última vez {ago(new Date(now - healthAgeMin * 60000).toISOString())}: o Importer
        não está atualizando, então os estados abaixo podem não refletir a situação atual.
      </p>
    {/if}
    {#if data.unassigned?.blocked || data.unassigned?.retry}
      <p class="src-muted">
        {Number(data.unassigned.blocked).toLocaleString('pt-BR')} tarefas bloqueadas e
        {Number(data.unassigned.retry).toLocaleString('pt-BR')} aguardando nova tentativa não têm fonte fixa (o Importer escolhe a fonte na
        execução) e não entram nas contagens por fonte.
      </p>
    {/if}

    <div class="src-filters">
      <label>
        Estado
        <select bind:value={filterState}>
          <option value="all">Todos ({rows.length})</option>
          <option value="operational">Operacionais ({operationalCount})</option>
          {#each Object.entries(SOURCE_STATE_LABELS) as [key, label] (key)}
            <option value={key}>{label} ({counts[key] || 0})</option>
          {/each}
        </select>
      </label>
      <label>
        Nome, ID ou domínio
        <input type="search" bind:value={filterName} placeholder="ex.: manhastro" autocomplete="off" />
      </label>
      <label>
        Capacidade
        <select bind:value={filterRate}>
          <option value="all">Qualquer taxa</option>
          <option value="low">Até 1 req/s</option>
          <option value="mid">Mais de 1 até 2 req/s</option>
          <option value="high">Mais de 2 req/s</option>
        </select>
      </label>
    </div>
    <p class="src-muted" aria-live="polite">{visible.length} de {rows.length} fontes</p>

    {#if visible.length === 0}
      <p class="src-muted">Nenhuma fonte com esses filtros.</p>
    {/if}
    <ul class="src-list">
      {#each visible as s (s.id)}
        <li class="src-card state-{s.state}">
          <details>
            <summary>
              <span class="src-name">{s.name}</span>
              <span class="src-tag state-{s.state}">{SOURCE_STATE_LABELS[s.state as SourceState]}</span>
              {#if s.err && s.state !== 'healthy'}<span class="src-tag err">{s.err.label}</span>{/if}
              <span class="src-meta">{s.chapters_7d.toLocaleString('pt-BR')} cap. em 7 dias · {Number(s.rate_limit_per_second)} req/s</span>
            </summary>
            <dl class="src-dl">
              <dt>ID interno</dt><dd><code>{s.id}</code></dd>
              <dt>Endereço</dt><dd>{s.base_url || '—'}</dd>
              <dt>Estado no Importer</dt><dd>{s.status}{s.health_state ? ` · saúde ${s.health_state}` : ' · sem medição de saúde'}</dd>
              {#if !s.enabled}
                <dt>Desativada</dt><dd>{s.retirement_reason || s.blocked_reason || 'sem motivo registrado'}</dd>
              {:else if s.blocked_reason}
                <dt>Motivo do bloqueio</dt><dd>{s.blocked_reason}</dd>
              {/if}
              <dt>Falhas seguidas</dt><dd>{s.consecutive_failures ?? '—'}</dd>
              <dt>Último erro</dt>
              <dd>
                {#if s.last_error}{s.err?.label}: <span class="src-err">{s.last_error}</span>{:else}nenhum registrado{/if}
                {#if s.otherHost}
                  <br /><strong class="src-warn">O último erro aponta para outro domínio ({s.otherHost}): a fonte pode ter mudado de endereço.</strong>
                {/if}
              </dd>
              <dt>Espera (cooldown)</dt>
              <dd>
                {#if s.waiting}até {when(new Date(s.deadline).toISOString())}
                {:else if s.status === 'COOLDOWN'}prazo vencido em {when(s.deadline ? new Date(s.deadline).toISOString() : null)}: liberada para novo teste no próximo ciclo
                {:else}sem espera{/if}
              </dd>
              <dt>Último capítulo importado</dt><dd>{s.last_chapter_at ? `${when(s.last_chapter_at)} (${ago(s.last_chapter_at)})` : 'nenhum nos últimos 7 dias'}</dd>
              <dt>Último teste de saúde</dt><dd>{when(s.last_health_check_at)}</dd>
              <dt>Saúde gravada em</dt><dd>{when(s.health_updated_at)}</dd>
              <dt>Em execução agora</dt><dd>{s.running} tarefa(s) em {s.workers} worker(s)</dd>
              <dt>Tarefas da fonte</dt><dd>{s.blocked.toLocaleString('pt-BR')} bloqueadas · {s.retry.toLocaleString('pt-BR')} aguardando nova tentativa</dd>
              <dt>Captura</dt><dd>capítulos {s.chapter_ingestion_enabled === false ? 'desligada' : 'ligada'} · descoberta de obras {s.catalog_discovery_enabled === false ? 'desligada' : 'ligada'} · ciclo {s.sync_interval_minutes} min</dd>
              <dt>Cadastro alterado em</dt><dd>{when(s.updated_at)}</dd>
            </dl>
            {#if s.waiting}
              <form
                method="POST"
                action="?/retrySource"
                use:enhance={({ cancel }) => {
                  if (!confirm(`Encerrar a espera de ${s.name} agora? O Importer volta a testá-la no próximo ciclo.`)) return cancel();
                  return async ({ result }) => {
                    const r: any = result;
                    notice = r.type === 'success'
                      ? { ok: true, text: r.data?.message || 'Espera encerrada.' }
                      : { ok: false, text: r.data?.error || 'Não foi possível encerrar a espera.' };
                    await load(true);
                  };
                }}
              >
                <input type="hidden" name="source" value={s.id} />
                <button type="submit" class="src-btn">Tentar esta fonte agora</button>
              </form>
            {/if}
          </details>
        </li>
      {/each}
    </ul>
  {:else if loading}
    <p class="src-muted">Carregando fontes…</p>
  {/if}
</section>

<style>
  .src-panel { margin-top: 1rem; }
  .src-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 0.5rem; }
  .src-head h3 { margin: 0; font-size: 1rem; }
  .src-btn { min-height: 44px; padding: 0.5rem 0.9rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.2); background: rgba(255,255,255,0.06); color: inherit; cursor: pointer; }
  .src-btn:disabled { opacity: 0.6; cursor: progress; }
  .src-summary { margin: 0.6rem 0; line-height: 1.6; }
  .src-count { margin-right: 0.5rem; color: #a1a1aa; }
  .src-alert { color: #fca5a5; background: rgba(239,68,68,0.08); border: 1px solid rgba(239,68,68,0.3); border-radius: 8px; padding: 0.5rem 0.75rem; }
  .src-ok { color: #86efac; background: rgba(34,197,94,0.08); border: 1px solid rgba(34,197,94,0.3); border-radius: 8px; padding: 0.5rem 0.75rem; }
  .src-muted { color: #a1a1aa; font-size: 0.85rem; }
  .src-filters { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(220px, 100%), 1fr)); gap: 0.6rem; margin: 0.75rem 0 0.25rem; }
  .src-filters label { display: flex; flex-direction: column; gap: 0.25rem; font-size: 0.8rem; color: #a1a1aa; }
  .src-filters select, .src-filters input { min-height: 44px; padding: 0 0.6rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.18); background: #111; color: #f4f4f5; font-size: 1rem; }
  .src-list { list-style: none; padding: 0; margin: 0.5rem 0 0; display: flex; flex-direction: column; gap: 0.5rem; }
  .src-card { border: 1px solid rgba(255,255,255,0.08); border-radius: 10px; padding: 0.6rem 0.8rem; min-width: 0; }
  .src-card summary { cursor: pointer; display: flex; flex-wrap: wrap; align-items: center; gap: 0.4rem 0.6rem; min-height: 44px; }
  .src-name { font-weight: 600; }
  .src-meta { color: #a1a1aa; font-size: 0.8rem; margin-left: auto; }
  .src-tag { font-size: 0.72rem; padding: 0.15rem 0.5rem; border-radius: 999px; background: rgba(255,255,255,0.08); }
  .src-tag.state-healthy { background: rgba(34,197,94,0.15); color: #86efac; }
  .src-tag.state-degraded, .src-tag.state-rateLimited, .src-tag.state-cooldown { background: rgba(245,158,11,0.15); color: #fcd34d; }
  .src-tag.state-broken, .src-tag.state-blocked, .src-tag.err { background: rgba(239,68,68,0.15); color: #fca5a5; }
  .src-dl { display: grid; grid-template-columns: max-content 1fr; gap: 0.3rem 0.8rem; margin: 0.6rem 0; font-size: 0.85rem; }
  .src-dl dt { color: #a1a1aa; }
  .src-dl dd { margin: 0; overflow-wrap: anywhere; }
  .src-err { font-family: monospace; font-size: 0.8rem; }
  .src-warn { color: #fcd34d; }
  @media (max-width: 480px) {
    .src-dl { grid-template-columns: 1fr; }
    .src-dl dt { margin-top: 0.3rem; }
    .src-meta { margin-left: 0; width: 100%; }
  }
</style>
