<script lang="ts">
  import { enhance } from '$app/forms';
  import { TASK_TYPE_LABELS } from '$lib/importer-activity';
  import { adminWorkHref } from '$lib/admin-urls';
  import {
    ERROR_CATEGORY_LABELS,
    errorLifecycleCategory,
    humanizeImporterError,
    type ErrorLifecycleCategory
  } from '$lib/importer-errors';

  const KIND_LABELS: Record<string, string> = {
    transitorio: 'Em recuperação automática',
    permanente: 'Erro ativo / bloqueado',
    limite: 'Limite da fonte (429)'
  };

  let { onErrorsMutated }: { onErrorsMutated?: (summary: { total: number; blocked: number; retry: number }) => void } = $props();
  let filters = $state({ estado: '', tipo: '', fonte: '', padrao: '' });
  let data = $state<any>(null);
  let items = $state<any[]>([]);
  let next = $state<string | null>(null);
  let error = $state('');
  let loading = $state(false);
  let notice = $state<{ ok: boolean; text: string } | null>(null);
  let busyId = $state('');
  let recoveryRun = $state<any>(null);
  let recoveryBusy = $state(false);
  let listHeadingEl = $state<HTMLElement | null>(null);
  let scrollOnNextLoad = false;

  async function refreshRecoveryStatus() {
    try {
      const res = await fetch('/api/admin/importer/recuperar');
      const body = await res.json().catch(() => ({}));
      if (res.ok && 'run' in body) {
        recoveryRun = body.run;
      }
    } catch { /* ignore status poll failures */ }
  }

  async function runAutoRecovery(contextual = false) {
    if (recoveryBusy) return;
    recoveryBusy = true;
    notice = null;
    try {
      const payload = contextual
        ? {
            source: filters.fonte || null,
            pattern: filters.padrao || null,
            estado: filters.estado || null,
            tipo: filters.tipo || null,
          }
        : {};
      const res = await fetch('/api/admin/importer/recuperar', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        notice = { ok: false, text: body.error || 'Não foi possível iniciar a recuperação automática.' };
        return;
      }
      recoveryRun = body.run || recoveryRun;
      if (body.alreadyRunning) {
        notice = { ok: true, text: 'Já existe uma recuperação global contínua em andamento — acompanhe o funil real abaixo.' };
      } else {
        const dispatched = Number(body.run?.dispatched_count || 0);
        const closed = Number(body.run?.closed_resolved_count || 0);
        notice = {
          ok: true,
          text: contextual
            ? `Lote do filtro encaminhado para reprocessamento: ${dispatched} tarefa(s) na fila e ${closed} obsoleto(s) encerrado(s).`
            : `Recuperação contínua iniciada em segundo plano (${dispatched} tarefa(s) no 1º lote, ${closed} encerrado(s)); acompanhe o progresso real no funil.`,
        };
      }
      await load();
    } catch {
      notice = { ok: false, text: 'Sem conexão ao iniciar recuperação. Nada foi perdido.' };
    } finally {
      recoveryBusy = false;
    }
  }

  $effect(() => {
    refreshRecoveryStatus();
  });

  $effect(() => {
    if (!recoveryRun || (recoveryRun.status !== 'RUNNING' && recoveryRun.status !== 'DISPATCHED')) return;
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void refreshRecoveryStatus();
    }, 8000);
    return () => clearInterval(timer);
  });

  const hasContextFilter = $derived(Boolean(filters.fonte || filters.padrao || filters.estado || filters.tipo));

  const query = (cursor?: string | null) =>
    [...Object.entries(filters), ['depois', cursor || '']]
      .filter(([, v]) => v)
      .map(([k, v]) => `${k}=${encodeURIComponent(v as string)}`)
      .join('&');

  async function load(more = false) {
    loading = true;
    error = '';
    try {
      const res = await fetch(`/api/admin/importer/erros?${query(more ? next : null)}`);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        error = body.error || `Falha ao carregar os erros (HTTP ${res.status}).`;
        return;
      }
      data = body;
      items = more ? [...items, ...body.items] : body.items;
      next = body.next;
      if (onErrorsMutated && !filters.estado && !filters.tipo && !filters.fonte && !filters.padrao && body.totals) {
        onErrorsMutated({
          total: Number(body.totals.total || 0),
          blocked: Number(body.totals.blocked || 0),
          retry: Number(body.totals.retry || 0),
        });
      }
      if (scrollOnNextLoad && !more) {
        scrollOnNextLoad = false;
        requestAnimationFrame(() => listHeadingEl?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }));
      }
    } catch {
      error = 'Sem conexão com o servidor. Nada foi alterado; tente novamente.';
    } finally {
      loading = false;
    }
  }

  function pickPattern(pattern: string) {
    const nextPattern = filters.padrao === pattern ? '' : pattern;
    scrollOnNextLoad = Boolean(nextPattern);
    filters.padrao = nextPattern;
  }

  const formatDomain = (url: string | null | undefined) => {
    if (!url) return '';
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
  };

  $effect(() => {
    void [filters.estado, filters.tipo, filters.fonte, filters.padrao];
    load();
  });

  const when = (v: string | null) =>
    v ? new Date(v).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'medium' }) : '—';
  const n = (v: unknown) => Number(v || 0).toLocaleString('pt-BR');

  // shared result handler for both retry forms: message, then a fresh list (the retried tasks leave it)
  const after = (key: string) => () => {
    busyId = key;
    notice = null;
    return async ({ result }: any) => {
      busyId = '';
      if (result.type === 'success') notice = { ok: true, text: result.data?.message || 'Feito.' };
      else if (result.type === 'failure') notice = { ok: false, text: result.data?.error || 'Não foi possível reenviar.' };
      else notice = { ok: false, text: 'Sem conexão com o servidor. Nada foi alterado; tente novamente.' };
      await load();
    };
  };
</script>

<section class="err-panel" aria-label="Erros do Importer">
  <div class="err-head">
    <h3>Central de Diagnóstico e Recuperação Automática</h3>
    <div class="err-head-actions">
      <button type="button" class="err-btn err-btn-primary" onclick={() => runAutoRecovery(false)} disabled={recoveryBusy || loading}>
        {recoveryBusy ? 'Reavaliando…' : 'Recuperar erros automaticamente'}
      </button>
      {#if hasContextFilter}
        <button type="button" class="err-btn" onclick={() => runAutoRecovery(true)} disabled={recoveryBusy || loading}>
          Recuperar filtro atual
        </button>
      {/if}
      <button type="button" class="err-btn" onclick={() => load()} disabled={loading}>{loading ? 'Atualizando…' : 'Atualizar erros'}</button>
    </div>
  </div>

  {#if recoveryRun}
    <div class="err-recovery-card" role="status">
      <div class="err-recovery-top">
        <strong>
          {#if recoveryRun.status === 'RUNNING'}
            Reavaliação em execução…
          {:else if recoveryRun.status === 'DISPATCHED'}
            Reavaliação concluída · Importações em processamento ({n(recoveryRun.in_processing_count)} restante(s))
          {:else if recoveryRun.status === 'COMPLETED'}
            Recuperação finalizada
          {:else}
            Recuperação ({recoveryRun.status})
          {/if}
        </strong>
        <span class="err-muted">Última execução: {when(recoveryRun.created_at)}</span>
      </div>
      <p class="err-recovery-metrics">
        <span><strong>{n(recoveryRun.analyzed_count)}</strong> analisados</span> ·
        <span><strong>{n(recoveryRun.eligible_count)}</strong> elegíveis</span> ·
        <span><strong>{n(recoveryRun.dispatched_count)}</strong> despachados</span> ·
        <span><strong>{n(recoveryRun.executed_count)}</strong> executados</span> ·
        {#if recoveryRun.continuous}
          <span><strong>{n(recoveryRun.batches_dispatched || 1)}</strong> lote(s)</span> ·
        {/if}
        <span><strong>{n(recoveryRun.in_processing_count)}</strong> em processamento</span> ·
        {#if (recoveryRun.retrying_count || 0) > 0}
          <span><strong>{n(recoveryRun.retrying_count)}</strong> em nova tentativa</span> ·
        {/if}
        <span><strong>{n(recoveryRun.completed_recovered_count)}</strong> publicados / recuperados</span> ·
        <span><strong>{n(recoveryRun.closed_resolved_count)}</strong> obsoletos encerrados</span> ·
        {#if (recoveryRun.recurring_blocked_count || 0) > 0}
          <span><strong>{n(recoveryRun.recurring_blocked_count)}</strong> reincidentes bloqueados</span> ·
        {/if}
        <span><strong>{n(recoveryRun.new_routes_discovered)}</strong> novas rotas descobertas</span> ·
        <span><strong>{n(recoveryRun.human_review_count)}</strong> revisão de vínculo</span> ·
        <span><strong>{n(recoveryRun.temporary_external_count ?? recoveryRun.external_blocked_count)}</strong> impedimento externo/editorial</span>
      </p>
    </div>
  {/if}

  {#if notice}<p class={notice.ok ? 'err-ok' : 'err-alert'} role="status">{notice.text}</p>{/if}
  {#if error}
    <p class="err-alert" role="alert">{error}
      <button type="button" class="err-link" onclick={() => load()}>Tentar novamente</button></p>
  {/if}

  {#if data}
    <p class="err-summary">
      <strong>{n(data.totals?.total)}</strong> erros no filtro ·
      {n(data.totals?.blocked)} bloqueados · {n(data.totals?.retry)} aguardando nova tentativa ·
      {n(data.totals?.limite)} por limite de requisições · {n(data.totals?.unsafe)} exigem correção manual ·
      dados de {when(data.computedAt)}
    </p>
    {#if data.resolved || data.recovery_in_flight}
      <p class="err-muted">
        {#if data.resolved}{n(data.resolved)} erros já resolvidos (capítulo publicado) não aparecem na lista.{/if}
        {#if data.resolved && data.recovery_in_flight} · {/if}
        {#if data.recovery_in_flight}<strong>{n(data.recovery_in_flight)}</strong> tarefa(s) de recuperação estão ativamente na fila para execução (fora dos bloqueados).{/if}
      </p>
    {/if}

    <div class="err-filters">
      <label>Estado
        <select bind:value={filters.estado}>
          <option value="">Todos</option>
          <option value="BLOCKED">Bloqueados</option>
          <option value="RETRY_WAIT">Aguardando nova tentativa</option>
        </select>
      </label>
      <label>Tipo
        <select bind:value={filters.tipo}>
          <option value="">Todos</option>
          {#each Object.entries(KIND_LABELS) as [k, label] (k)}<option value={k}>{label}</option>{/each}
        </select>
      </label>
      <label>Fonte
        <select bind:value={filters.fonte}>
          <option value="">Todas</option>
          {#each data.sources as s (s.source)}
            {#if s.source !== '(sem fonte fixa)'}<option value={s.source}>{s.source} ({n(s.n)})</option>{/if}
          {/each}
        </select>
      </label>
    </div>

    <h4 class="err-sub">Padrões de erro {#if filters.padrao}<button type="button" class="err-link" onclick={() => (filters.padrao = '')}>mostrar todos os padrões</button>{/if}</h4>
    <ul class="err-groups">
      {#each data.groups as g (g.pattern + g.kind)}
        <li>
          <button type="button" class="err-group" class:active={filters.padrao === g.pattern} aria-pressed={filters.padrao === g.pattern}
            onclick={() => pickPattern(g.pattern)}>
            <span class="err-count">{n(g.n)}</span>
            <span class="err-pattern">{g.pattern}</span>
            <span class="err-tag kind-{g.kind}">{KIND_LABELS[g.kind]}</span>
            {#if g.sources}<span class="err-muted">{g.sources} fonte(s)</span>{/if}
          </button>
        </li>
      {/each}
    </ul>

    <form method="POST" action="?/retryErrors&tab=erros" class="err-bulk"
      use:enhance={({ cancel }) => {
        if (!confirm(`Reenviar até 100 erros deste filtro (${n(data.totals?.total)} no total)? Os que não podem ser reenviados são ignorados.`)) return cancel();
        return after('bulk')();
      }}>
      {#each Object.entries(filters) as [k, v] (k)}<input type="hidden" name={k} value={v} />{/each}
      <button type="submit" class="err-btn" disabled={busyId !== '' || !data.totals?.total}>
        {busyId === 'bulk' ? 'Reenviando…' : 'Reenviar todos do filtro (até 100 por vez)'}
      </button>
    </form>

    <div class="err-list-head" bind:this={listHeadingEl}>
      <h4 class="err-sub" style="margin:0;">Ocorrências ({n(data.totals?.total)})</h4>
      {#if filters.padrao}
        <span class="err-chip">
          Filtro: <code>{filters.padrao}</code>
          <button type="button" class="err-link" onclick={() => (filters.padrao = '')}>Limpar padrão</button>
        </span>
      {/if}
    </div>

    {#if items.length === 0}<p class="err-muted">Nenhum erro com esses filtros.</p>{/if}
    <ul class="err-list">
      {#each items as t (t.id)}
        {@const human = humanizeImporterError(t.reason)}
        {@const cat = errorLifecycleCategory(t) as ErrorLifecycleCategory}
        <li class="err-card">
          <details>
            <summary>
              <span class="err-title">{t.work_title || 'Obra não vinculada'}{t.chapter_number ? ` · cap. ${t.chapter_number}` : ''}</span>
              <span class="err-tag cat-{cat}">{ERROR_CATEGORY_LABELS[cat]}</span>
              <span class="err-muted">
                {human.title} · {t.source_name || t.source || 'sem fonte fixa'}{#if formatDomain(t.source_home)} ({formatDomain(t.source_home)}){/if}
                · {when(t.updated_at)}
              </span>
            </summary>
            <p class="err-human-box">
              <strong>O que aconteceu:</strong> {human.summary}<br />
              <strong>O que o Importer faz / próximo passo:</strong> {human.suggestion}
              {#if t.state !== 'BLOCKED' && t.next_run_at}
                <br /><strong>Próxima tentativa automática:</strong> {when(t.rate_limited_until || t.source_waiting_until || t.next_run_at)}
              {/if}
            </p>
            <div class="err-links">
              {#if t.work_id || t.work_slug}<a class="err-link" href={adminWorkHref({ id: t.work_id, slug: t.work_slug })}>Abrir obra no Admin</a>{/if}
              {#if t.work_slug}<a class="err-link" href={`/obra/${t.work_slug}`} target="_blank" rel="noopener noreferrer">Ver no Nox</a>{/if}
              {#if t.source_home}<a class="err-link" href={t.source_home} target="_blank" rel="noopener noreferrer">Abrir site da fonte</a>{/if}
            </div>
            <details class="err-tech">
              <summary>Detalhes técnicos (código e ID)</summary>
              <dl class="err-dl">
                <dt>Tarefa</dt><dd><code>{t.id}</code> · {TASK_TYPE_LABELS[t.task_type] || t.task_type}</dd>
                <dt>Estado</dt><dd>{t.state === 'BLOCKED' ? 'Bloqueada' : 'Aguardando nova tentativa'}</dd>
                <dt>Tentativas</dt><dd>{t.attempts} de {t.max_attempts}</dd>
                {#if t.cooling_sources?.length}<dt>Fontes em pausa</dt><dd>{t.cooling_sources.join(', ')}</dd>{/if}
                <dt>Último erro</dt><dd class="err-reason">{t.reason || 'sem motivo registrado'}</dd>
                <dt>Padrão</dt><dd>{t.pattern}</dd>
                <dt>Próxima tentativa</dt><dd>{t.state === 'BLOCKED' ? 'nenhuma (bloqueada)' : when(t.next_run_at)}</dd>
                {#if t.source_waiting_until}<dt>Fonte em espera até</dt><dd>{when(t.source_waiting_until)}</dd>{/if}
                <dt>Criada em</dt><dd>{when(t.created_at)}</dd>
              </dl>
            </details>
            {#if t.blocker}
              <p class="err-muted" role="note">Não pode ser reenviada agora: {t.blocker}</p>
            {:else}
              <form method="POST" action="?/retryTask&tab=erros" use:enhance={after(t.id)}>
                <input type="hidden" name="task_id" value={t.id} />
                <button type="submit" class="err-btn" disabled={busyId !== ''}>
                  {busyId === t.id ? 'Reenviando…' : t.state === 'BLOCKED' ? 'Desbloquear e tentar agora' : 'Tentar agora'}
                </button>
              </form>
            {/if}
          </details>
        </li>
      {/each}
    </ul>
    {#if next}
      <button type="button" class="err-btn" onclick={() => load(true)} disabled={loading}>{loading ? 'Carregando…' : 'Carregar mais 50'}</button>
    {/if}
  {:else if loading}
    <p class="err-muted">Carregando erros…</p>
  {/if}
</section>

<style>
  .err-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 0.5rem; }
  .err-head-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
  .err-btn-primary { border-color: rgba(212,175,55,0.55); background: rgba(212,175,55,0.16); color: #fde68a; font-weight: 600; }
  .err-recovery-card { margin: 0.75rem 0; padding: 0.65rem 0.85rem; border-radius: 10px; border: 1px solid rgba(56,189,248,0.28); background: rgba(56,189,248,0.07); }
  .err-recovery-top { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 0.4rem; margin-bottom: 0.3rem; }
  .err-recovery-metrics { margin: 0; font-size: 0.85rem; line-height: 1.5; }
  .err-human-box { margin: 0.5rem 0; padding: 0.55rem 0.7rem; border-radius: 8px; background: rgba(255,255,255,0.03); border: 1px solid rgba(255,255,255,0.08); font-size: 0.86rem; line-height: 1.5; }
  .cat-active { background: rgba(239,68,68,0.15); color: #fca5a5; }
  .cat-auto_recovering { background: rgba(56,189,248,0.15); color: #7dd3fc; }
  .cat-waiting_conditions { background: rgba(245,158,11,0.15); color: #fcd34d; }
  .cat-external_blocked { background: rgba(161,161,170,0.18); color: #d4d4d8; }
  .cat-human_action { background: rgba(168,85,247,0.18); color: #e9d5ff; }
  .err-head h3 { margin: 0; font-size: 1rem; }
  .err-sub { margin: 1rem 0 0.4rem; font-size: 0.9rem; }
  .err-btn { min-height: 44px; padding: 0.5rem 0.9rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.2); background: rgba(255,255,255,0.06); color: inherit; cursor: pointer; }
  .err-btn:disabled { opacity: 0.6; cursor: progress; }
  .err-link { background: none; border: 0; color: #93c5fd; text-decoration: underline; cursor: pointer; min-height: 44px; padding: 0 0.3rem; }
  .err-summary { margin: 0.6rem 0; line-height: 1.6; }
  .err-muted { color: #a1a1aa; font-size: 0.85rem; }
  .err-alert { color: #fca5a5; background: rgba(239,68,68,0.08); border: 1px solid rgba(239,68,68,0.3); border-radius: 8px; padding: 0.5rem 0.75rem; }
  .err-ok { color: #86efac; background: rgba(34,197,94,0.08); border: 1px solid rgba(34,197,94,0.3); border-radius: 8px; padding: 0.5rem 0.75rem; }
  .err-filters { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(200px, 100%), 1fr)); gap: 0.6rem; }
  .err-filters label { display: flex; flex-direction: column; gap: 0.25rem; font-size: 0.8rem; color: #a1a1aa; }
  .err-filters select { min-height: 44px; padding: 0 0.6rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.18); background: #111; color: #f4f4f5; font-size: 1rem; }
  .err-groups, .err-list { list-style: none; padding: 0; margin: 0.4rem 0; display: flex; flex-direction: column; gap: 0.4rem; }
  .err-group { width: 100%; min-height: 44px; display: flex; flex-wrap: wrap; align-items: center; gap: 0.3rem 0.6rem; text-align: left; padding: 0.4rem 0.7rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.08); background: none; color: inherit; cursor: pointer; }
  .err-group.active { border-color: #d4af37; background: rgba(212,175,55,0.1); }
  .err-count { font-weight: 700; min-width: 3.5rem; }
  .err-pattern { font-family: monospace; font-size: 0.8rem; overflow-wrap: anywhere; flex: 1 1 12rem; }
  .err-tag { font-size: 0.72rem; padding: 0.15rem 0.5rem; border-radius: 999px; }
  .kind-transitorio { background: rgba(245,158,11,0.15); color: #fcd34d; }
  .kind-permanente { background: rgba(239,68,68,0.15); color: #fca5a5; }
  .kind-limite { background: rgba(147,197,253,0.15); color: #93c5fd; }
  .err-bulk { margin: 0.6rem 0; }
  .err-card { border: 1px solid rgba(255,255,255,0.08); border-radius: 10px; padding: 0.5rem 0.8rem; min-width: 0; }
  .err-card summary { cursor: pointer; display: flex; flex-wrap: wrap; align-items: center; gap: 0.3rem 0.6rem; min-height: 44px; }
  .err-title { font-weight: 600; overflow-wrap: anywhere; }
  .err-dl { display: grid; grid-template-columns: max-content 1fr; gap: 0.3rem 0.8rem; margin: 0.6rem 0; font-size: 0.85rem; }
  .err-dl dt { color: #a1a1aa; }
  .err-dl dd { margin: 0; overflow-wrap: anywhere; }
  .err-reason { font-family: monospace; font-size: 0.8rem; white-space: pre-wrap; }
  .err-list-head { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 0.75rem; margin: 0.8rem 0 0.4rem; }
  .err-chip { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 0.3rem; padding: 0.2rem 0.6rem; border-radius: 999px; background: rgba(212,175,55,0.12); border: 1px solid rgba(212,175,55,0.35); font-size: 0.8rem; }
  .err-info { margin: 0.5rem 0; padding: 0.5rem 0.7rem; border-radius: 8px; background: rgba(56,189,248,0.08); border: 1px solid rgba(56,189,248,0.25); color: #bae6fd; font-size: 0.85rem; }
  .err-links { display: flex; flex-wrap: wrap; gap: 0.25rem 0.75rem; margin: 0.3rem 0; }
  .err-tech { margin: 0.4rem 0; }
  .err-tech > summary { cursor: pointer; color: #a1a1aa; font-size: 0.8rem; min-height: 36px; display: inline-flex; align-items: center; }
  @media (max-width: 480px) { .err-dl { grid-template-columns: 1fr; } }
</style>
