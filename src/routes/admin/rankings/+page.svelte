<script lang="ts">
  import {
    Trophy,
    Calendar,
    Clock,
    Users,
    ShieldCheck,
    AlertTriangle,
    RotateCcw,
    X,
    Sparkles,
    CheckCircle2,
    Lock
  } from '@lucide/svelte';
  import { invalidateAll, goto } from '$app/navigation';

  let { data } = $props();

  let showResetModal = $state(false);
  let confirmationInput = $state('');
  let isResetting = $state(false);
  let statusNotice = $state<{ type: 'success' | 'error'; message: string } | null>(null);

  // Time calculations
  let seasonEndTime = $derived(data.season?.ends_at ? new Date(data.season.ends_at).getTime() : Date.now());
  let daysLeft = $derived(Math.max(0, Math.floor((seasonEndTime - Date.now()) / (1000 * 60 * 60 * 24))));
  let hoursLeft = $derived(Math.max(0, Math.floor(((seasonEndTime - Date.now()) % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60))));

  const STATUS_PT: Record<string, string> = { ativa: 'Ativa', agendada: 'Agendada', encerrada: 'Encerrada' };
  const ACTION_PT: Record<string, string> = {
    season_created: 'Temporada criada',
    season_updated: 'Temporada alterada',
    season_reset: 'Temporada encerrada',
    ranking_export: 'Ranking exportado'
  };

  function fmtBr(isoStr: string) {
    if (!isoStr) return '-';
    const d = new Date(isoStr);
    if (isNaN(d.getTime())) return isoStr;
    return d.toLocaleString('pt-BR', { timeZone: data.timezone, dateStyle: 'short', timeStyle: 'short' });
  }

  // datetime-local value (YYYY-MM-DDTHH:mm) in Brasília time, for editing an existing season.
  function toLocalInput(isoStr: string) {
    if (!isoStr) return '';
    const p: Record<string, string> = Object.fromEntries(
      new Intl.DateTimeFormat('en-CA', {
        timeZone: data.timezone,
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
      })
        .formatToParts(new Date(isoStr))
        .map((x) => [x.type, x.value])
    );
    return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
  }

  let seasonForm = $state<{ mode: 'create' | 'edit'; id: string | null; name: string; starts_at: string; ends_at: string; rules_text: string } | null>(null);
  let seasonError = $state('');
  let seasonBusy = $state(false);

  function openCreateSeason() {
    seasonError = '';
    seasonForm = { mode: 'create', id: null, name: '', starts_at: '', ends_at: '', rules_text: '' };
  }

  function openEditSeason(s: any) {
    seasonError = '';
    seasonForm = {
      mode: 'edit',
      id: s.id,
      name: s.name,
      starts_at: toLocalInput(s.starts_at),
      ends_at: toLocalInput(s.ends_at),
      rules_text: s.rules_text ?? ''
    };
  }

  async function saveSeason(e: SubmitEvent) {
    e.preventDefault();
    if (!seasonForm || seasonBusy) return;
    const f = seasonForm;
    seasonError = '';
    // Both values share the YYYY-MM-DDTHH:mm format, so string order is date order.
    if (!(f.ends_at > f.starts_at)) {
      seasonError = 'A data de fim precisa ser depois da data de início.';
      return;
    }
    seasonBusy = true;
    try {
      const creating = f.mode === 'create';
      const res = await fetch(creating ? '/api/admin/rankings/temporadas' : `/api/admin/rankings/temporadas/${f.id}`, {
        method: creating ? 'POST' : 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: f.name, starts_at: f.starts_at, ends_at: f.ends_at, rules_text: f.rules_text })
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        seasonError = j.error || j.message || 'Não foi possível salvar a temporada.';
        return;
      }
      seasonForm = null;
      statusNotice = { type: 'success', message: creating ? 'Temporada agendada.' : 'Temporada atualizada.' };
      await invalidateAll();
    } catch (err) {
      seasonError = (err as Error).message || 'Erro de comunicação com o servidor.';
    } finally {
      seasonBusy = false;
    }
  }

  function pickSeason(e: Event) {
    goto(`?temporada=${encodeURIComponent((e.currentTarget as HTMLSelectElement).value)}`);
  }

  let xpOpen = $state(false);
  let xpLoading = $state(false);
  let xpError = $state('');
  let xpData = $state<any>(null);
  let xpQuery = $state('');
  let xpResults = $state<any[]>([]);
  let searchSeq = 0;

  async function openXp(userId: string) {
    xpOpen = true;
    xpLoading = true;
    xpError = '';
    xpData = null;
    try {
      const res = await fetch(`/api/admin/rankings/xp/${userId}`);
      const j = await res.json().catch(() => ({}));
      if (!res.ok) xpError = j.error || j.message || 'Não foi possível carregar a ficha de XP.';
      else xpData = j;
    } catch (err) {
      xpError = (err as Error).message || 'Erro de comunicação com o servidor.';
    } finally {
      xpLoading = false;
    }
  }

  function closeXp() {
    xpOpen = false;
    xpData = null;
  }

  async function searchMembers() {
    const q = xpQuery.trim();
    const seq = ++searchSeq;
    if (q.length < 2) {
      xpResults = [];
      return;
    }
    const res = await fetch(`/api/admin/users/search?q=${encodeURIComponent(q)}`);
    const j = await res.json().catch(() => ({ users: [] }));
    if (seq !== searchSeq) return; // a newer search already ran
    xpResults = res.ok ? (j.users ?? []) : [];
  }

  function portalToBody(node: HTMLElement) {
    document.body.appendChild(node);
    return { destroy: () => node.remove() };
  }

  function formatNumber(num: number | null | undefined) {
    return num == null ? '—' : Number(num).toLocaleString('pt-BR');
  }

  async function handleResetSeason() {
    if (confirmationInput !== 'RESETAR XP' || isResetting) return;

    isResetting = true;
    statusNotice = null;

    try {
      const res = await fetch('/api/admin/rankings/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmation: confirmationInput, season_id: data.season?.id })
      });

      const result = await res.json();

      if (!res.ok || !result.ok) {
        statusNotice = {
          type: 'error',
          message: result.error || result.message || 'Erro ao redefinir temporada.'
        };
      } else {
        statusNotice = {
          type: 'success',
          message: `Temporada redefinida com sucesso! Nova temporada criada (${result.next_season}).`
        };
        showResetModal = false;
        confirmationInput = '';
        await invalidateAll();
      }
    } catch (err) {
      statusNotice = {
        type: 'error',
        message: (err as Error).message || 'Erro de comunicação com o servidor.'
      };
    } finally {
      isResetting = false;
    }
  }
</script>

<svelte:window onkeydown={(e) => { if (e.key !== 'Escape') return; if (xpOpen) closeXp(); else if (seasonForm) seasonForm = null; }} />

<svelte:head>
  <title>Rankings & Temporadas | Project Nox Admin</title>
</svelte:head>

<div class="admin-page-container">
  <!-- Page Header -->
  <header class="admin-page-header">
    <div class="header-icon-wrap">
      <Trophy size={28} />
    </div>
    <div class="header-title-wrap">
      <h1 class="admin-title">Rankings & Temporadas Cósmicas</h1>
      <p class="admin-subtitle">
        Controle de ciclos semestrais de 6 meses, pontuação sazonal, XP permanente, Hall da Fama e reset automático.
      </p>
    </div>
  </header>

  <!-- Status Alert Messages -->
  {#if statusNotice}
    <div class="status-banner" class:success={statusNotice.type === 'success'} class:error={statusNotice.type === 'error'}>
      {#if statusNotice.type === 'success'}
        <CheckCircle2 size={18} />
      {:else}
        <AlertTriangle size={18} />
      {/if}
      <span>{statusNotice.message}</span>
      <button type="button" class="btn-dismiss-alert" onclick={() => (statusNotice = null)}>
        <X size={14} />
      </button>
    </div>
  {/if}

  <!-- Metrics Grid -->
  <div class="metrics-grid">
    <!-- Active Season Card -->
    <div class="metric-card active-season-card">
      <div class="metric-card-top">
        <span class="metric-badge-live">
          <span class="live-dot" aria-hidden="true"></span>
          ATIVA
        </span>
        <span class="metric-label">Temporada Vigente</span>
      </div>
      {#if data.metricsFailed}<p class="season-missing" role="alert">Parte das métricas não pôde ser lida agora — “—” não significa zero.</p>{/if}
      <h2 class="metric-main-value">{data.season?.name ?? (data.seasonsInstalled ? 'Nenhuma temporada ativa' : 'Temporadas não instaladas')}</h2>
      {#if !data.seasonsInstalled}
        <p class="season-missing">As tabelas de temporada ainda não existem neste banco (migração pendente). Pontuação abaixo é o XP atual dos membros.</p>
      {/if}
      {#if data.season}
      <div class="season-timeline">
        <div class="timeline-item">
          <Calendar size={14} />
          <span>{fmtBr(data.season.starts_at)} — {fmtBr(data.season.ends_at)}</span>
        </div>
        <div class="timeline-item time-remaining">
          <Clock size={14} />
          <span><strong>{daysLeft}d {hoursLeft}h</strong> restantes · Reset automático em {fmtBr(data.season.ends_at)}</span>
        </div>
      </div>
      <p class="metric-subtext" style="margin-top:6px;">
        Agendamento semestral (6 meses): quando a data de encerramento chegar, o sistema encerra a temporada, premia o Top 3 no Hall da Fama e inicia a próxima automaticamente.
      </p>
      {/if}
    </div>

    <!-- Seasonal Competitors -->
    <div class="metric-card">
      <div class="metric-card-top">
        <Users size={18} class="card-icon-purple" />
        <span class="metric-label">Leitores Ativos na Temporada</span>
      </div>
      <div class="metric-num-big">{formatNumber(data.metrics.activeSeasonalMembers)}</div>
      <p class="metric-subtext">
        <strong>{formatNumber(data.metrics.totalSeasonXp)} XP</strong> disputados nesta temporada
      </p>
    </div>

    <!-- Security & Immutable Stats -->
    <div class="metric-card immunity-card">
      <div class="metric-card-top">
        <ShieldCheck size={18} class="card-icon-green" />
        <span class="metric-label">Segurança da Economia</span>
      </div>
      <div class="metric-num-big immunity-val">100% Protegido</div>
      <p class="metric-subtext">
        {formatNumber(data.metrics.totalLifetimeXp)} Lifetime XP e {formatNumber(data.metrics.totalInventoryItems)} cosméticos imunes a reset
      </p>
    </div>
  </div>

  <!-- Temporadas: seletor, cronograma, agendar/editar (Líder) -->
  <section class="admin-section-card" data-testid="temporadas">
    <div class="section-card-header">
      <div class="header-left">
        <Calendar size={18} />
        <h3>Temporadas</h3>
      </div>
      <div class="season-header-actions">
        {#if data.role === 'ADMIN'}
          <button type="button" class="btn-secondary-action" data-testid="temporada-nova" onclick={openCreateSeason}>Agendar temporada</button>
        {/if}
        <a class="btn-secondary-action" href="/api/admin/rankings/exportar?temporada={data.selected?.id ?? ''}" download>Exportar CSV</a>
      </div>
    </div>

    {#if data.seasons && data.seasons.length > 0}
      <div class="season-picker">
        <label for="temporada-select">Temporada exibida</label>
        <select id="temporada-select" data-testid="temporada-select" value={data.selected?.id ?? ''} onchange={pickSeason}>
          {#each data.seasons as s (s.id)}
            <option value={s.id}>{s.name} ({STATUS_PT[s.status] ?? s.status})</option>
          {/each}
        </select>
      </div>

      <p class="metric-subtext">Todas as datas estão no horário de Brasília.</p>
      <div class="table-wrap">
        <table class="admin-table">
          <thead>
            <tr>
              <th>Nº</th>
              <th>Nome</th>
              <th>Início</th>
              <th>Fim</th>
              <th>Status</th>
              <th>Ações</th>
            </tr>
          </thead>
          <tbody>
            {#each data.seasons as s (s.id)}
              <tr>
                <td>{s.number}</td>
                <td>
                  {s.name}
                  <details>
                    <summary>Regras</summary>
                    <p class="rules-text">{s.rules_text || 'Sem regras cadastradas.'}</p>
                  </details>
                </td>
                <td>{fmtBr(s.starts_at)}</td>
                <td>{fmtBr(s.ends_at)}</td>
                <td data-testid="temporada-status">{STATUS_PT[s.status] ?? s.status}</td>
                <td>
                  {#if s.status === 'agendada' && data.role === 'ADMIN'}
                    <button type="button" class="btn-secondary-action" data-testid="temporada-editar" onclick={() => openEditSeason(s)}>Editar</button>
                  {:else if s.status === 'encerrada'}
                    <span class="metric-subtext">Encerrada — não pode ser reaberta</span>
                  {/if}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {:else}
      <p class="empty-text">Nenhuma temporada cadastrada ainda.</p>
    {/if}

    {#if seasonForm}
      <form class="season-form" data-testid="temporada-form" onsubmit={saveSeason}>
        <h4>{seasonForm.mode === 'create' ? 'Agendar temporada' : 'Editar temporada agendada'}</h4>
        <label>
          Nome
          <input type="text" required bind:value={seasonForm.name} />
        </label>
        <label>
          Início (Brasília)
          <input type="datetime-local" required bind:value={seasonForm.starts_at} />
        </label>
        <label>
          Fim (Brasília)
          <input type="datetime-local" required bind:value={seasonForm.ends_at} />
        </label>
        <label>
          Regras
          <textarea rows="4" bind:value={seasonForm.rules_text}></textarea>
        </label>
        {#if seasonError}
          <p class="modal-error-alert" data-testid="temporada-erro" role="alert">{seasonError}</p>
        {/if}
        <div class="season-form-actions">
          <button type="button" class="btn-cancel" onclick={() => (seasonForm = null)} disabled={seasonBusy}>Cancelar</button>
          <button type="submit" class="btn-secondary-action" disabled={seasonBusy}>{seasonBusy ? 'Salvando…' : 'Salvar'}</button>
        </div>
      </form>
    {/if}
  </section>

  <!-- Pódio (temporada encerrada/agendada) ou ranking (temporada ativa) -->
  {#if !data.selected || data.selected.is_active}
    <section class="admin-section-card" data-testid="ranking">
      <div class="section-card-header">
        <div class="header-left">
          <Sparkles size={18} class="sparkle-gold" />
          <h3>Ranking da temporada ativa (top 50)</h3>
        </div>
      </div>

      {#if data.metrics.leaderboard && data.metrics.leaderboard.length > 0}
        <div class="table-wrap">
          <table class="admin-table">
            <thead>
              <tr>
                <th>Posição</th>
                <th>Membro</th>
                <th style="text-align: right">XP da temporada</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {#each data.metrics.leaderboard as r (r.id)}
                <tr>
                  <td>{r.position}º</td>
                  <td>
                    <strong>{r.display_name}</strong>
                    <span class="contender-handle">@{r.username}</span>
                    {#if r.suspended}<span class="suspended-badge" data-testid="ranking-suspenso">Suspenso</span>{/if}
                  </td>
                  <td style="text-align: right" class="xp-val">{formatNumber(r.season_xp)} XP</td>
                  <td>
                    <button type="button" class="btn-secondary-action" data-testid="ranking-xp" onclick={() => openXp(r.id)}>XP</button>
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {:else}
        <p class="empty-text">Nenhum leitor pontuou nesta temporada ainda.</p>
      {/if}
      <p class="metric-subtext">Empate: fica à frente a conta mais antiga.</p>
    </section>
  {:else}
    <section class="admin-section-card" data-testid="podio">
      <div class="section-card-header">
        <div class="header-left">
          <Sparkles size={18} class="sparkle-gold" />
          <h3>Pódio — {data.selected.name}</h3>
        </div>
        <span class="section-tag">{STATUS_PT[data.selected.status] ?? data.selected.status}</span>
      </div>

      {#if data.winners && data.winners.length > 0}
        <div class="top-contenders-row">
          {#each data.winners as w (w.place)}
            <div class="contender-box place-{w.place}">
              <div class="contender-rank-pill">{w.place}º lugar</div>
              <strong class="contender-name">{w.display_name}</strong>
              <span class="contender-handle">@{w.username}</span>
              <span class="contender-xp">{formatNumber(w.season_xp)} XP · nível {w.final_level ?? '—'}</span>
              {#if w.suspended}<span class="suspended-badge">Suspenso</span>{/if}
            </div>
          {/each}
        </div>
      {:else}
        <p class="empty-text">Sem pódio registrado.</p>
      {/if}
      <p class="metric-subtext">Temporadas encerradas guardam só o pódio (top 3).</p>
    </section>
  {/if}

  <!-- Impact Preview Card -->
  <section class="admin-section-card impact-preview-card">
    <div class="section-card-header">
      <div class="header-left">
        <ShieldCheck size={18} class="card-icon-purple" />
        <h3>Prévia de Impacto do Reset de Temporada</h3>
      </div>
    </div>

    <div class="impact-columns">
      <div class="impact-col will-reset">
        <h4>O QUE É REDEFINIDO NO CICLO SEMESTRAL (6 MESES):</h4>
        <ul>
          <li><strong>XP da Temporada (`season_xp`) & Nível Sazonal:</strong> Redefinido para 0 XP e Nível 0 para todos os leitores ({formatNumber(data.metrics.activeSeasonalMembers)} membros).</li>
          <li><strong>Títulos de Marco de Nível Sazonal:</strong> Temporários (desequipados até o membro reconquistar o nível na nova temporada).</li>
          <li><strong>Hall da Fama:</strong> Os 3 primeiros colocados são arquivados com títulos permanentes de campeão.</li>
        </ul>
      </div>

      <div class="impact-col will-preserve">
        <h4>O QUE NUNCA É RESETADO (100% PRESERVADO):</h4>
        <ul>
          <li><strong>XP Geral (`lifetime_xp`):</strong> Acumulado histórico permanente, nunca zerado em trocas de temporada.</li>
          <li><strong>Saldo da Loja (`xp`):</strong> Mantido intacto para gastar em cosméticos a qualquer momento.</li>
          <li><strong>Cosméticos Comprados na Loja:</strong> 100% INTACTOS (todas as molduras, banners, cores e títulos de loja são eternos).</li>
          <li><strong>Títulos Exclusivos do Top 3:</strong> 100% PERMANENTES (concedidos aos vencedores e guardados no inventário para sempre).</li>
          <li><strong>Histórico e Auditoria:</strong> 100% PRESERVADOS (capítulos lidos e livro-razão de transações permanecem intactos).</li>
        </ul>
      </div>
    </div>
  </section>

  <!-- Danger Zone Card -->
  <section class="admin-section-card danger-zone-card">
    <div class="section-card-header danger-header">
      <div class="header-left">
        <AlertTriangle size={18} class="card-icon-red" />
        <h3>Zona Crítica — Reset Manual da Temporada</h3>
      </div>
      <span class="lock-indicator">
        <Lock size={13} />
        {data.resetEnabled ? 'Reset Habilitado' : 'Bloqueado no Ambiente'}
      </span>
    </div>

    <p class="danger-description">
      Esta ação encerra imediatamente a temporada ativa ({data.season?.name ?? 'nenhuma'}), arquiva os líderes no Hall da Fama e reinicia o XP da temporada (`season_xp`) para abrir um novo ciclo de 6 meses (preservando XP Geral e saldo da Loja).
      Por segurança máxima, a confirmação exige digitação explícita.
    </p>

    {#if data.role === 'ADMIN'}
    <div class="danger-actions">
      <button
        type="button"
        class="btn-trigger-reset"
        disabled={!data.season}
        title={data.season ? undefined : 'Sem temporada ativa instalada no banco: o reset não pode rodar.'}
        onclick={() => (showResetModal = true)}
      >
        <RotateCcw size={16} />
        <span>Iniciar Reset da Temporada</span>
      </button>
    </div>
    {/if}
  </section>

  <!-- Histórico de temporadas (audit_log) -->
  <section class="admin-section-card" data-testid="temporadas-historico">
    <div class="section-card-header">
      <div class="header-left">
        <Clock size={18} />
        <h3>Histórico de temporadas</h3>
      </div>
    </div>

    {#if data.history && data.history.length > 0}
      <ul class="history-list">
        {#each data.history as h, i (i)}
          <li>
            <span>{fmtBr(h.created_at)}</span>
            <strong>{ACTION_PT[h.action] ?? h.action}</strong>
            por {h.actor_display_name || h.actor_username || 'Sistema'}
            {#if h.action === 'season_updated' && h.metadata?.before && h.metadata?.after}
              <br /><small>Início: {fmtBr(h.metadata.before.starts_at)} → {fmtBr(h.metadata.after.starts_at)} · Fim: {fmtBr(h.metadata.before.ends_at)} → {fmtBr(h.metadata.after.ends_at)}</small>
            {/if}
          </li>
        {/each}
      </ul>
    {:else}
      <p class="empty-text">Nenhuma alteração de temporada registrada.</p>
    {/if}
  </section>

  <!-- Audit Log Table -->
  <section class="admin-section-card">
    <div class="section-card-header">
      <div class="header-left">
        <Clock size={18} />
        <h3>Histórico de Resets de Temporada (Auditoria)</h3>
      </div>
      <span class="section-tag">{data.resets.length} registros</span>
    </div>

    {#if data.resets && data.resets.length > 0}
      <div class="table-wrap">
        <table class="admin-table">
          <thead>
            <tr>
              <th>Data e Hora</th>
              <th>Temporada</th>
              <th>Admin Responsável</th>
              <th style="text-align: center">Membros Afetados</th>
              <th style="text-align: right">Season XP Arquivado</th>
              <th>Notas</th>
            </tr>
          </thead>
          <tbody>
            {#each data.resets as reset (reset.id)}
              <tr>
                <td>{fmtBr(reset.executed_at)}</td>
                <td><span class="season-id-pill">{reset.season_id}</span></td>
                <td>{reset.admin_email || 'Admin'}</td>
                <td style="text-align: center">{formatNumber(reset.total_members_reset)}</td>
                <td style="text-align: right" class="xp-val">{formatNumber(reset.total_season_xp_reset)} XP</td>
                <td class="notes-col">{reset.notes || '-'}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {:else}
      <p class="empty-text">Nenhum reset foi registrado ainda. A Temporada 1 é o primeiro ciclo oficial da plataforma.</p>
    {/if}
  </section>
</div>

<!-- Ficha de XP -->
{#if xpOpen}
  <div class="modal-backdrop" use:portalToBody onclick={closeXp}>
    <div class="xp-card" data-testid="xp-ficha" role="dialog" aria-modal="true" aria-label="Ficha de XP" tabindex="-1" onclick={(e) => e.stopPropagation()}>
      <div class="modal-header">
        <div class="modal-header-title"><h2>Ficha de XP</h2></div>
        <button type="button" class="btn-close-modal" aria-label="Fechar" onclick={closeXp}><X size={18} /></button>
      </div>

      <label class="xp-search" for="xp-busca">
        Buscar membro
        <input id="xp-busca" data-testid="xp-busca" type="search" autocomplete="off" placeholder="@usuario ou nome (mín. 2 letras)" bind:value={xpQuery} oninput={searchMembers} />
      </label>
      {#if xpResults.length > 0}
        <div class="xp-results">
          {#each xpResults as u (u.id)}
            <button type="button" class="xp-result" onclick={() => openXp(u.id)}>
              {u.display_name} <span class="contender-handle">@{u.username}</span>
              {#if u.suspended}<span class="suspended-badge">Suspenso</span>{/if}
            </button>
          {/each}
        </div>
      {/if}

      {#if xpLoading}
        <p>Carregando…</p>
      {:else if xpError}
        <p class="modal-error-alert" role="alert">{xpError}</p>
      {:else if xpData}
        <h3>{xpData.member.display_name} <span class="contender-handle">@{xpData.member.username}</span></h3>
        {#if xpData.member.suspended}<span class="suspended-badge">Suspenso</span>{/if}
        <div class="xp-balances">
          <div><span>XP</span><strong>{formatNumber(xpData.member.xp)}</strong></div>
          <div><span>XP da temporada</span><strong>{formatNumber(xpData.member.season_xp)}</strong></div>
          <div><span>XP total</span><strong>{formatNumber(xpData.member.lifetime_xp)}</strong></div>
        </div>

        <h4>Por fonte</h4>
        <div class="table-wrap">
          <table class="admin-table">
            <thead><tr><th>Fonte</th><th style="text-align: right">Quantidade</th><th style="text-align: right">Total</th></tr></thead>
            <tbody>
              {#each xpData.sources as src (src.source)}
                <tr><td>{src.source}</td><td style="text-align: right">{formatNumber(src.count)}</td><td style="text-align: right">{formatNumber(src.total)} XP</td></tr>
              {:else}
                <tr><td colspan="3">Nenhum ganho registrado.</td></tr>
              {/each}
            </tbody>
          </table>
        </div>

        <p class="metric-subtext">
          Registrado no livro-razão: <strong>{formatNumber(xpData.ledger_total)} XP</strong>
          {#if Number(xpData.ledger_total) !== Number(xpData.member.lifetime_xp)}
            (diferente do XP total de {formatNumber(xpData.member.lifetime_xp)}: XP anterior ao livro-razão ou conquistas sem registro)
          {/if}
        </p>

        <h4>Últimos ganhos</h4>
        <div class="table-wrap">
          <table class="admin-table">
            <thead><tr><th>Fonte</th><th style="text-align: right">XP</th><th>Obra</th><th>Data</th></tr></thead>
            <tbody>
              {#each xpData.awards as a, i (i)}
                <tr><td>{a.source}</td><td style="text-align: right">{formatNumber(a.amount)}</td><td>{a.work_title || '-'}</td><td>{fmtBr(a.created_at)}</td></tr>
              {:else}
                <tr><td colspan="4">Nenhum ganho recente.</td></tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </div>
  </div>
{/if}

<!-- Confirmation Modal -->
{#if showResetModal}
  <div class="modal-backdrop" onclick={() => (showResetModal = false)} role="dialog" aria-modal="true">
    <div class="modal-card modal-reset" onclick={(e) => e.stopPropagation()}>
      <div class="modal-header">
        <div class="modal-header-title">
          <AlertTriangle size={22} class="card-icon-red" />
          <h2>Confirmar Reset da Temporada</h2>
        </div>
        <button
          type="button"
          class="btn-close-modal"
          onclick={() => (showResetModal = false)}
        >
          <X size={18} />
        </button>
      </div>

      <div class="modal-body">
        <div class="modal-warning-box">
          <p>
            Você está prestes a redefinir a <strong>{data.season?.name}</strong>.
          </p>
          <ul>
            <li>Todos os <strong>{formatNumber(data.metrics.activeSeasonalMembers)}</strong> leitores com pontuação terão seu Season XP zerado.</li>
            <li>O Hall da Fama registrará os 3 primeiros colocados.</li>
            <li><strong>XP e Nível serão reiniciados para a nova temporada. Cosméticos e títulos do Top 3 são permanentes.</strong></li>
          </ul>
        </div>

        <label for="confirmation-field" class="confirmation-label">
          Para confirmar, digite exatamente <strong class="confirm-phrase">RESETAR XP</strong> no campo abaixo:
        </label>
        <input
          id="confirmation-field"
          type="text"
          class="confirmation-input"
          bind:value={confirmationInput}
          placeholder="RESETAR XP"
          autocomplete="off"
        />

        {#if statusNotice && statusNotice.type === 'error'}
          <div class="modal-error-alert">
            <AlertTriangle size={15} />
            <span>{statusNotice.message}</span>
          </div>
        {/if}
      </div>

      <div class="modal-footer">
        <button
          type="button"
          class="btn-cancel"
          onclick={() => { showResetModal = false; confirmationInput = ''; }}
          disabled={isResetting}
        >
          Cancelar
        </button>
        <button
          type="button"
          class="btn-confirm-reset"
          disabled={confirmationInput !== 'RESETAR XP' || isResetting}
          onclick={handleResetSeason}
        >
          {#if isResetting}
            <span>Processando Reset...</span>
          {:else}
            <span>Confirmar Reset da Temporada</span>
          {/if}
        </button>
      </div>
    </div>
  </div>
{/if}

<style>
  .admin-page-container {
    max-width: 1100px;
    margin: 0 auto;
    padding: 24px 20px 80px;
  }

  .admin-page-header {
    display: flex;
    align-items: center;
    gap: 16px;
    margin-bottom: 24px;
  }

  .header-icon-wrap {
    width: 52px;
    height: 52px;
    border-radius: 12px;
    background: linear-gradient(135deg, rgba(168, 85, 247, 0.2), rgba(126, 34, 206, 0.3));
    border: 1px solid rgba(168, 85, 247, 0.4);
    display: flex;
    align-items: center;
    justify-content: center;
    color: #c084fc;
    flex-shrink: 0;
  }

  .admin-title {
    font-size: 24px;
    font-weight: 900;
    color: #f8fafc;
    margin: 0 0 4px;
  }

  .admin-subtitle {
    font-size: 13.5px;
    color: #94a3b8;
    margin: 0;
    line-height: 1.4;
  }

  /* Status Banner */
  .status-banner {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 12px 16px;
    border-radius: 10px;
    margin-bottom: 20px;
    font-size: 13.5px;
    font-weight: 600;
  }

  .status-banner.success {
    background: rgba(34, 197, 94, 0.15);
    border: 1px solid rgba(34, 197, 94, 0.4);
    color: #4ade80;
  }

  .status-banner.error {
    background: rgba(239, 68, 68, 0.15);
    border: 1px solid rgba(239, 68, 68, 0.4);
    color: #f87171;
  }

  .btn-dismiss-alert {
    margin-left: auto;
    background: transparent;
    border: none;
    color: inherit;
    cursor: pointer;
    opacity: 0.8;
  }

  /* Metrics Grid */
  .metrics-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(300px, 100%), 1fr));
    gap: 16px;
    margin-bottom: 24px;
  }

  .metric-card {
    background: linear-gradient(135deg, rgba(20, 10, 36, 0.95), rgba(14, 8, 26, 0.98));
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 14px;
    padding: 18px 20px;
    box-shadow: 0 6px 20px rgba(0, 0, 0, 0.35);
  }

  .metric-card-top {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 8px;
  }

  .metric-badge-live {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 10px;
    font-weight: 800;
    background: rgba(34, 197, 94, 0.18);
    color: #4ade80;
    border: 1px solid rgba(34, 197, 94, 0.4);
    padding: 2px 8px;
    border-radius: 9999px;
  }

  .live-dot {
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: #4ade80;
    box-shadow: 0 0 6px #4ade80;
  }

  .metric-label {
    font-size: 12px;
    font-weight: 700;
    color: #64748b;
    text-transform: uppercase;
    letter-spacing: 0.5px;
  }

  .card-icon-purple {
    color: #c084fc;
  }

  .card-icon-green {
    color: #4ade80;
  }

  .card-icon-red {
    color: #f87171;
  }

  .metric-main-value {
    font-size: 18px;
    font-weight: 800;
    color: #f8fafc;
    margin: 0 0 12px;
  }

  .season-timeline {
    display: flex;
    flex-direction: column;
    gap: 6px;
    font-size: 12.5px;
    color: #cbd5e1;
  }

  .timeline-item {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .time-remaining {
    color: #fbbf24;
  }

  .metric-num-big {
    font-size: 26px;
    font-weight: 900;
    color: #f8fafc;
    margin: 4px 0;
  }

  .immunity-val {
    color: #4ade80;
  }

  .metric-subtext {
    font-size: 12px;
    color: #94a3b8;
    margin: 0;
  }

  .metric-subtext strong {
    color: #e2e8f0;
  }

  /* Admin Sections */
  .admin-section-card {
    background: linear-gradient(135deg, rgba(20, 10, 36, 0.95), rgba(12, 8, 22, 0.98));
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 14px;
    padding: 20px 22px;
    margin-bottom: 24px;
  }

  .section-card-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 16px;
  }

  .header-left {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .header-left h3 {
    font-size: 16px;
    font-weight: 800;
    color: #f8fafc;
    margin: 0;
  }

  .sparkle-gold {
    color: #fbbf24;
  }

  .section-tag {
    font-size: 11px;
    font-weight: 700;
    background: rgba(255, 255, 255, 0.06);
    color: #94a3b8;
    padding: 2px 8px;
    border-radius: 6px;
  }

  /* Top Contenders */
  .top-contenders-row {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(170px, 100%), 1fr));
    gap: 12px;
  }

  .contender-box {
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    padding: 16px 12px;
    border-radius: 12px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.06);
  }

  .contender-box.place-1 {
    border-color: rgba(245, 158, 11, 0.4);
    background: rgba(245, 158, 11, 0.06);
  }

  .contender-rank-pill {
    font-size: 11px;
    font-weight: 800;
    margin-bottom: 8px;
  }

  .contender-name {
    font-size: 14px;
    color: #f8fafc;
    margin-top: 8px;
  }

  .contender-handle {
    font-size: 11.5px;
    color: #64748b;
  }

  .contender-xp {
    font-size: 13px;
    font-weight: 800;
    color: #fbbf24;
    margin-top: 6px;
  }

  /* Impact Preview */
  .impact-columns {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 16px;
  }

  .impact-col {
    padding: 16px;
    border-radius: 10px;
    font-size: 13px;
  }

  .impact-col.will-reset {
    background: rgba(239, 68, 68, 0.07);
    border: 1px solid rgba(239, 68, 68, 0.25);
  }

  .impact-col.will-preserve {
    background: rgba(34, 197, 94, 0.07);
    border: 1px solid rgba(34, 197, 94, 0.25);
  }

  .impact-col h4 {
    font-size: 12px;
    font-weight: 800;
    letter-spacing: 0.5px;
    margin: 0 0 10px;
  }

  .impact-col.will-reset h4 {
    color: #f87171;
  }

  .impact-col.will-preserve h4 {
    color: #4ade80;
  }

  .impact-col ul {
    margin: 0;
    padding-left: 18px;
    line-height: 1.6;
    color: #cbd5e1;
  }

  /* Danger Zone */
  .danger-zone-card {
    border-color: rgba(239, 68, 68, 0.35);
    background: linear-gradient(135deg, rgba(32, 12, 18, 0.95), rgba(18, 8, 12, 0.98));
  }

  .lock-indicator {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    color: #f87171;
    background: rgba(239, 68, 68, 0.12);
    border: 1px solid rgba(239, 68, 68, 0.3);
    padding: 2px 8px;
    border-radius: 6px;
  }

  .danger-description {
    font-size: 13.5px;
    color: #cbd5e1;
    margin: 0 0 16px;
    line-height: 1.5;
  }

  .btn-trigger-reset {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 10px 20px;
    background: rgba(239, 68, 68, 0.2);
    border: 1px solid rgba(239, 68, 68, 0.5);
    color: #fca5a5;
    font-weight: 700;
    font-size: 13.5px;
    border-radius: 8px;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .btn-trigger-reset:hover {
    background: rgba(239, 68, 68, 0.3);
    border-color: #ef4444;
    color: #fff;
  }

  /* Table */
  .table-wrap {
    overflow-x: auto;
  }

  .admin-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 13px;
  }

  .admin-table th {
    padding: 10px 14px;
    text-align: left;
    color: #64748b;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    font-weight: 700;
    text-transform: uppercase;
    font-size: 11px;
  }

  .admin-table td {
    padding: 12px 14px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.04);
    color: #e2e8f0;
  }

  .season-id-pill {
    background: rgba(168, 85, 247, 0.12);
    color: #c084fc;
    padding: 2px 6px;
    border-radius: 4px;
    font-family: monospace;
    font-size: 11.5px;
  }

  .xp-val {
    color: #fbbf24;
    font-weight: 700;
  }

  .notes-col {
    color: #94a3b8;
    font-size: 12px;
  }

  .empty-text {
    font-size: 13px;
    color: #94a3b8;
    text-align: center;
    padding: 20px 0;
    margin: 0;
  }

  /* Modal */
  .modal-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.8);
    backdrop-filter: blur(8px);
    z-index: 99999;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
  }

  .modal-card.modal-reset {
    background: linear-gradient(135deg, rgba(28, 12, 18, 0.98), rgba(16, 8, 12, 0.98));
    border: 1px solid rgba(239, 68, 68, 0.45);
    border-radius: 16px;
    max-width: 500px;
    width: 100%;
    padding: 24px;
    box-shadow: 0 16px 48px rgba(0, 0, 0, 0.7);
  }

  .modal-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 14px;
  }

  .modal-header-title {
    display: flex;
    align-items: center;
    gap: 10px;
  }

  .modal-header-title h2 {
    font-size: 18px;
    font-weight: 800;
    color: #f87171;
    margin: 0;
  }

  .btn-close-modal {
    background: transparent;
    border: none;
    color: #94a3b8;
    cursor: pointer;
  }

  .modal-warning-box {
    background: rgba(0, 0, 0, 0.4);
    border: 1px solid rgba(239, 68, 68, 0.2);
    border-radius: 8px;
    padding: 12px 14px;
    font-size: 13px;
    color: #cbd5e1;
    line-height: 1.5;
    margin-bottom: 16px;
  }

  .modal-warning-box ul {
    margin: 6px 0 0;
    padding-left: 18px;
  }

  .confirmation-label {
    display: block;
    font-size: 13px;
    color: #e2e8f0;
    margin-bottom: 8px;
  }

  .confirm-phrase {
    color: #f87171;
    font-family: monospace;
    font-size: 14px;
  }

  .confirmation-input {
    width: 100%;
    padding: 10px 14px;
    background: rgba(0, 0, 0, 0.6);
    border: 1px solid rgba(239, 68, 68, 0.4);
    border-radius: 8px;
    color: #fff;
    font-family: monospace;
    font-size: 15px;
    font-weight: 700;
    letter-spacing: 1px;
    margin-bottom: 16px;
  }

  .confirmation-input:focus {
    outline: none;
    border-color: #ef4444;
    box-shadow: 0 0 12px rgba(239, 68, 68, 0.4);
  }

  .modal-error-alert {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 12px;
    background: rgba(239, 68, 68, 0.15);
    border: 1px solid rgba(239, 68, 68, 0.35);
    border-radius: 8px;
    color: #fca5a5;
    font-size: 12.5px;
    margin-bottom: 16px;
  }

  .modal-footer {
    display: flex;
    justify-content: flex-end;
    gap: 10px;
  }

  .btn-cancel {
    padding: 8px 16px;
    background: transparent;
    border: 1px solid rgba(255, 255, 255, 0.15);
    color: #cbd5e1;
    border-radius: 8px;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
  }

  .btn-confirm-reset {
    padding: 8px 18px;
    background: #ef4444;
    color: #fff;
    border: none;
    border-radius: 8px;
    font-size: 13px;
    font-weight: 700;
    cursor: pointer;
    transition: opacity 0.2s ease;
  }

  .btn-confirm-reset:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }

  @media (max-width: 768px) {
    .impact-columns {
      grid-template-columns: 1fr;
    }
  }
  .season-missing { margin: 6px 0 0; font-size: 0.8rem; color: #fbbf24; }
  .btn-trigger-reset:disabled { opacity: 0.5; cursor: not-allowed; }
  .season-header-actions { display: flex; gap: 8px; flex-wrap: wrap; }
  .btn-secondary-action {
    display: inline-flex; align-items: center; min-height: 40px; padding: 8px 14px; border-radius: 8px;
    border: 1px solid rgba(255, 255, 255, 0.2); background: transparent; color: inherit; font: inherit; cursor: pointer; text-decoration: none;
  }
  .btn-secondary-action:disabled { opacity: 0.5; cursor: not-allowed; }
  .season-picker { display: flex; flex-direction: column; gap: 6px; margin-bottom: 12px; }
  .season-picker select, .season-form input, .season-form textarea, .xp-search input {
    width: 100%; box-sizing: border-box; min-height: 40px; padding: 8px 10px; border-radius: 8px;
    border: 1px solid rgba(255, 255, 255, 0.15); background: #0f0f17; color: inherit; font: inherit;
  }
  .season-form { display: grid; gap: 10px; margin-top: 16px; padding: 16px; border: 1px solid rgba(255, 255, 255, 0.12); border-radius: 12px; }
  .season-form label, .xp-search { display: flex; flex-direction: column; gap: 4px; font-size: 0.85rem; }
  .season-form-actions { display: flex; gap: 10px; justify-content: flex-end; flex-wrap: wrap; }
  .rules-text { white-space: pre-wrap; font-size: 0.85rem; margin: 6px 0 0; }
  .suspended-badge { display: inline-block; margin-left: 6px; padding: 2px 8px; border-radius: 999px; font-size: 0.72rem; background: rgba(239, 68, 68, 0.15); color: #f87171; }
  .history-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 10px; font-size: 0.9rem; }
  .xp-card {
    width: 100%; max-width: 640px; max-height: 90vh; overflow: auto; box-sizing: border-box; padding: 20px;
    background: #15151f; color: inherit; border-radius: 14px;
  }
  .xp-balances { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 10px; margin: 12px 0; }
  .xp-balances div { display: flex; flex-direction: column; gap: 4px; padding: 10px; border-radius: 10px; background: rgba(255, 255, 255, 0.04); }
  .xp-results { display: grid; gap: 6px; margin-top: 8px; }
  .xp-result {
    min-height: 40px; text-align: left; padding: 8px 10px; border-radius: 8px; border: 1px solid rgba(255, 255, 255, 0.12);
    background: transparent; color: inherit; font: inherit; cursor: pointer;
  }
  @media (max-width: 640px) {
    .admin-page-container { padding: 16px 12px 60px; }
    .btn-secondary-action, .xp-result, .btn-close-modal, .btn-cancel { min-height: 40px; min-width: 40px; }
    .admin-table { font-size: 0.8rem; }
    .xp-card { padding: 14px; }
  }
</style>
