<script lang="ts">
  import { X, Copy, Download, Pencil, Trash2, RotateCcw } from '@lucide/svelte';
  import { deserialize } from '$app/forms';

  let {
    reportId,
    isAdmin,
    onclose,
    onchanged
  }: { reportId: string; isAdmin: boolean; onclose: () => void; onchanged: () => void } = $props();

  const STATUS_LABEL: Record<string, string> = {
    NOVO: 'Novo',
    EM_ANALISE: 'Em análise',
    RESOLVIDO: 'Resolvido',
    REJEITADO: 'Rejeitado'
  };
  const PRIORITY_OPTIONS = [
    { value: 'BAIXA', label: 'Baixa' },
    { value: 'NORMAL', label: 'Normal' },
    { value: 'ALTA', label: 'Alta' },
    { value: 'URGENTE', label: 'Urgente' }
  ];
  const ACTION_LABEL: Record<string, string> = {
    ticket_claim: 'Assumiu',
    ticket_release: 'Liberou',
    report_status: 'Mudou status',
    report_reopen: 'Reabriu',
    report_priority: 'Prioridade',
    report_assign: 'Atribuiu',
    report_message_add: 'Mensagem',
    report_message_edit: 'Editou mensagem',
    report_message_delete: 'Removeu mensagem',
    report_attachment_add: 'Anexou',
    report_attachment_delete: 'Anexo excluído',
    moderation_hide: 'Comentário ocultado',
    moderation_unhide: 'Comentário restaurado',
    moderation_delete: 'Comentário excluído',
    moderation_suspend_user: 'Conta suspensa',
    moderation_reactivate_user: 'Conta reativada',
    moderation_dismiss_report: 'Denúncia dispensada (falso positivo)',
    moderation_resolve_report: 'Denúncia resolvida'
  };
  const CLOSED = ['RESOLVIDO', 'REJEITADO'];
  const MAX_BODY = 4000;
  const EDIT_WINDOW_MS = 15 * 60 * 1000;
  const ATTACH_ACCEPT = '.png,.jpg,.jpeg,.webp,.gif,.pdf,.txt';

  let detail = $state<any>(null);
  let loading = $state(true);
  let loadError = $state('');
  let actionError = $state('');
  let notice = $state('');
  let busy = $state(false);
  let titleEl = $state<HTMLElement | null>(null);
  let assigneeId = $state('');
  let replyBody = $state('');
  let replyVisibility = $state<'PUBLIC' | 'INTERNAL'>('INTERNAL');
  let editingId = $state<string | null>(null);
  let editBody = $state('');

  const isClosed = $derived(detail ? CLOSED.includes(detail.report.status) : false);

  // Reads reportId synchronously so the effect re-runs when the prop changes.
  $effect(() => {
    void loadDetail(reportId, false);
  });
  $effect(() => {
    titleEl?.focus();
  });

  async function loadDetail(id: string, silent: boolean) {
    if (!silent) {
      loading = true;
      detail = null;
    }
    loadError = '';
    try {
      const res = await fetch(`/api/internal/tickets/${id}`);
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new Error(body?.error || `Erro HTTP ${res.status}`);
      detail = body;
    } catch (e: any) {
      loadError = e?.message || 'Não foi possível carregar o ticket.';
    } finally {
      loading = false;
    }
  }

  // Same convention as the tickets page parseActionResult: SvelteKit form-action failures throw.
  async function parseAction(res: Response) {
    const text = await res.text();
    let parsed: any = null;
    try {
      parsed = deserialize(text);
    } catch {
      // not an action response
    }
    if (!res.ok || parsed?.type === 'failure' || parsed?.type === 'error') {
      throw new Error(parsed?.data?.message || parsed?.data?.error || parsed?.error?.message || parsed?.message || `Operação recusada (HTTP ${res.status}).`);
    }
    return parsed;
  }

  // Returns true on success; always reloads the detail so controls resync with the server.
  async function runAction(name: string, fields: Record<string, string>, okMsg: string): Promise<boolean> {
    busy = true;
    actionError = '';
    notice = '';
    let ok = false;
    try {
      const fd = new FormData();
      for (const [k, v] of Object.entries(fields)) fd.append(k, v);
      const res = await fetch(`?/${name}`, { method: 'POST', body: fd });
      await parseAction(res);
      notice = okMsg;
      ok = true;
      onchanged();
    } catch (e: any) {
      actionError = e?.message || 'Não foi possível concluir a ação.';
    } finally {
      busy = false;
      await loadDetail(reportId, true);
    }
    return ok;
  }

  async function copyId() {
    try {
      await navigator.clipboard.writeText(reportId);
      notice = 'ID copiado.';
    } catch {
      actionError = 'Não foi possível copiar o ID automaticamente.';
    }
  }

  function reopen() {
    if (!confirm('Reabrir este ticket para nova análise?')) return;
    runAction('updateReportStatus', { reportId, status: 'EM_ANALISE' }, 'Ticket reaberto.');
  }

  async function sendReply() {
    const body = replyBody.trim();
    if (!body) return;
    if (await runAction('replyReport', { reportId, visibility: replyVisibility, body }, 'Mensagem enviada.')) {
      replyBody = '';
    }
  }

  function startEdit(m: any) {
    editingId = m.id;
    editBody = m.body ?? '';
  }

  async function saveEdit(id: string) {
    if (await runAction('editReportMessage', { messageId: id, body: editBody.trim() }, 'Mensagem editada.')) {
      editingId = null;
    }
  }

  function removeMessage(id: string) {
    if (!confirm('Remover esta mensagem?')) return;
    runAction('deleteReportMessage', { messageId: id }, 'Mensagem removida.');
  }

  function deleteAttachment(attachmentId: string) {
    const reason = prompt('Motivo da exclusão (mínimo 3 caracteres)');
    if (reason === null) return;
    const confirmText = prompt('Digite EXCLUIR para confirmar');
    if (confirmText === null) return;
    runAction('deleteReportAttachment', { attachmentId, reason: reason.trim(), confirm: confirmText }, 'Anexo excluído.');
  }

  async function uploadFile(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    busy = true;
    actionError = '';
    notice = '';
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await fetch(`/api/internal/tickets/${reportId}/anexos`, { method: 'POST', body: fd });
      const body = await res.json().catch(() => null);
      if (!res.ok || !body?.attachment) throw new Error(body?.error || `Não foi possível anexar o arquivo (HTTP ${res.status}).`);
      notice = 'Arquivo anexado.';
      onchanged();
    } catch (err: any) {
      actionError = err?.message || 'Falha ao anexar o arquivo.';
    } finally {
      busy = false;
      input.value = '';
      await loadDetail(reportId, true);
    }
  }

  function canEdit(m: any): boolean {
    return (
      m.author_id === detail.me &&
      !m.deleted_at &&
      !isClosed &&
      Date.now() - new Date(m.created_at).getTime() <= EDIT_WINDOW_MS
    );
  }

  function canRemove(m: any): boolean {
    return !m.deleted_at && (isAdmin || m.author_id === detail.me);
  }

  function fmtDate(iso?: string | null): string {
    if (!iso) return '';
    return new Date(iso).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
  }

  function fmtSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
</script>

<svelte:window
  onkeydown={(e) => {
    if (e.key === 'Escape') onclose();
  }}
/>

<div class="backdrop" aria-hidden="true" onclick={onclose}></div>
<div class="dialog" role="dialog" aria-modal="true" aria-labelledby="ticket-detail-title">
  <header class="dialog-head">
    <h2 id="ticket-detail-title" tabindex="-1" bind:this={titleEl}>Ticket #{reportId.slice(0, 8)}</h2>
    <div class="row">
      <button type="button" class="btn" onclick={copyId}><Copy size={16} /> Copiar ID</button>
      <button type="button" class="btn" onclick={onclose}><X size={16} /> Fechar</button>
    </div>
  </header>

  {#if actionError}<p class="error" role="alert">{actionError}</p>{/if}
  {#if notice}<p class="ok" role="status">{notice}</p>{/if}

  {#if loading}
    <p class="muted" role="status">Carregando…</p>
  {:else if loadError && !detail}
    <div class="block">
      <p class="error" role="alert">{loadError}</p>
      <button type="button" class="btn" onclick={() => loadDetail(reportId, false)}>Tentar de novo</button>
    </div>
  {:else if detail}
    {@const report = detail.report}
    <section class="block">
      <p>
        <strong>Status:</strong> {STATUS_LABEL[report.status] ?? report.status}
      </p>
      <p>
        <strong>Alvo:</strong>
        {#if report.work?.slug}
          <a href="/obra/{report.work.slug}" target="_blank" rel="noopener noreferrer">{report.work.title}</a>
        {:else}
          {report.work?.title ?? 'Obra removida'}
        {/if}
        {#if report.chapter}
          · Capítulo {report.chapter.number}{report.chapter.title ? ` (${report.chapter.title})` : ''}
        {/if}
      </p>
      <p><strong>Motivo:</strong> {report.reason}</p>
      {#if report.details}<p><strong>Detalhes:</strong> {report.details}</p>{/if}
      <p>
        <strong>Autor:</strong> @{report.reporter?.username ?? 'anônimo'} · <strong>Criado em:</strong> {fmtDate(report.created_at)}
      </p>
      <p><strong>Responsável:</strong> {report.assigned ? `@${report.assigned.username}` : 'Ninguém'}</p>
    </section>

    <section class="block">
      <div class="row">
        <label for="ticket-priority">Prioridade</label>
        <select id="ticket-priority" aria-label="Prioridade" value={report.priority} disabled={busy}
          onchange={(e) => runAction('setReportPriority', { reportId, priority: (e.currentTarget as HTMLSelectElement).value }, 'Prioridade atualizada.')}>
          {#each PRIORITY_OPTIONS as p (p.value)}
            <option value={p.value}>{p.label}</option>
          {/each}
        </select>
      </div>

      {#if isAdmin && !isClosed}
        <div class="row">
          <select aria-label="Atribuir a" bind:value={assigneeId} disabled={busy}>
            <option value="">Escolha uma pessoa</option>
            {#each detail.staff ?? [] as s (s.id)}
              <option value={s.id}>{s.display_name || s.username} ({s.role})</option>
            {/each}
          </select>
          <button type="button" class="btn" disabled={busy || !assigneeId}
            onclick={() => runAction('assignReport', { reportId, assigneeId }, 'Ticket atribuído.')}>Atribuir</button>
        </div>
      {/if}

      {#if isClosed}
        <button type="button" class="btn" disabled={busy} onclick={reopen}><RotateCcw size={16} /> Reabrir ticket</button>
      {/if}
    </section>

    {#if !detail.conversationAvailable}
      <p class="notice" role="status">Conversa e anexos ficam disponíveis após a atualização do banco.</p>
    {:else}
      <section class="block">
        <h3>Conversa</h3>
        {#if detail.messages.length === 0}
          <p class="muted">Nenhuma mensagem ainda.</p>
        {/if}
        <ul class="messages">
          {#each detail.messages as m (m.id)}
            <li class="msg" class:internal={m.visibility === 'INTERNAL'}>
              <div class="row">
                <span class="badge">{m.visibility === 'INTERNAL' ? 'Nota interna (só equipe)' : 'Resposta ao usuário'}</span>
                <span class="muted">@{m.author?.username ?? 'usuário'} · {fmtDate(m.created_at)}{m.edited_at && !m.deleted_at ? ' (editada)' : ''}</span>
              </div>
              {#if m.deleted_at || m.body === null}
                <p class="muted">Mensagem removida</p>
              {:else if editingId === m.id}
                <textarea aria-label="Editar mensagem" maxlength={MAX_BODY} rows="3" bind:value={editBody}></textarea>
                <div class="row">
                  <button type="button" class="btn primary" disabled={busy || !editBody.trim()} onclick={() => saveEdit(m.id)}>Salvar</button>
                  <button type="button" class="btn" onclick={() => (editingId = null)}>Cancelar</button>
                </div>
              {:else}
                <p class="msg-body">{m.body}</p>
                <div class="row">
                  {#if canEdit(m)}
                    <button type="button" class="btn" disabled={busy} onclick={() => startEdit(m)}><Pencil size={14} /> Editar</button>
                  {/if}
                  {#if canRemove(m)}
                    <button type="button" class="btn" disabled={busy} onclick={() => removeMessage(m.id)}><Trash2 size={14} /> Remover</button>
                  {/if}
                </div>
              {/if}
            </li>
          {/each}
        </ul>

        <form class="composer" onsubmit={(e) => { e.preventDefault(); sendReply(); }}>
          <textarea aria-label="Mensagem" maxlength={MAX_BODY} rows="3" bind:value={replyBody}></textarea>
          <span class="muted">{replyBody.length}/{MAX_BODY}</span>
          <fieldset class="radios">
            <legend>Tipo de mensagem</legend>
            <label><input type="radio" name="reply-visibility" value="PUBLIC" bind:group={replyVisibility} /> Resposta ao usuário</label>
            <label><input type="radio" name="reply-visibility" value="INTERNAL" bind:group={replyVisibility} /> Nota interna (só equipe)</label>
          </fieldset>
          <button type="submit" class="btn primary" disabled={busy || !replyBody.trim()}>Enviar</button>
        </form>
      </section>

      <section class="block">
        <h3>Anexos</h3>
        {#if detail.attachments.length === 0}
          <p class="muted">Nenhum anexo.</p>
        {:else}
          <ul class="attachments">
            {#each detail.attachments as a (a.id)}
              <li class="row">
                <span class="file-name">{a.original_filename}</span>
                <span class="muted">{fmtSize(a.size)} · {fmtDate(a.created_at)}</span>
                <a class="btn" href="/api/internal/tickets/anexo/{a.id}" download><Download size={14} /> Baixar</a>
                {#if isAdmin}
                  <button type="button" class="btn" disabled={busy} onclick={() => deleteAttachment(a.id)}><Trash2 size={14} /> Excluir</button>
                {/if}
              </li>
            {/each}
          </ul>
        {/if}
        <input type="file" aria-label="Anexar arquivo" accept={ATTACH_ACCEPT} disabled={busy} onchange={uploadFile} />
      </section>
    {/if}

    <section class="block">
      <h3>Histórico</h3>
      {#if detail.history.length === 0}
        <p class="muted">Sem registros.</p>
      {:else}
        <ol class="history">
          {#each detail.history as h, i (i)}
            <li>
              <strong>{ACTION_LABEL[h.action] ?? h.action}</strong>
              por @{h.actor?.username ?? 'sistema'}
              <span class="muted">{fmtDate(h.created_at)}</span>
            </li>
          {/each}
        </ol>
      {/if}
    </section>
  {/if}
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.75);
    backdrop-filter: blur(6px);
    z-index: 1000;
  }
  .dialog {
    position: fixed;
    inset: 0;
    margin: auto;
    z-index: 1001;
    width: 100%;
    height: 100%;
    box-sizing: border-box;
    padding: 16px;
    overflow-y: auto;
    overflow-x: hidden;
    background: #111420;
    color: #e2e8f0;
    display: flex;
    flex-direction: column;
    gap: 14px;
    overflow-wrap: anywhere;
  }
  @media (min-width: 720px) {
    .dialog {
      width: min(720px, calc(100vw - 32px));
      height: min(92vh, 900px);
      border: 1px solid rgba(255, 255, 255, 0.12);
      border-radius: 16px;
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.8);
    }
  }
  .dialog-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  h2 {
    margin: 0;
    font-size: 17px;
    font-weight: 750;
    color: #f8fafc;
  }
  h3 {
    margin: 0 0 8px;
    font-size: 14px;
    font-weight: 700;
    color: #f8fafc;
  }
  .block {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding-bottom: 12px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  }
  .block p {
    margin: 0;
    font-size: 13px;
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-height: 40px;
    padding: 8px 14px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.12);
    color: #e2e8f0;
    font-size: 13px;
    font-weight: 650;
    cursor: pointer;
    text-decoration: none;
  }
  .btn.primary {
    background: #dfc28d;
    border-color: #dfc28d;
    color: #0b0e14;
  }
  .btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  select,
  textarea,
  input[type='file'] {
    max-width: 100%;
    min-height: 40px;
    box-sizing: border-box;
    font: inherit;
    font-size: 13px;
    color: #f1f5f9;
  }
  select {
    padding: 6px 10px;
    background: #0b0e14;
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 8px;
  }
  textarea {
    width: 100%;
    padding: 10px;
    background: #0b0e14;
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 8px;
    resize: vertical;
  }
  .composer {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .radios {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin: 0;
    padding: 0;
    border: none;
    font-size: 13px;
  }
  .radios label {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 40px;
  }
  .messages,
  .attachments,
  .history {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .history {
    list-style: decimal inside;
    font-size: 13px;
  }
  .msg {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px;
    border-radius: 10px;
    border: 1px solid rgba(255, 255, 255, 0.1);
    background: rgba(255, 255, 255, 0.03);
  }
  .msg.internal {
    background: rgba(223, 194, 141, 0.08);
    border-color: rgba(223, 194, 141, 0.3);
  }
  .msg-body {
    white-space: pre-wrap;
    font-size: 13px;
  }
  .badge {
    font-size: 11px;
    font-weight: 700;
    color: #dfc28d;
  }
  .file-name {
    font-size: 13px;
    overflow-wrap: anywhere;
    min-width: 0;
  }
  .muted {
    color: #94a3b8;
    font-size: 12px;
  }
  .error {
    color: #fca5a5;
    font-size: 13px;
  }
  .ok {
    color: #86efac;
    font-size: 13px;
  }
  .notice {
    padding: 10px;
    border-radius: 8px;
    background: rgba(223, 194, 141, 0.1);
    font-size: 13px;
  }
</style>
