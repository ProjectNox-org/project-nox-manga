<script lang="ts">
  import { enhance, type SubmitFunction } from '$app/forms';

  type Member = {
    username?: string;
    blur_nsfw?: boolean;
    privacy_show_achievements?: boolean;
    privacy_show_cosmetics?: boolean;
    privacy_show_favorites?: boolean;
    privacy_show_reading_history?: boolean;
    privacy_show_scans?: boolean;
    privacy_scan_mode?: string;
  };

  type Session = {
    id: string;
    created_at: string;
    last_seen_at: string;
    expires_at: string;
    user_agent: string | null;
    ip: string | null;
  };

  type ActionData = { success?: boolean; action?: string; error?: string; message?: string; username?: string; secret?: string; qrSvg?: string; recoveryCodes?: string[] };

  let { member, sessions = [], totpEnabled, currentSessionId, view = 'account' }: {
    member: Member;
    sessions?: Session[];
    totpEnabled: boolean;
    currentSessionId: string | null;
    view?: 'account' | 'privacy';
  } = $props();

  let pendingAction = $state<string | null>(null);
  let openUsername = $state(false);
  let openEmail = $state(false);
  let openPassword = $state(false);
  const SESSION_PAGE_SIZE = 4;
  let sessionsExpanded = $state(false);
  let visibleSessions = $derived(
    sessionsExpanded || sessions.length <= SESSION_PAGE_SIZE
      ? sessions
      : sessions.filter((session, index) => index < SESSION_PAGE_SIZE || session.id === currentSessionId)
  );
  let errorAction = $state('');
  let formError = $state('');
  let formSuccess = $state('');
  let setup = $state<{ secret: string; qrSvg: string } | null>(null);
  let recoveryCodes = $state<string[]>([]);
  let passwordVisible = $state<Record<string, boolean>>({});
  let username = $state('');
  let displayedUsername = $state(member.username || '');
  let usernameAvailable = $state(false);
  let usernameChecking = $state(false);
  let usernameReason = $state('');
  let usernameRequest = 0;
  let usernameTimer: ReturnType<typeof setTimeout> | undefined;
  let usernameAbort: AbortController | undefined;
  let disableDialog = $state<HTMLDialogElement | null>(null);
  let otherSessionsDialog = $state<HTMLDialogElement | null>(null);
  let sessionDialog = $state<HTMLDialogElement | null>(null);
  let selectedSession = $state<Session | null>(null);
  let lastFocused: HTMLElement | null = null;
  let activeSession = $derived(sessions.find((session) => session.id === currentSessionId) ?? sessions[0]);

  const dateFormatter = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' });

  function togglePassword(id: string) {
    passwordVisible = { ...passwordVisible, [id]: !passwordVisible[id] };
  }

  function checkUsername(value: string) {
    username = value.toLowerCase();
    usernameAvailable = false;
    usernameReason = '';
    usernameChecking = Boolean(username.trim());
    usernameAbort?.abort();
    clearTimeout(usernameTimer);
    const request = ++usernameRequest;
    if (!username.trim()) return;
    usernameTimer = setTimeout(async () => {
      usernameAbort = new AbortController();
      try {
        const response = await fetch(`/api/auth/check-username?username=${encodeURIComponent(username)}`, { signal: usernameAbort.signal });
        const result = await response.json() as { available?: boolean; reason?: string };
        if (request !== usernameRequest) return;
        usernameAvailable = Boolean(result.available);
        usernameReason = result.reason || '';
      } catch (error) {
        if (request !== usernameRequest || (error instanceof DOMException && error.name === 'AbortError')) return;
        usernameReason = 'Não foi possível verificar agora. Tente novamente.';
      } finally {
        if (request === usernameRequest) usernameChecking = false;
      }
    }, 400);
  }

  function validatePasswordConfirmation(input: HTMLInputElement) {
    const password = document.getElementById('password-new') as HTMLInputElement | null;
    input.setCustomValidity(input.value === password?.value ? '' : 'As novas senhas precisam ser iguais.');
  }

  function deviceName(userAgent: string | null) {
    const ua = userAgent || '';
    const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Navegador desconhecido';
    const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad|iPod/.test(ua) ? 'iOS' : /Mac OS/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : 'Sistema desconhecido';
    return `${browser} · ${os}`;
  }

  function relativeDate(value: string) {
    const difference = Date.now() - new Date(value).getTime();
    const minutes = Math.round(difference / 60_000);
    if (minutes < 1) return 'agora';
    if (minutes < 60) return `há ${minutes} min`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `há ${hours} h`;
    const days = Math.round(hours / 24);
    if (days < 7) return `há ${days} dia${days === 1 ? '' : 's'}`;
    return dateFormatter.format(new Date(value));
  }

  function maskIp(ip: string | null) {
    if (!ip) return 'IP indisponível';
    if (ip.includes(':')) return `${ip.slice(0, 5)}••••`;
    const parts = ip.split('.');
    return parts.length === 4 ? `${parts[0]}.${parts[1]}.•••.••` : 'IP indisponível';
  }

  function focusSessionsRegion() {
    const target = document.getElementById('session-list-toggle') ?? document.getElementById('sessions-heading');
    (target as HTMLElement | null)?.focus({ preventScroll: true });
  }

  async function copyText(text: string) {
    await navigator.clipboard?.writeText(text);
    formSuccess = 'Copiado para a área de transferência.';
  }

  function downloadCodes() {
    const blob = new Blob([`${recoveryCodes.join('\n')}\n`], { type: 'text/plain;charset=utf-8' });
    const href = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = href;
    link.download = 'codigos-recuperacao-project-nox.txt';
    link.click();
    URL.revokeObjectURL(href);
  }

  function openDialog(dialog: HTMLDialogElement | null, event: MouseEvent, session?: Session) {
    lastFocused = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    selectedSession = session ?? null;
    dialog?.showModal();
  }

  function closeDialog(dialog: HTMLDialogElement | null) {
    dialog?.close();
    selectedSession = null;
    lastFocused?.focus();
  }

  const submit = (name: string, onSuccess?: (data: ActionData) => void): SubmitFunction => {
    return async () => {
      pendingAction = name;
      formError = '';
      errorAction = '';
      formSuccess = '';

      return async ({ result, update }) => {
        const data = (result.type === 'success' || result.type === 'failure' ? result.data : {}) as ActionData;

        if (result.type === 'success' && data.success) {
          onSuccess?.(data);
          formSuccess = data.message || (data.action === 'username'
            ? `@${data.username} salvo. Links para seu @usuário anterior redirecionam automaticamente.`
            : 'Alterações salvas com sucesso.');
          await update({ reset: true, invalidateAll: true });
        } else {
          errorAction = name;
          formError = data.error || data.message || 'Não foi possível concluir esta ação.';
        }
        if (name === 'username' || name === 'email' || name === 'password') {
          document.getElementById(`disclosure-${name}`)?.focus({ preventScroll: true });
        }
        if (name === 'revokeSession' || name === 'revokeOthers') focusSessionsRegion();
        pendingAction = null;
      };
    };
  };
</script>

<div class="account-settings" class:single-view={view === 'privacy'}>
  {#if formError}<p class="feedback error" role="alert">{formError}</p>{/if}
  {#if formSuccess}<p class="feedback success" role="status">{formSuccess}</p>{/if}

  {#if view === 'account'}
  <section class="settings-card">
    <div><h3>Conta</h3><p>Atualize suas credenciais de acesso.</p></div>
    <div class="settings-stack">
      <details class="disclosure" bind:open={openUsername}>
        <summary id="disclosure-username">Alterar @usuário</summary>
        <form method="POST" action="?/changeUsername" use:enhance={submit('username', (data) => displayedUsername = data.username || displayedUsername)} class="settings-form">
        <p class="hint">Atual: @{displayedUsername}</p>
        <label for="new-username">Novo @usuário</label>
        <div class="username-wrap"><span aria-hidden="true">@</span><input id="new-username" name="newUsername" value={username} oninput={(event) => checkUsername(event.currentTarget.value)} autocomplete="username" maxlength="30" required /></div>
        <p class="hint">Use letras minúsculas, números e sublinhados.</p>
        <div aria-live="polite">
          {#if usernameChecking}<p class="hint">Verificando…</p>
          {:else if usernameAvailable}<p class="username-available">Disponível</p>
          {:else if usernameReason}<p class="field-error">{usernameReason}</p>{/if}
        </div>
        {#if formError && errorAction === 'username'}<p class="field-error">{formError}</p>{/if}
        <label for="username-current-password">Senha atual</label>
        <div class="pw-wrap">
          <input id="username-current-password" name="currentPassword" type={passwordVisible.username ? 'text' : 'password'} autocomplete="current-password" required />
          <button type="button" aria-pressed={!!passwordVisible.username} onclick={() => togglePassword('username')}>{passwordVisible.username ? 'Ocultar' : 'Mostrar'}</button>
        </div>
        <button class="button compact" type="submit" disabled={!usernameAvailable || usernameChecking || pendingAction === 'username'}>{pendingAction === 'username' ? 'Salvando…' : 'Alterar @usuário'}</button>
        </form>
      </details>

      <details class="disclosure" bind:open={openEmail}>
        <summary id="disclosure-email">Alterar e-mail</summary>
        <form method="POST" action="?/requestEmailChange" use:enhance={submit('email')} class="settings-form">
        <p class="hint">A confirmação será enviada para o novo endereço.</p>
        <label for="new-email">Novo e-mail</label>
        <input id="new-email" name="newEmail" type="email" autocomplete="email" required />
        {#if formError && errorAction === 'email'}<p class="field-error">Confira o novo e-mail e a senha atual.</p>{/if}
        <label for="email-current-password">Senha atual</label>
        <div class="pw-wrap">
          <input id="email-current-password" name="currentPassword" type={passwordVisible.email ? 'text' : 'password'} autocomplete="current-password" required />
          <button type="button" aria-pressed={!!passwordVisible.email} onclick={() => togglePassword('email')}>{passwordVisible.email ? 'Ocultar' : 'Mostrar'}</button>
        </div>
        <button class="button compact" type="submit" disabled={pendingAction === 'email'}>{pendingAction === 'email' ? 'Enviando…' : 'Solicitar alteração'}</button>
        </form>
      </details>

      <details class="disclosure" bind:open={openPassword}>
        <summary id="disclosure-password">Alterar senha</summary>
        <form method="POST" action="?/changePassword" use:enhance={submit('password')} class="settings-form">
        <label for="password-current">Senha atual</label>
        <div class="pw-wrap">
          <input id="password-current" name="currentPassword" type={passwordVisible.passwordCurrent ? 'text' : 'password'} autocomplete="current-password" required />
          <button type="button" aria-pressed={!!passwordVisible.passwordCurrent} onclick={() => togglePassword('passwordCurrent')}>{passwordVisible.passwordCurrent ? 'Ocultar' : 'Mostrar'}</button>
        </div>
        <label for="password-new">Nova senha</label>
        <div class="pw-wrap">
          <input id="password-new" name="newPassword" type={passwordVisible.passwordNew ? 'text' : 'password'} autocomplete="new-password" minlength="10" oninput={() => validatePasswordConfirmation(document.getElementById('password-confirm') as HTMLInputElement)} required />
          <button type="button" aria-pressed={!!passwordVisible.passwordNew} onclick={() => togglePassword('passwordNew')}>{passwordVisible.passwordNew ? 'Ocultar' : 'Mostrar'}</button>
        </div>
        <label for="password-confirm">Confirmar nova senha</label>
        <input id="password-confirm" name="confirmPassword" type={passwordVisible.passwordNew ? 'text' : 'password'} autocomplete="new-password" minlength="10" oninput={(event) => validatePasswordConfirmation(event.currentTarget)} required />
        <p class="hint">Use pelo menos 10 caracteres.</p>
        {#if formError && errorAction === 'password'}<p class="field-error">Confira a senha atual e a nova senha.</p>{/if}
        <button class="button compact" type="submit" disabled={pendingAction === 'password'}>{pendingAction === 'password' ? 'Salvando…' : 'Alterar senha'}</button>
        </form>
      </details>
    </div>
  </section>

  <section class="settings-card">
    <div><h3>Segurança</h3><p>Proteja sua conta com autenticação em duas etapas.</p></div>
    {#if !totpEnabled}
      {#if !setup}
        <form method="POST" action="?/start2fa" use:enhance={submit('start2fa', (data) => setup = data.secret && data.qrSvg?.startsWith('<svg') ? { secret: data.secret, qrSvg: data.qrSvg } : null)}>
          <button class="button" type="submit" disabled={pendingAction === 'start2fa'}>{pendingAction === 'start2fa' ? 'Preparando…' : 'Ativar 2FA'}</button>
        </form>
      {:else}
        <div class="totp-setup">
          <!-- eslint-disable-next-line svelte/no-at-html-tags -->
          {@html setup.qrSvg}
          <div>
            <label for="totp-secret">Chave manual</label>
            <div class="secret-box"><code id="totp-secret">{setup.secret}</code><button type="button" class="button compact secondary" onclick={() => copyText(setup!.secret)}>Copiar</button></div>
          </div>
          <form method="POST" action="?/enable2fa" use:enhance={submit('enable2fa', (data) => recoveryCodes = data.recoveryCodes || [])} class="settings-form">
            <label for="totp-code">Código de 6 dígitos</label>
            <input id="totp-code" name="code" inputmode="numeric" pattern={"[0-9]{6}"} autocomplete="one-time-code" maxlength="6" required />
            {#if formError && errorAction === 'enable2fa'}<p class="field-error">Informe o código gerado pelo autenticador.</p>{/if}
            <button class="button" type="submit" disabled={pendingAction === 'enable2fa'}>{pendingAction === 'enable2fa' ? 'Confirmando…' : 'Confirmar 2FA'}</button>
          </form>
        </div>
      {/if}
    {:else}
      <p class="active-badge">2FA ativo</p>
      <div class="settings-stack">
        <form method="POST" action="?/regenerateRecoveryCodes" use:enhance={submit('regenerate', (data) => recoveryCodes = data.recoveryCodes || [])} class="settings-form">
          <h4>Regenerar códigos de recuperação</h4>
          <label for="regenerate-password">Senha atual</label>
          <div class="pw-wrap">
            <input id="regenerate-password" name="currentPassword" type={passwordVisible.regenerate ? 'text' : 'password'} autocomplete="current-password" required />
            <button type="button" aria-pressed={!!passwordVisible.regenerate} onclick={() => togglePassword('regenerate')}>{passwordVisible.regenerate ? 'Ocultar' : 'Mostrar'}</button>
          </div>
          <button class="button secondary" type="submit" disabled={pendingAction === 'regenerate'}>{pendingAction === 'regenerate' ? 'Gerando…' : 'Regenerar códigos de recuperação'}</button>
        </form>
        <button class="button danger" type="button" onclick={(event) => openDialog(disableDialog, event)}>Desativar 2FA</button>
      </div>
    {/if}
  </section>

  <section class="settings-card sessions">
    <div><h3 id="sessions-heading" tabindex="-1">Sessões ativas {#if sessions.length}<span class="sessions-count">{sessions.length}</span>{/if}</h3><p>Revise os dispositivos conectados à sua conta.</p></div>
    <div class="session-list" id="session-list">
      {#each visibleSessions as session (session.id)}
        <div class="session-row" data-session-id={session.id} data-current={session === activeSession}>
          <div><strong>{deviceName(session.user_agent)} {#if session === activeSession}<span class="current-device">Este dispositivo</span>{/if}</strong><span>Visto {relativeDate(session.last_seen_at)} · {dateFormatter.format(new Date(session.last_seen_at))} · {maskIp(session.ip)}</span></div>
          {#if session !== activeSession}<button class="button compact danger" type="button" onclick={(event) => openDialog(sessionDialog, event, session)}>Encerrar</button>{/if}
        </div>
      {:else}
        <p class="hint">Nenhuma sessão ativa encontrada.</p>
      {/each}
    </div>
    {#if sessions.length > SESSION_PAGE_SIZE}
      <button id="session-list-toggle" class="button secondary" type="button" aria-expanded={sessionsExpanded} aria-controls="session-list" onclick={() => (sessionsExpanded = !sessionsExpanded)}>
        {sessionsExpanded ? 'Mostrar menos sessões' : `Ver todas as ${sessions.length} sessões`}
      </button>
    {/if}
    {#if sessions.some((session) => session !== activeSession)}
      <button class="button danger" type="button" onclick={(event) => openDialog(otherSessionsDialog, event)}>Encerrar outras sessões</button>
    {/if}
  </section>
  {/if}

  {#if view === 'privacy'}
  <section class="settings-card">
    <div><h3>Preferências de privacidade</h3><p>Escolha o que aparece no seu perfil público.</p><p class="hint">Perfil público: <a href={`/u/${member.username}`}>/u/{member.username}</a></p></div>
    <form method="POST" action="?/updateSettings" use:enhance={submit('settings')} class="settings-form privacy-form">
      <label class="toggle-row"><span><strong>Ocultar capas adultas (+18)</strong><small>Aplica desfoque nas capas de obras adultas em listas e catálogo.</small></span><input type="checkbox" name="blur_nsfw" checked={member.blur_nsfw} /></label>
      <label class="toggle-row"><span><strong>Exibir conquistas no Perfil Público</strong><small>Mostra suas conquistas desbloqueadas no perfil público.</small></span><input type="checkbox" name="privacy_show_achievements" checked={member.privacy_show_achievements ?? true} /></label>
      <label class="toggle-row"><span><strong>Exibir cosméticos no Perfil Público</strong><small>Mostra sua vitrine de cosméticos no perfil público.</small></span><input type="checkbox" name="privacy_show_cosmetics" checked={member.privacy_show_cosmetics ?? true} /></label>
      <label class="toggle-row"><span><strong>Exibir favoritos no Perfil Público</strong><small>Mostra suas obras favoritas no perfil público.</small></span><input type="checkbox" name="privacy_show_favorites" checked={member.privacy_show_favorites ?? true} /></label>
      <label class="toggle-row"><span><strong>Exibir últimas leituras no Perfil Público</strong><small>Mostra seu histórico recente de capítulos lidos.</small></span><input type="checkbox" name="privacy_show_reading_history" checked={member.privacy_show_reading_history ?? true} /></label>
      <label class="toggle-row"><span><strong>Exibir Vínculos e Títulos de Scans no Perfil</strong><small>Mostra seus cargos editoriais e equipes parceiras.</small></span><input type="checkbox" name="privacy_show_scans" checked={member.privacy_show_scans ?? true} /></label>
      <label for="scan-mode">Modo de Exibição das Scans</label>
      <select id="scan-mode" name="privacy_scan_mode"><option value="PRIMARY" selected={(member.privacy_scan_mode ?? 'PRIMARY') === 'PRIMARY'}>Somente Cargo Principal</option><option value="ALL" selected={member.privacy_scan_mode === 'ALL'}>Todas as Equipes</option><option value="NONE" selected={member.privacy_scan_mode === 'NONE'}>Nenhuma (Ocultar)</option></select>
      <button class="button" type="submit" disabled={pendingAction === 'settings'}>{pendingAction === 'settings' ? 'Salvando…' : 'Salvar configurações'}</button>
    </form>
  </section>
  {/if}
</div>

{#if recoveryCodes.length}
  <section class="recovery-modal" role="dialog" aria-modal="true" aria-labelledby="recovery-title">
    <h3 id="recovery-title">Guarde seus códigos de recuperação</h3>
    <p>Estes códigos não serão mostrados novamente. Guarde-os em um local seguro.</p>
    <pre>{recoveryCodes.join('\n')}</pre>
    <div><button class="button compact secondary" type="button" onclick={() => copyText(recoveryCodes.join('\n'))}>Copiar códigos</button><button class="button compact" type="button" onclick={downloadCodes}>Baixar .txt</button><button class="button compact" type="button" onclick={() => recoveryCodes = []}>Concluído</button></div>
  </section>
{/if}

<dialog bind:this={disableDialog} aria-labelledby="disable-2fa-title">
  <h3 id="disable-2fa-title">Desativar 2FA?</h3><p>Isso remove a proteção extra e invalida os códigos de recuperação.</p>
  <form method="POST" action="?/disable2fa" use:enhance={submit('disable2fa', () => closeDialog(disableDialog))} class="settings-form">
    <label for="disable-password">Senha atual</label><input id="disable-password" name="currentPassword" type="password" autocomplete="current-password" required />
    <label for="disable-code">Código de autenticação</label><input id="disable-code" name="code" inputmode="numeric" pattern={"[0-9]{6}"} autocomplete="one-time-code" maxlength="6" required />
    <div class="dialog-actions"><button class="button secondary" type="button" onclick={() => closeDialog(disableDialog)}>Cancelar</button><button class="button danger" type="submit" disabled={pendingAction === 'disable2fa'}>Desativar 2FA</button></div>
  </form>
</dialog>

<dialog bind:this={otherSessionsDialog} aria-labelledby="other-sessions-title">
  <h3 id="other-sessions-title">Encerrar outras sessões?</h3><p>Os demais dispositivos precisarão entrar novamente.</p>
  <form method="POST" action="?/revokeOtherSessions" use:enhance={submit('revokeOthers', () => closeDialog(otherSessionsDialog))}><div class="dialog-actions"><button class="button secondary" type="button" onclick={() => closeDialog(otherSessionsDialog)}>Cancelar</button><button class="button danger" type="submit" disabled={pendingAction === 'revokeOthers'}>Encerrar sessões</button></div></form>
</dialog>

<dialog bind:this={sessionDialog} aria-labelledby="session-title">
  <h3 id="session-title">Encerrar esta sessão?</h3><p>{selectedSession ? deviceName(selectedSession.user_agent) : ''} perderá o acesso imediatamente.</p>
  <form method="POST" action="?/revokeSession" use:enhance={submit('revokeSession', () => closeDialog(sessionDialog))}><input type="hidden" name="sessionId" value={selectedSession?.id || ''} /><div class="dialog-actions"><button class="button secondary" type="button" onclick={() => closeDialog(sessionDialog)}>Cancelar</button><button class="button danger" type="submit" disabled={pendingAction === 'revokeSession'}>Encerrar sessão</button></div></form>
</dialog>

<style>
  .account-settings { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); align-items:start; gap:1rem; color:var(--text,#f5f2ff); }
  .account-settings .settings-card.sessions { grid-column:1 / -1; }
  .sessions-count { display:inline-block; margin-left:.4rem; padding:.05rem .5rem; border-radius:999px; background:rgba(139,92,246,.2); color:#ddd6fe; font-size:.8rem; }
  .account-settings.single-view { grid-template-columns:minmax(0,1fr); }
  .disclosure { border:1px solid var(--line); border-radius:10px; background:rgba(255,255,255,.02); overflow:hidden; }
  .disclosure > summary { display:flex; align-items:center; justify-content:space-between; gap:.75rem; min-height:48px; padding:.85rem 1rem; font-weight:650; font-size:.95rem; cursor:pointer; list-style:none; }
  .disclosure > summary::-webkit-details-marker { display:none; }
  .disclosure > summary::after { content:'+'; color:var(--muted); font-size:1.15rem; line-height:1; }
  .disclosure[open] > summary::after { content:'–'; }
  .disclosure[open] > summary { border-bottom:1px solid var(--line); }
  .disclosure > .settings-form { padding:.85rem 1rem 1rem; }
  .disclosure > summary:focus-visible { outline:2px solid var(--purple); outline-offset:-2px; }
  .settings-card { min-width:0; align-self:start; padding:1.25rem; border:1px solid var(--line); border-radius:var(--radius); background:var(--panel); display:grid; gap:1rem; }
  h3,h4,p { margin:0; } h3 { font-size:1.1rem; } h4 { font-size:1rem; } .settings-card > div > p,.hint,small { color:var(--muted); font-size:.9rem; line-height:1.45; }
  .settings-stack,.settings-form,.totp-setup { display:grid; gap:.65rem; } label { font-weight:650; font-size:.9rem; }
  input:not([type=checkbox]):not([type=radio]),textarea,select { box-sizing:border-box; width:100%; min-height:48px; padding:12px 14px; font:inherit; font-size:16px; color:var(--text,#f2effa); background:rgba(255,255,255,.04); border:1px solid var(--line); border-radius:10px; }
  input:not([type=checkbox]):not([type=radio])::placeholder,textarea::placeholder { color:var(--muted); opacity:.7; }
  input:not([type=checkbox]):not([type=radio]):focus,textarea:focus,select:focus { outline:2px solid var(--purple); outline-offset:1px; border-color:transparent; }
  button:focus-visible,a:focus-visible { outline:2px solid var(--purple); outline-offset:2px; }
   .pw-wrap,.username-wrap { position:relative; } .pw-wrap input { min-width:0; padding-right:5.5rem; } .pw-wrap button { position:absolute; right:8px; top:50%; transform:translateY(-50%); min-height:auto; padding:8px 10px; border:0; background:transparent; color:var(--muted); } .username-wrap span { position:absolute; z-index:1; left:14px; top:50%; transform:translateY(-50%); color:var(--muted); } .username-wrap input { padding-left:2rem; }
  .secret-box,.dialog-actions,.recovery-modal > div { display:flex; gap:.5rem; align-items:center; } .button.secondary { background:var(--bg-surface); border:1px solid var(--line); color:var(--text,#f2effa); }
   .feedback,.field-error { padding:.75rem; border-radius:8px; } .feedback.error,.field-error { color:#ffb4b4; background:#4a1820; } .feedback.success { color:#bbf7d0; background:#163b2a; } .field-error { padding:.4rem .6rem; font-size:.85rem; } .username-available { color:#bbf7d0; font-size:.9rem; }
  .active-badge,.current-device { width:max-content; padding:.25rem .55rem; border-radius:999px; color:#e9d5ff; background:#3b1b5d; font-size:.8rem; } .current-device { margin-left:0; white-space:nowrap; display:inline-block; vertical-align:middle; }
  .secret-box { padding:.5rem; background:var(--bg-void); border:1px solid var(--line); border-radius:8px; } .secret-box code { overflow-wrap:anywhere; flex:1; }
  .totp-setup :global(svg) { max-width:220px; background:white; border-radius:8px; padding:.5rem; }
  .session-list { display:grid; gap:.65rem; } .session-row { display:flex; justify-content:space-between; gap:.75rem; align-items:center; padding:.75rem 0; border-bottom:1px solid var(--line); } .session-row strong { display:flex; flex-wrap:wrap; align-items:center; gap:.35rem; } .session-row div { display:grid; gap:.25rem; min-width:0; } .session-row span { color:var(--muted); font-size:.85rem; }
  .toggle-row { display:flex; justify-content:space-between; gap:1rem; align-items:center; min-height:52px; padding:.75rem 0; border-bottom:1px solid var(--line); cursor:pointer; } .toggle-row span { display:grid; gap:.25rem; } .toggle-row input { appearance:none; width:44px; height:24px; min-height:24px; flex:0 0 44px; margin:0; border-radius:999px; background:radial-gradient(circle at 12px center,#fff 8px,transparent 9px),#475569; border:0; cursor:pointer; transition:background .2s ease; } .toggle-row input:checked { background:radial-gradient(circle at 32px center,#fff 8px,transparent 9px),var(--purple); }
  .recovery-modal { position:fixed; z-index:10; inset:50% auto auto 50%; transform:translate(-50%,-50%); width:min(32rem,calc(100vw - 2rem)); display:grid; gap:1rem; padding:1.25rem; border:1px solid var(--purple); border-radius:var(--radius); background:var(--bg-surface); box-shadow:0 16px 60px #000b; } pre { margin:0; padding:1rem; overflow:auto; background:var(--bg-void); border-radius:8px; } dialog { max-width:min(30rem,calc(100vw - 2rem)); color:var(--text,#f5f2ff); background:var(--bg-surface); border:1px solid var(--line); border-radius:var(--radius); } dialog::backdrop { background:#000a; } dialog .settings-form { margin-top:1rem; } .dialog-actions { justify-content:flex-end; margin-top:1rem; }
  @media (max-width:760px) { .account-settings { grid-template-columns:1fr; } .account-settings .settings-card.sessions { grid-column:auto; } }
  @media (min-width:900px) { .settings-card.sessions .session-list { grid-template-columns:repeat(2,minmax(0,1fr)); column-gap:2rem; } }
  @media (max-width:640px) { .account-settings { gap:.75rem; } .settings-card { padding:.85rem; } .toggle-row { gap:.6rem; padding:.6rem 0; } .settings-card > div > p,.hint,small { font-size:.85rem; line-height:1.35; } .disclosure > summary { padding:.7rem .8rem; } .disclosure > .settings-form { padding:.7rem .8rem .85rem; } } @media (max-width:480px) { .session-row,.secret-box,.dialog-actions,.recovery-modal > div { align-items:stretch; flex-direction:column; } .session-row .button { width:100%; } }
  @media (prefers-reduced-motion:reduce) { *,::before,::after { scroll-behavior:auto !important; transition:none !important; animation:none !important; } }
</style>
