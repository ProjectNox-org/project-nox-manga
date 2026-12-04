<script lang="ts">
  import { enhance } from '$app/forms';
  import { onMount } from 'svelte';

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
      const res = await fetch(`/api/internal/importer/search-candidates?q=${encodeURIComponent(term)}`);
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
      const res = await fetch('/api/internal/importer/prioridades');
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

  onMount(() => {
    loadList();
    const t = setInterval(() => document.visibilityState === 'visible' && loadList(), 30_000);
    return () => clearInterval(t);
  });

  const when = (v: string | null) =>
    v ? new Date(v).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '—';
  const n = (v: unknown) => Number(v || 0).toLocaleString('pt-BR');
  const STATUS: Record<string, string> = {
    QUEUED: 'Ativa', IMPORTING: 'Ativa', RETRYING: 'Ativa', COMPLETED: 'Encerrada', CANCELLED: 'Cancelada'
  };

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
    <input type="search" bind:value={q} oninput={onInput} placeholder="Ex.: Solo Leveling ou https://manhastro.net/manga/…" autocomplete="off" maxlength="300" />
  </label>
  {#if searching}<p class="pr-muted" role="status">Buscando…</p>{/if}
  {#if results && !searching}
    {#if results.note}<p class="pr-info" role="note">{results.note}</p>{/if}
    {#if results.error}<p class="pr-alert" role="alert">{results.error}</p>{/if}
    {#if results.didYouMean}<p class="pr-muted">Nenhum título exato. Você quis dizer:</p>{/if}
    {#if results.candidates?.length}
      <ul class="pr-results" aria-label="Obras encontradas">
        {#each results.candidates as c (c.workId)}
          <li>
            <button type="button" class="pr-cand" class:sel={selected?.workId === c.workId} aria-pressed={selected?.workId === c.workId} onclick={() => (selected = c)}>
              {#if c.coverId}<img src="/media/{c.coverId}?size=thumb&v=3" alt="" loading="lazy" />{:else}<span class="pr-nocover">NOX</span>{/if}
              <span class="pr-cand-body">
                <strong>{c.title}</strong>
                <span class="pr-muted">ID {c.workId} · /obra/{c.slug} · {n(c.chapters)} capítulos{c.sources.length ? ` · fontes: ${c.sources.join(', ')}` : ''}</span>
                {#if c.matchedBy}<span class="pr-muted">Encontrada por {c.matchedBy}</span>{/if}
                {#if c.prioritized}<span class="pr-tag">já em prioridade</span>{/if}
              </span>
            </button>
          </li>
        {/each}
      </ul>
    {/if}
  {/if}

  {#if selected}
    <form method="POST" action="?/prioritize" class="pr-confirm" use:enhance={submit('prioritize', afterPrioritize)}>
      <h4>Confirmar prioridade</h4>
      <div class="pr-confirm-work">
        {#if selected.coverId}<img src="/media/{selected.coverId}?size=thumb&v=3" alt="Capa de {selected.title}" />{/if}
        <dl>
          <dt>Obra</dt><dd>{selected.title}</dd>
          <dt>ID</dt><dd><code>{selected.workId}</code></dd>
          <dt>Fontes ligadas</dt><dd>{selected.sources.join(', ') || 'nenhuma mapeada'}</dd>
          <dt>Prioridade destino</dt><dd>Staff (acima de P1/P2, abaixo do P0)</dd>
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
      <form method="POST" action="?/prioritize" use:enhance={submit('replace', afterPrioritize)}>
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

  <h4 class="pr-sub">Prioridade ativa</h4>
  {#if listError}<p class="pr-alert" role="alert">{listError} <button type="button" class="pr-link" onclick={loadList}>Tentar novamente</button></p>{/if}
  {#if list}
    {#if list.active.length === 0}<p class="pr-muted">Nenhuma obra em prioridade agora.</p>{/if}
    <ul class="pr-list">
      {#each list.active as r (r.id)}
        <li class="pr-card">
          <strong>{r.title || 'Obra removida'}</strong>
          <span class="pr-muted">desde {when(r.created_at)} por @{r.requester || 'staff'}{r.reason ? ` · motivo: ${r.reason}` : ''}</span>
          <span>Na fila do Importer: <strong>{n(r.queue.pending)}</strong> tarefas pendentes ({n(r.queue.running)} em execução,
            {n(r.queue.promoted)} em prioridade Staff, {n(r.queue.p0)} já em P0) · {n(r.queue.blocked)} bloqueadas ·
            {n(r.queue.published)} capítulos publicados desde o pedido</span>
          {#if r.queue.pending === 0}
            <p class="pr-info">Sem tarefas pendentes: a prioridade não acelera mais nada. O Importer não encerra o pedido sozinho; encerre para a obra voltar ao monitoramento normal.</p>
          {/if}
          <div class="pr-actions">
            {#if r.queue.pending === 0}
              <form method="POST" action="?/cancel" use:enhance={submit('done-' + r.id)}>
                <input type="hidden" name="request_id" value={r.id} /><input type="hidden" name="mode" value="completed" />
                <button type="submit" class="pr-btn pr-primary" disabled={busy !== ''}>Encerrar prioridade (concluída)</button>
              </form>
            {/if}
            <form method="POST" action="?/cancel" use:enhance={({ cancel }) => {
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
  .pr-results, .pr-list { list-style: none; margin: 0.5rem 0; padding: 0; display: flex; flex-direction: column; gap: 0.4rem; }
  .pr-cand { width: 100%; display: flex; gap: 0.7rem; align-items: center; text-align: left; padding: 0.5rem; border-radius: 10px; border: 1px solid rgba(255,255,255,0.08); background: none; color: inherit; cursor: pointer; min-height: 44px; }
  .pr-cand.sel { border-color: #d4af37; background: rgba(212,175,55,0.1); }
  .pr-cand img, .pr-nocover { width: 44px; height: 64px; object-fit: cover; border-radius: 6px; flex: none; display: grid; place-items: center; background: #222; font-size: 0.7rem; }
  .pr-cand-body { display: flex; flex-direction: column; gap: 0.15rem; min-width: 0; }
  .pr-tag { align-self: flex-start; font-size: 0.72rem; padding: 0.1rem 0.5rem; border-radius: 999px; background: rgba(212,175,55,0.15); color: #fcd34d; }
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
</style>
