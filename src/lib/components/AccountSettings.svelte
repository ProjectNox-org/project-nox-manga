<script lang="ts">
  import { enhance } from '$app/forms';
  import { modalScrollLock } from '$lib/actions/modal-scroll-lock';
  import type { SubmitFunction } from '@sveltejs/kit';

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

  type ActionData = {
    success?: boolean;
    action?: string;
    error?: string;
    message?: string;
    username?: string;
    secret?: string;
    qrSvg?: string;
    recoveryCodes?: string[];
    settings?: Partial<Member>;
  };

  let {
    member,
    sessions = [],
    totpEnabled,
    currentSessionId,
    view = 'account',
    sessionsLoadError = false,
    recoveryCodesRemaining = 0,
    currentEmail = '',
    pendingEmailChange = null,
    usernameMeta = { nextChangeAt: null, revertibleHandle: null, revertUntil: null }
  }: {
    member: Member;
    sessions?: Session[];
    totpEnabled: boolean;
    currentSessionId: string | null;
    view?: 'account' | 'privacy';
    sessionsLoadError?: boolean;
    recoveryCodesRemaining?: number;
    currentEmail?: string;
    pendingEmailChange?: { newEmailMasked: string; expiresAt: string } | null;
    usernameMeta?: {
      nextChangeAt: string | null;
      revertibleHandle: string | null;
      revertUntil: string | null;
    };
  } = $props();

  let pendingAction = $state<string | null>(null);
  let blurNsfw = $state(Boolean(member.blur_nsfw));
  let privacyShowAchievements = $state(member.privacy_show_achievements ?? true);
  let privacyShowCosmetics = $state(member.privacy_show_cosmetics ?? true);
  let privacyShowFavorites = $state(member.privacy_show_favorites ?? true);
  let privacyShowReadingHistory = $state(member.privacy_show_reading_history ?? true);
  let privacyShowScans = $state(member.privacy_show_scans ?? true);
  let privacyScanMode = $state(member.privacy_scan_mode ?? 'PRIMARY');
  let lastMemberPrivacyKey = $state('');

  const buildPrivacyKey = (m: Partial<Member>) =>
    JSON.stringify([
      Boolean(m.blur_nsfw),
      m.privacy_show_achievements ?? true,
      m.privacy_show_cosmetics ?? true,
      m.privacy_show_favorites ?? true,
      m.privacy_show_reading_history ?? true,
      m.privacy_show_scans ?? true,
      m.privacy_scan_mode ?? 'PRIMARY'
    ]);

  const applyPrivacyValues = (m: Partial<Member>) => {
    blurNsfw = Boolean(m.blur_nsfw);
    privacyShowAchievements = m.privacy_show_achievements ?? true;
    privacyShowCosmetics = m.privacy_show_cosmetics ?? true;
    privacyShowFavorites = m.privacy_show_favorites ?? true;
    privacyShowReadingHistory = m.privacy_show_reading_history ?? true;
    privacyShowScans = m.privacy_show_scans ?? true;
    privacyScanMode = m.privacy_scan_mode ?? 'PRIMARY';
  };

  $effect(() => {
    const nextKey = buildPrivacyKey(member);
    if (nextKey === lastMemberPrivacyKey) return;
    lastMemberPrivacyKey = nextKey;
    applyPrivacyValues(member);
  });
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
  let usernameCooldownActive = $derived(
    Boolean(usernameMeta?.nextChangeAt && new Date(usernameMeta.nextChangeAt).getTime() > Date.now())
  );
  let revertAvailable = $derived(
    Boolean(
      usernameMeta?.revertibleHandle &&
      usernameMeta?.revertUntil &&
      new Date(usernameMeta.revertUntil).getTime() > Date.now()
    )
  );

  const dateFormatter = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' });

  function togglePassword(id: string) {
    passwordVisible = { ...passwordVisible, [id]: !passwordVisible[id] };
  }

  function formatDateOrFallback(value: string | null | undefined) {
    if (!value) return '';
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? '' : dateFormatter.format(parsed);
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
        if (result.type === 'redirect') {
          pendingAction = null;
          await update();
          return;
        }

        const data = (result.type === 'success' || result.type === 'failure' ? result.data : {}) as ActionData;

        if (result.type === 'success' && data.success) {
          if (name === 'settings' && data.settings) {
            lastMemberPrivacyKey = buildPrivacyKey(data.settings);
            applyPrivacyValues(data.settings);
          }
          onSuccess?.(data);
          formSuccess = data.message || (data.action === 'username'
            ? `@${data.username} salvo.`
            : 'Alterações salvas com sucesso.');
          await update({ reset: name !== 'settings', invalidateAll: true });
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
  <section class="settings-card summary-strip" aria-label="Resumo de segurança da conta">
    <div class="summary-grid">
      <div class="summary-item">
        <span class="summary-label">E-mail principal</span>
        <strong class="summary-value" title={currentEmail || 'Confirmado na conta'}>{currentEmail || 'Confirmado na conta'}</strong>
        {#if pendingEmailChange}
          <span class="summary-pill warn" title={pendingEmailChange.newEmailMasked}>Troca pendente: {pendingEmailChange.newEmailMasked}</span>
        {:else}
          <span class="summary-pill ok">Verificado</span>
        {/if}
      </div>
      <div class="summary-item">
        <span class="summary-label">Autenticação em duas etapas</span>
        <strong class="summary-value">{totpEnabled ? '2FA ativado' : 'Apenas senha'}</strong>
        {#if totpEnabled}
          <span class="summary-pill" class:warn={recoveryCodesRemaining <= 2} class:ok={recoveryCodesRemaining > 2}>
            {recoveryCodesRemaining} {recoveryCodesRemaining === 1 ? 'código restante' : 'códigos restantes'}
          </span>
        {:else}
          <span class="summary-pill muted">Recomendamos ativar</span>
        {/if}
      </div>
      <div class="summary-item">
        <span class="summary-label">Sessões ativas</span>
        <strong class="summary-value">{sessionsLoadError ? 'Indisponível' : `${sessions.length} ${sessions.length === 1 ? 'dispositivo' : 'dispositivos'}`}</strong>
        <span class="summary-pill muted" title={`@${displayedUsername || member.username}`}>@{displayedUsername || member.username}</span>
      </div>
    </div>
  </section>

  <section class="settings-card">
    <div class="card-head">
      <h3>Conta</h3>
      <p>Atualize seu @usuário, e-mail de acesso e senha com verificação em tempo real.</p>
    </div>
    <div class="settings-stack">
      <details class="disclosure" bind:open={openUsername}>
        <summary id="disclosure-username">Alterar @usuário</summary>
        <div class="disclosure-body">
          {#if revertAvailable && usernameMeta?.revertibleHandle}
            <div class="inline-callout">
              <p>Seu @usuário anterior (<strong>@{usernameMeta.revertibleHandle}</strong>) está reservado até <strong>{formatDateOrFallback(usernameMeta.revertUntil)}</strong>.</p>
              <form method="POST" action="?/changeUsername" use:enhance={submit('username', (data) => displayedUsername = data.username || displayedUsername)} class="inline-revert-form">
                <input type="hidden" name="newUsername" value={usernameMeta.revertibleHandle} />
                <label for="revert-username-password">Senha atual para reverter</label>
                <div class="pw-wrap">
                  <input id="revert-username-password" name="currentPassword" type={passwordVisible.revertUsername ? 'text' : 'password'} autocomplete="current-password" required />
                  <button type="button" aria-pressed={!!passwordVisible.revertUsername} onclick={() => togglePassword('revertUsername')}>{passwordVisible.revertUsername ? 'Ocultar' : 'Mostrar'}</button>
                </div>
                <button class="button compact secondary" type="submit" disabled={pendingAction === 'username'}>
                  Reverter para @{usernameMeta.revertibleHandle}
                </button>
              </form>
            </div>
          {/if}

          {#if usernameCooldownActive && usernameMeta?.nextChangeAt}
            <p class="inline-notice">Nova alteração livre de @usuário liberada em <strong>{formatDateOrFallback(usernameMeta.nextChangeAt)}</strong> (regra de 30 dias).</p>
          {/if}

          <form method="POST" action="?/changeUsername" use:enhance={submit('username', (data) => displayedUsername = data.username || displayedUsername)} class="settings-form">
            <p class="hint">Atual: @{displayedUsername}</p>
            <label for="new-username">Novo @usuário</label>
            <div class="username-wrap"><span aria-hidden="true">@</span><input id="new-username" name="newUsername" value={username} oninput={(event) => checkUsername(event.currentTarget.value)} autocomplete="username" maxlength="30" required /></div>
            <p class="hint">Use letras minúsculas, números e sublinhados.</p>
            <div aria-live="polite">
              {#if usernameChecking}<p class="hint">Verificando…</p>
              {:else if usernameAvailable && usernameReason}<p class="hint">{usernameReason}</p>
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
        </div>
      </details>

      <details class="disclosure" bind:open={openEmail}>
        <summary id="disclosure-email">Alterar e-mail</summary>
        <div class="disclosure-body">
          {#if currentEmail}
            <p class="hint">E-mail atual verificado: <strong>{currentEmail}</strong></p>
          {/if}

          {#if pendingEmailChange}
            <div class="inline-callout warn">
              <p>Solicitação pendente para <strong>{pendingEmailChange.newEmailMasked}</strong> (expira em {formatDateOrFallback(pendingEmailChange.expiresAt)}). Seu endereço atual segue válido até confirmar o link.</p>
              <div class="callout-actions">
                <form method="POST" action="?/resendEmailChange" use:enhance={submit('resendEmail')}>
                  <button class="button compact secondary" type="submit" disabled={pendingAction === 'resendEmail'}>
                    {pendingAction === 'resendEmail' ? 'Reenviando…' : 'Reenviar confirmação'}
                  </button>
                </form>
                <form method="POST" action="?/cancelEmailChange" use:enhance={submit('cancelEmail')}>
                  <button class="button compact danger-outline" type="submit" disabled={pendingAction === 'cancelEmail'}>
                    {pendingAction === 'cancelEmail' ? 'Cancelando…' : 'Cancelar alteração'}
                  </button>
                </form>
              </div>
            </div>
          {/if}

          <form method="POST" action="?/requestEmailChange" use:enhance={submit('email')} class="settings-form">
            <p class="hint">A confirmação será enviada para o novo endereço.</p>
            <label for="new-email">Novo e-mail</label>
            <input id="new-email" name="newEmail" type="email" autocomplete="email" required />
            {#if formError && errorAction === 'email'}<p class="field-error">{formError || 'Confira o novo e-mail e a senha atual.'}</p>{/if}
            <label for="email-current-password">Senha atual</label>
            <div class="pw-wrap">
              <input id="email-current-password" name="currentPassword" type={passwordVisible.email ? 'text' : 'password'} autocomplete="current-password" required />
              <button type="button" aria-pressed={!!passwordVisible.email} onclick={() => togglePassword('email')}>{passwordVisible.email ? 'Ocultar' : 'Mostrar'}</button>
            </div>
            <button class="button compact" type="submit" disabled={pendingAction === 'email'}>{pendingAction === 'email' ? 'Enviando…' : 'Solicitar alteração'}</button>
          </form>
        </div>
      </details>

      <details class="disclosure" bind:open={openPassword}>
        <summary id="disclosure-password">Alterar senha</summary>
        <div class="disclosure-body">
          <form method="POST" action="?/changePassword" use:enhance={submit('password')} class="settings-form">
            <label for="password-current">Senha atual</label>
            <div class="pw-wrap">
              <input id="password-current" name="currentPassword" type={passwordVisible.passwordCurrent ? 'text' : 'password'} autocomplete="current-password" required />
              <button type="button" aria-pressed={!!passwordVisible.passwordCurrent} onclick={() => togglePassword('passwordCurrent')}>{passwordVisible.passwordCurrent ? 'Ocultar' : 'Mostrar'}</button>
            </div>
            <label for="password-new">Nova senha</label>
            <div class="pw-wrap">
              <input id="password-new" name="newPassword" type={passwordVisible.passwordNew ? 'text' : 'password'} autocomplete="new-password" minlength="10" maxlength="128" oninput={() => validatePasswordConfirmation(document.getElementById('password-confirm') as HTMLInputElement)} required />
              <button type="button" aria-pressed={!!passwordVisible.passwordNew} onclick={() => togglePassword('passwordNew')}>{passwordVisible.passwordNew ? 'Ocultar' : 'Mostrar'}</button>
            </div>
            <label for="password-confirm">Confirmar nova senha</label>
            <input id="password-confirm" name="confirmPassword" type={passwordVisible.passwordNew ? 'text' : 'password'} autocomplete="new-password" minlength="10" maxlength="128" oninput={(event) => validatePasswordConfirmation(event.currentTarget)} required />
            <p class="hint">Use entre 10 e 128 caracteres. Por segurança, todas as sessões ativas serão encerradas após a troca.</p>
            {#if formError && errorAction === 'password'}<p class="field-error">{formError || 'Confira a senha atual e a nova senha.'}</p>{/if}
            <button class="button compact" type="submit" disabled={pendingAction === 'password'}>{pendingAction === 'password' ? 'Salvando…' : 'Alterar senha'}</button>
          </form>
        </div>
      </details>
    </div>
  </section>

  <section class="settings-card">
    <div class="card-head">
      <h3>Segurança</h3>
      <p>Proteja sua conta com autenticação em duas etapas e códigos de recuperação.</p>
    </div>
    {#if !totpEnabled}
      {#if !setup}
        <p class="hint">Adicione uma camada extra com aplicativo autenticador (TOTP) e gere 10 códigos de recuperação de uso único.</p>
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
          <form method="POST" action="?/enable2fa" use:enhance={submit('enable2fa', (data) => { recoveryCodes = data.recoveryCodes || []; setup = null; })} class="settings-form">
            <label for="totp-code">Código de 6 dígitos</label>
            <input id="totp-code" name="code" inputmode="numeric" pattern={"[0-9]{6}"} autocomplete="one-time-code" maxlength="6" required />
            {#if formError && errorAction === 'enable2fa'}<p class="field-error">{formError || 'Informe o código gerado pelo autenticador.'}</p>{/if}
            <button class="button" type="submit" disabled={pendingAction === 'enable2fa'}>{pendingAction === 'enable2fa' ? 'Confirmando…' : 'Confirmar 2FA'}</button>
          </form>
        </div>
      {/if}
    {:else}
      <div class="totp-status-row">
        <p class="active-badge">2FA ativo</p>
        <span class="recovery-counter" class:low={recoveryCodesRemaining <= 2}>
          Códigos restantes: <strong>{recoveryCodesRemaining}</strong>
        </span>
      </div>
      {#if recoveryCodesRemaining <= 2}
        <p class="inline-notice warn">Você tem poucos códigos de recuperação disponíveis. Gere um novo conjunto e guarde em local seguro.</p>
      {/if}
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
    <div class="sessions-head">
      <div>
        <h3 id="sessions-heading" tabindex="-1">Sessões ativas {#if sessions.length}<span class="sessions-count">{sessions.length}</span>{/if}</h3>
        <p>Revise os dispositivos conectados à sua conta e encerre acessos que não reconhecer.</p>
      </div>
    </div>
    {#if sessionsLoadError}
      <p class="feedback error" role="alert">Não foi possível carregar as sessões ativas no momento. Recarregue a página para tentar novamente.</p>
    {/if}
    <div class="session-list" id="session-list">
      {#each visibleSessions as session (session.id)}
        <div class="session-row" class:is-current={session === activeSession} data-session-id={session.id} data-current={session === activeSession}>
          <div>
            <strong>{deviceName(session.user_agent)} {#if session === activeSession}<span class="current-device">Este dispositivo</span>{/if}</strong>
            <span>Visto {relativeDate(session.last_seen_at)} · {dateFormatter.format(new Date(session.last_seen_at))} · {maskIp(session.ip)}</span>
          </div>
          {#if session === activeSession}
            <form method="POST" action="?/logoutCurrentSession" use:enhance={submit('logoutCurrent')}>
              <button class="button compact secondary" type="submit" disabled={pendingAction === 'logoutCurrent'}>
                {pendingAction === 'logoutCurrent' ? 'Saindo…' : 'Sair deste dispositivo'}
              </button>
            </form>
          {:else}
            <button class="button compact danger" type="button" onclick={(event) => openDialog(sessionDialog, event, session)}>Encerrar</button>
          {/if}
        </div>
      {:else}
        {#if !sessionsLoadError}
          <p class="hint">Nenhuma sessão ativa encontrada.</p>
        {/if}
      {/each}
    </div>
    <div class="sessions-footer-actions">
      {#if sessions.length > SESSION_PAGE_SIZE}
        <button id="session-list-toggle" class="button secondary" type="button" aria-expanded={sessionsExpanded} aria-controls="session-list" onclick={() => (sessionsExpanded = !sessionsExpanded)}>
          {sessionsExpanded ? 'Mostrar menos sessões' : `Ver todas as ${sessions.length} sessões`}
        </button>
      {/if}
      {#if sessions.some((session) => session !== activeSession)}
        <button class="button danger" type="button" onclick={(event) => openDialog(otherSessionsDialog, event)}>Encerrar outras sessões</button>
      {/if}
    </div>
  </section>
  {/if}

  {#if view === 'privacy'}
  <section class="settings-card">
    <div class="card-head"><h3>Preferências de privacidade</h3><p>Escolha o que aparece no seu perfil público.</p><p class="hint">Perfil público: <a href={`/u/${member.username}`}>/u/{member.username}</a></p></div>
    <form method="POST" action="?/updateSettings" use:enhance={submit('settings')} class="settings-form privacy-form">
      <label class="toggle-row"><span><strong>Ocultar capas adultas (+18)</strong><small>Aplica desfoque nas capas de obras adultas em listas e catálogo.</small></span><input type="checkbox" name="blur_nsfw" bind:checked={blurNsfw} /></label>
      <label class="toggle-row"><span><strong>Exibir conquistas no Perfil Público</strong><small>Mostra suas conquistas desbloqueadas no perfil público.</small></span><input type="checkbox" name="privacy_show_achievements" bind:checked={privacyShowAchievements} /></label>
      <label class="toggle-row"><span><strong>Exibir cosméticos no Perfil Público</strong><small>Mostra sua vitrine de cosméticos no perfil público.</small></span><input type="checkbox" name="privacy_show_cosmetics" bind:checked={privacyShowCosmetics} /></label>
      <label class="toggle-row"><span><strong>Exibir favoritos no Perfil Público</strong><small>Mostra suas obras favoritas no perfil público.</small></span><input type="checkbox" name="privacy_show_favorites" bind:checked={privacyShowFavorites} /></label>
      <label class="toggle-row"><span><strong>Exibir últimas leituras no Perfil Público</strong><small>Mostra seu histórico recente de capítulos lidos.</small></span><input type="checkbox" name="privacy_show_reading_history" bind:checked={privacyShowReadingHistory} /></label>
      <label class="toggle-row"><span><strong>Exibir Vínculos e Títulos de Scans no Perfil</strong><small>Mostra no perfil público o seu título de Scan equipado e seus vínculos com equipes (não apaga seu título nem sua elegibilidade).</small></span><input type="checkbox" name="privacy_show_scans" bind:checked={privacyShowScans} /></label>
      <label for="scan-mode">Lista de Equipes no Perfil Público</label>
      <select id="scan-mode" name="privacy_scan_mode" bind:value={privacyScanMode}><option value="PRIMARY">Somente Equipe Principal</option><option value="ALL">Todas as Equipes</option></select>
      <button class="button" type="submit" disabled={pendingAction === 'settings'}>{pendingAction === 'settings' ? 'Salvando…' : 'Salvar configurações'}</button>
    </form>
  </section>
  {/if}
</div>

{#if recoveryCodes.length}
  <div
    class="recovery-modal"
    role="dialog"
    aria-modal="true"
    aria-labelledby="recovery-title"
    use:modalScrollLock={{ onClose: () => (recoveryCodes = []), syncViewport: false }}
  >
    <h3 id="recovery-title">Guarde seus códigos de recuperação</h3>
    <p>Estes códigos não serão mostrados novamente. Guarde-os em um local seguro.</p>
    <pre>{recoveryCodes.join('\n')}</pre>
    <div><button class="button compact secondary" type="button" onclick={() => copyText(recoveryCodes.join('\n'))}>Copiar códigos</button><button class="button compact" type="button" onclick={downloadCodes}>Baixar .txt</button><button class="button compact" type="button" onclick={() => recoveryCodes = []}>Concluído</button></div>
  </div>
{/if}

<dialog bind:this={disableDialog} aria-labelledby="disable-2fa-title">
  <h3 id="disable-2fa-title">Desativar 2FA?</h3><p>Isso remove a proteção extra e invalida os códigos de recuperação.</p>
  <form method="POST" action="?/disable2fa" use:enhance={submit('disable2fa', () => closeDialog(disableDialog))} class="settings-form">
    <label for="disable-password">Senha atual</label><input id="disable-password" name="currentPassword" type="password" autocomplete="current-password" required />
    <label for="disable-code">Código do autenticador ou código de recuperação</label><input id="disable-code" name="code" placeholder="123456 ou XXXX-XXXX" autocomplete="one-time-code" maxlength="12" required />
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
  .account-settings {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    align-items: start;
    gap: 1.1rem;
    color: var(--text, #f8fafc);
  }
  .account-settings .feedback {
    grid-column: 1 / -1;
  }
  .account-settings .settings-card.summary-strip,
  .account-settings .settings-card.sessions {
    grid-column: 1 / -1;
  }
  .account-settings.single-view {
    grid-template-columns: minmax(0, 1fr);
  }
  .settings-card {
    min-width: 0;
    align-self: start;
    padding: 1.35rem;
    border: 1px solid rgba(181, 154, 245, 0.22);
    border-radius: 16px;
    background: linear-gradient(180deg, rgba(24, 31, 54, 0.96) 0%, rgba(16, 21, 38, 0.98) 100%);
    box-shadow: 0 12px 30px rgba(4, 7, 17, 0.35);
    display: grid;
    gap: 1rem;
  }
  .settings-card.summary-strip {
    padding: 1rem 1.25rem;
    background: linear-gradient(135deg, rgba(35, 31, 68, 0.95) 0%, rgba(19, 25, 45, 0.98) 100%);
    border-color: rgba(181, 154, 245, 0.3);
  }
  .summary-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
    gap: 0.9rem;
  }
  .summary-item {
    min-width: 0;
    display: grid;
    gap: 0.3rem;
    padding: 0.8rem 0.95rem;
    border-radius: 12px;
    background: rgba(11, 15, 29, 0.55);
    border: 1px solid rgba(255, 255, 255, 0.08);
  }
  .summary-label {
    font-size: 0.75rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: #94a3b8;
  }
  .summary-value {
    font-size: 0.95rem;
    color: #f8fafc;
    overflow-wrap: break-word;
    word-break: normal;
    max-width: 100%;
  }
  .summary-pill {
    display: inline-block;
    width: fit-content;
    max-width: 100%;
    padding: 0.2rem 0.6rem;
    border-radius: 999px;
    font-size: 0.76rem;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .summary-pill.ok {
    background: rgba(16, 185, 129, 0.16);
    color: #6ee7b7;
    border: 1px solid rgba(16, 185, 129, 0.32);
  }
  .summary-pill.warn {
    background: rgba(245, 158, 11, 0.16);
    color: #fde68a;
    border: 1px solid rgba(245, 158, 11, 0.34);
  }
  .summary-pill.muted {
    background: rgba(148, 163, 184, 0.14);
    color: #cbd5e1;
    border: 1px solid rgba(148, 163, 184, 0.24);
  }
  .card-head {
    display: grid;
    gap: 0.35rem;
  }
  .sessions-head {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 1rem;
    flex-wrap: wrap;
  }
  .sessions-count {
    display: inline-block;
    margin-left: 0.4rem;
    padding: 0.08rem 0.55rem;
    border-radius: 999px;
    background: rgba(139, 92, 246, 0.25);
    color: #ede9fe;
    font-size: 0.8rem;
  }
  .disclosure {
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 12px;
    background: rgba(11, 15, 29, 0.55);
    overflow: hidden;
  }
  .disclosure > summary {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    min-height: 48px;
    padding: 0.85rem 1rem;
    font-weight: 650;
    font-size: 0.95rem;
    color: #f8fafc;
    cursor: pointer;
    list-style: none;
  }
  .disclosure > summary::-webkit-details-marker {
    display: none;
  }
  .disclosure > summary::after {
    content: '+';
    color: #c4b5fd;
    font-size: 1.15rem;
    line-height: 1;
  }
  .disclosure[open] > summary::after {
    content: '–';
  }
  .disclosure[open] > summary {
    border-bottom: 1px solid rgba(255, 255, 255, 0.1);
    background: rgba(139, 92, 246, 0.08);
  }
  .disclosure-body {
    display: grid;
    gap: 0.85rem;
    padding: 0.95rem 1rem 1.05rem;
  }
  .disclosure > summary:focus-visible {
    outline: 2px solid var(--purple, #8b5cf6);
    outline-offset: -2px;
  }
  .inline-callout {
    display: grid;
    gap: 0.65rem;
    padding: 0.85rem;
    border-radius: 10px;
    background: rgba(139, 92, 246, 0.1);
    border: 1px solid rgba(167, 139, 250, 0.3);
    font-size: 0.88rem;
    color: #e2e8f0;
  }
  .inline-callout.warn,
  .inline-notice.warn {
    background: rgba(245, 158, 11, 0.12);
    border: 1px solid rgba(245, 158, 11, 0.35);
    color: #fef3c7;
  }
  .inline-notice {
    padding: 0.7rem 0.85rem;
    border-radius: 10px;
    background: rgba(99, 102, 241, 0.12);
    border: 1px solid rgba(129, 140, 248, 0.28);
    color: #e0e7ff;
    font-size: 0.86rem;
    line-height: 1.45;
  }
  .callout-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .inline-revert-form {
    display: grid;
    gap: 0.5rem;
  }
  h3,
  h4,
  p {
    margin: 0;
  }
  h3 {
    font-size: 1.12rem;
    color: #f8fafc;
  }
  h4 {
    font-size: 0.98rem;
    color: #f1f5f9;
  }
  .card-head > p,
  .sessions-head p,
  .hint,
  small {
    color: #cbd5e1;
    font-size: 0.88rem;
    line-height: 1.5;
  }
  .hint a {
    color: #c4b5fd;
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  .settings-stack,
  .settings-form,
  .totp-setup {
    display: grid;
    gap: 0.7rem;
  }
  label {
    font-weight: 650;
    font-size: 0.88rem;
    color: #e2e8f0;
  }
  input:not([type=checkbox]):not([type=radio]),
  select {
    box-sizing: border-box;
    width: 100%;
    min-height: 46px;
    padding: 11px 14px;
    font: inherit;
    font-size: 16px;
    color: #f8fafc;
    background: rgba(10, 14, 26, 0.78);
    border: 1px solid rgba(181, 154, 245, 0.26);
    border-radius: 10px;
  }
  select {
    appearance: none;
    padding-right: 2.5rem;
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='18' height='18' viewBox='0 0 24 24' fill='none' stroke='%23cbd5e1' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E");
    background-repeat: no-repeat;
    background-position: right 0.85rem center;
    background-size: 1rem 1rem;
  }
  input:not([type=checkbox]):not([type=radio])::placeholder {
    color: #94a3b8;
    opacity: 0.8;
  }
  input:not([type=checkbox]):not([type=radio]):focus,
  select:focus {
    outline: 2px solid var(--purple, #8b5cf6);
    outline-offset: 1px;
    border-color: transparent;
  }
  button:focus-visible,
  a:focus-visible {
    outline: 2px solid var(--purple, #8b5cf6);
    outline-offset: 2px;
  }
  .pw-wrap {
    position: relative;
  }
  .pw-wrap input {
    min-width: 0;
    padding-right: 5.5rem;
  }
  .pw-wrap button {
    position: absolute;
    right: 8px;
    top: 50%;
    transform: translateY(-50%);
    min-height: auto;
    padding: 8px 10px;
    border: 0;
    background: transparent;
    color: #cbd5e1;
    cursor: pointer;
    font-size: 0.82rem;
    font-weight: 600;
  }
  .username-wrap {
    display: flex;
    align-items: center;
    box-sizing: border-box;
    width: 100%;
    min-height: 46px;
    background: rgba(10, 14, 26, 0.78);
    border: 1px solid rgba(181, 154, 245, 0.26);
    border-radius: 10px;
    overflow: hidden;
  }
  .username-wrap:focus-within {
    outline: 2px solid var(--purple, #8b5cf6);
    outline-offset: 1px;
    border-color: transparent;
  }
  .username-wrap span {
    flex: 0 0 auto;
    display: inline-flex;
    align-items: center;
    padding: 0 4px 0 14px;
    color: #94a3b8;
    font-size: 16px;
    font-weight: 600;
    line-height: 1;
    user-select: none;
    pointer-events: none;
  }
  .username-wrap input:not([type=checkbox]):not([type=radio]) {
    flex: 1 1 auto;
    min-width: 0;
    width: auto;
    min-height: 44px;
    padding: 11px 14px 11px 2px;
    background: transparent;
    border: 0;
    border-radius: 0;
  }
  .username-wrap input:not([type=checkbox]):not([type=radio]):focus {
    outline: none;
    border-color: transparent;
  }
  .secret-box,
  .dialog-actions,
  .recovery-modal > div {
    display: flex;
    gap: 0.5rem;
    align-items: center;
    flex-wrap: wrap;
  }
  .button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: 44px;
    padding: 0.65rem 1.05rem;
    border-radius: 10px;
    border: 1px solid rgba(139, 92, 246, 0.55);
    background: linear-gradient(135deg, #7c3aed 0%, #6d28d9 100%);
    color: #ffffff;
    font: inherit;
    font-size: 0.9rem;
    font-weight: 700;
    cursor: pointer;
    transition: transform 0.15s ease, filter 0.15s ease;
  }
  .button.compact {
    min-height: 40px;
    padding: 0.5rem 0.9rem;
    font-size: 0.85rem;
  }
  .button:hover:not(:disabled) {
    filter: brightness(1.08);
  }
  .button:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
  .button.secondary {
    background: rgba(30, 41, 59, 0.85);
    border: 1px solid rgba(181, 154, 245, 0.28);
    color: #f8fafc;
  }
  .button.danger {
    background: rgba(153, 27, 27, 0.85);
    border: 1px solid rgba(248, 113, 113, 0.45);
    color: #fee2e2;
  }
  .button.danger-outline {
    background: rgba(127, 29, 29, 0.28);
    border: 1px solid rgba(248, 113, 113, 0.45);
    color: #fecaca;
  }
  .feedback,
  .field-error {
    padding: 0.8rem 0.95rem;
    border-radius: 10px;
    font-size: 0.9rem;
  }
  .feedback.error,
  .field-error {
    color: #fecaca;
    background: rgba(127, 29, 29, 0.52);
    border: 1px solid rgba(248, 113, 113, 0.35);
  }
  .feedback.success {
    color: #bbf7d0;
    background: rgba(6, 78, 59, 0.56);
    border: 1px solid rgba(52, 211, 153, 0.35);
  }
  .field-error {
    padding: 0.45rem 0.7rem;
    font-size: 0.84rem;
  }
  .username-available {
    color: #86efac;
    font-size: 0.88rem;
    font-weight: 600;
  }
  .totp-status-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    flex-wrap: wrap;
  }
  .recovery-counter {
    font-size: 0.85rem;
    color: #cbd5e1;
  }
  .recovery-counter.low {
    color: #fde68a;
  }
  .active-badge,
  .current-device {
    width: max-content;
    padding: 0.25rem 0.65rem;
    border-radius: 999px;
    color: #ede9fe;
    background: rgba(124, 58, 237, 0.35);
    border: 1px solid rgba(167, 139, 250, 0.45);
    font-size: 0.78rem;
    font-weight: 700;
  }
  .current-device {
    margin-left: 0;
    white-space: nowrap;
    display: inline-block;
    vertical-align: middle;
  }
  .secret-box {
    padding: 0.6rem 0.75rem;
    background: rgba(8, 11, 22, 0.85);
    border: 1px solid rgba(181, 154, 245, 0.24);
    border-radius: 10px;
  }
  .secret-box code {
    overflow-wrap: anywhere;
    flex: 1;
    color: #f8fafc;
    font-size: 0.9rem;
  }
  .totp-setup :global(svg) {
    max-width: 220px;
    background: #ffffff;
    border-radius: 10px;
    padding: 0.55rem;
  }
  .session-list {
    display: grid;
    gap: 0.75rem;
  }
  .session-row {
    display: flex;
    justify-content: space-between;
    gap: 0.75rem;
    align-items: center;
    padding: 0.85rem 0.95rem;
    border-radius: 12px;
    background: rgba(11, 15, 29, 0.52);
    border: 1px solid rgba(255, 255, 255, 0.08);
  }
  .session-row.is-current {
    border-color: rgba(167, 139, 250, 0.4);
    background: rgba(91, 33, 182, 0.14);
  }
  .session-row strong {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.4rem;
    color: #f8fafc;
  }
  .session-row div {
    display: grid;
    gap: 0.25rem;
    min-width: 0;
  }
  .session-row span {
    color: #cbd5e1;
    font-size: 0.84rem;
    overflow-wrap: anywhere;
  }
  .sessions-footer-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.65rem;
  }
  .toggle-row {
    display: flex;
    justify-content: space-between;
    gap: 1rem;
    align-items: center;
    min-height: 54px;
    padding: 0.85rem 0.95rem;
    border-radius: 12px;
    background: rgba(11, 15, 29, 0.45);
    border: 1px solid rgba(255, 255, 255, 0.08);
    cursor: pointer;
  }
  .toggle-row span {
    display: grid;
    gap: 0.2rem;
    min-width: 0;
  }
  .toggle-row strong {
    color: #f8fafc;
    font-size: 0.92rem;
  }
  .toggle-row input {
    appearance: none;
    width: 46px;
    height: 26px;
    min-height: 26px;
    flex: 0 0 46px;
    margin: 0;
    border-radius: 999px;
    background: radial-gradient(circle at 13px center, #fff 8.5px, transparent 9.5px), #475569;
    border: 0;
    cursor: pointer;
    transition: background 0.2s ease;
  }
  .toggle-row input:checked {
    background: radial-gradient(circle at 33px center, #fff 8.5px, transparent 9.5px), var(--purple, #8b5cf6);
  }
  .recovery-modal {
    position: fixed;
    z-index: var(--z-modal, 2000);
    inset: 50% auto auto 50%;
    transform: translate(-50%, -50%);
    width: min(32rem, calc(100vw - 2rem));
    max-height: min(92dvh, 640px);
    overflow-y: auto;
    overscroll-behavior: contain;
    display: grid;
    gap: 1rem;
    padding: 1.35rem;
    border: 1px solid rgba(167, 139, 250, 0.65);
    border-radius: 16px;
    background: #13182b;
    color: #f8fafc;
    box-shadow: 0 22px 64px rgba(0, 0, 0, 0.72);
  }
  pre {
    margin: 0;
    padding: 1rem;
    overflow: auto;
    background: #0a0d18;
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 10px;
    color: #f8fafc;
  }
  dialog {
    z-index: var(--z-modal, 2000);
    max-width: min(30rem, calc(100vw - 2rem));
    max-height: min(92dvh, 680px);
    overflow-y: auto;
    overscroll-behavior: contain;
    color: #f8fafc;
    background: #13182b;
    border: 1px solid rgba(181, 154, 245, 0.32);
    border-radius: 16px;
    padding: 1.35rem;
  }
  dialog::backdrop {
    background: rgba(5, 7, 15, 0.78);
    backdrop-filter: blur(4px);
  }
  dialog .settings-form {
    margin-top: 1rem;
  }
  .dialog-actions {
    justify-content: flex-end;
    margin-top: 1rem;
  }
  @media (max-width: 760px) {
    .account-settings,
    .summary-grid {
      grid-template-columns: 1fr;
    }
    .account-settings .settings-card.sessions,
    .account-settings .settings-card.summary-strip {
      grid-column: auto;
    }
  }
  @media (min-width: 900px) {
    .settings-card.sessions .session-list {
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.85rem;
    }
  }
  @media (max-width: 640px) {
    .account-settings {
      gap: 0.85rem;
    }
    .settings-card {
      padding: 1rem;
      border-radius: 14px;
    }
    .toggle-row {
      gap: 0.7rem;
      padding: 0.75rem 0.8rem;
    }
    .card-head > p,
    .hint,
    small {
      font-size: 0.84rem;
      line-height: 1.4;
    }
    .disclosure > summary {
      padding: 0.8rem 0.9rem;
    }
    .disclosure-body {
      padding: 0.85rem 0.9rem 0.95rem;
    }
  }
  @media (max-width: 480px) {
    .session-row,
    .secret-box,
    .dialog-actions,
    .recovery-modal > div,
    .sessions-footer-actions {
      align-items: stretch;
      flex-direction: column;
    }
    .session-row .button,
    .sessions-footer-actions .button,
    .callout-actions form,
    .callout-actions .button {
      width: 100%;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    *,
    ::before,
    ::after {
      scroll-behavior: auto !important;
      transition: none !important;
      animation: none !important;
    }
  }
</style>
