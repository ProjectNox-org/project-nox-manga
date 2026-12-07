<script lang="ts">
  import { enhance } from '$app/forms';
  import {
    Sparkles,
    BookOpen,
    ShieldCheck,
    Trophy,
    Bell,
    Eye,
    EyeOff,
    CheckCircle2,
    AlertCircle,
    Loader2,
    Lock,
    User,
    AtSign,
    Mail,
    ArrowRight,
    ArrowLeft,
    KeyRound
  } from '@lucide/svelte';

  let { data, form } = $props();
  let busy = $state(false);
  let showPassword = $state(false);
  let showPasswordConfirm = $state(false);
  let capsLockOn = $state(false);
  let clientError = $state('');

  // Shared & mode-specific reactive fields
  let identifier = $state('');
  let displayName = $state('');
  let username = $state('');
  let email = $state('');
  let emailConfirm = $state('');
  let password = $state('');
  let passwordConfirm = $state('');
  let acceptTerms = $state(false);

  let usernameStatus = $state<'idle' | 'checking' | 'available' | 'error'>('idle');
  let usernameMessage = $state('');
  let checkTimer: ReturnType<typeof setTimeout> | null = null;
  let resendCooldown = $state(0);
  let resendTimer: ReturnType<typeof setInterval> | null = null;

  // Clear local validation error when switching auth routes
  $effect(() => {
    void data.mode;
    clientError = '';
  });

  let emailsMatch = $derived(
    !emailConfirm || email.trim().toLowerCase() === emailConfirm.trim().toLowerCase()
  );
  let passwordsMatch = $derived(!passwordConfirm || password === passwordConfirm);
  let passwordMeetsMin = $derived(password.length === 0 || password.length >= 10);

  const MODE_TITLES: Record<string, string> = {
    entrar: 'Entrar na sua conta',
    cadastrar: 'Criar conta no Project Nox',
    recuperar: 'Recuperar acesso',
    redefinir: 'Definir nova senha'
  };
  let title = $derived(MODE_TITLES[String(data.mode || '')] ?? 'Project Nox');

  let displayNotice = $derived(form?.message || data.error || data.notice || '');
  let displayNoticeSuccess = $derived(Boolean(form?.success || (!form?.message && !data.error && data.notice)));

  function handleKeydown(e: KeyboardEvent) {
    if (typeof e.getModifierState === 'function') {
      capsLockOn = e.getModifierState('CapsLock');
    }
  }

  function onUsernameInput(e: Event) {
    const target = e.target as HTMLInputElement;
    const sanitized = target.value.replace(/^@+/, '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 30);
    username = sanitized;
    target.value = sanitized;
    clientError = '';

    if (checkTimer) clearTimeout(checkTimer);

    if (!sanitized) {
      usernameStatus = 'idle';
      usernameMessage = '';
      return;
    }

    if (sanitized.length < 3) {
      usernameStatus = 'error';
      usernameMessage = 'Mínimo de 3 caracteres.';
      return;
    }

    usernameStatus = 'checking';
    usernameMessage = 'Verificando...';

    checkTimer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/auth/check-username?username=${encodeURIComponent(sanitized)}`);
        const json = await res.json();
        if (json.available) {
          usernameStatus = 'available';
          usernameMessage = `@${sanitized} disponível`;
        } else {
          usernameStatus = 'error';
          usernameMessage = json.reason || 'Handle indisponível.';
        }
      } catch {
        usernameStatus = 'error';
        usernameMessage = 'Erro ao verificar disponibilidade.';
      }
    }, 280);
  }

  function startResendCooldown() {
    if (resendTimer) clearInterval(resendTimer);
    resendCooldown = 30;
    resendTimer = setInterval(() => {
      resendCooldown -= 1;
      if (resendCooldown <= 0 && resendTimer) {
        clearInterval(resendTimer);
        resendTimer = null;
      }
    }, 1000);
  }

  function validateSubmit(event: SubmitEvent) {
    clientError = '';

    if (data.mode === 'entrar') {
      if (!identifier.trim()) {
        event.preventDefault();
        clientError = 'Informe seu e-mail ou @usuário.';
        return;
      }
      if (!password) {
        event.preventDefault();
        clientError = 'Informe sua senha para entrar.';
        return;
      }
      return;
    }

    if (data.mode === 'cadastrar') {
      if (displayName.trim().length < 2 || displayName.trim().length > 50) {
        event.preventDefault();
        clientError = 'Informe um nome de exibição entre 2 e 50 caracteres.';
        return;
      }
      if (!username || username.length < 3) {
        event.preventDefault();
        usernameStatus = 'error';
        usernameMessage = 'Informe um @handle com pelo menos 3 caracteres.';
        clientError = 'Escolha um @handle válido para continuar.';
        return;
      }
      if (usernameStatus !== 'available') {
        event.preventDefault();
        clientError =
          usernameStatus === 'checking'
            ? 'Aguarde a verificação de disponibilidade do @handle.'
            : usernameMessage || 'Escolha um @handle disponível.';
        return;
      }
      if (email.trim().toLowerCase() !== emailConfirm.trim().toLowerCase()) {
        event.preventDefault();
        clientError = 'Os dois campos de e-mail precisam ser iguais.';
        return;
      }
      if (password.length < 10) {
        event.preventDefault();
        clientError = 'Use uma senha com pelo menos 10 caracteres.';
        return;
      }
      if (password !== passwordConfirm) {
        event.preventDefault();
        clientError = 'As duas senhas digitadas precisam ser iguais.';
        return;
      }
      if (!acceptTerms) {
        event.preventDefault();
        clientError = 'Você precisa aceitar os Termos de Uso para criar sua conta.';
        return;
      }
      return;
    }

    if (data.mode === 'redefinir') {
      if (password.length < 10) {
        event.preventDefault();
        clientError = 'Use uma senha com pelo menos 10 caracteres.';
        return;
      }
      if (password !== passwordConfirm) {
        event.preventDefault();
        clientError = 'As duas senhas digitadas precisam ser iguais.';
      }
    }
  }
</script>

<svelte:head>
  <title>{title} | Project Nox</title>
  <meta name="robots" content="noindex" />
</svelte:head>

<div class="auth-page-wrapper">
  <div class="auth-ambient" aria-hidden="true"></div>

  <div class="auth-grid-container">
    <!-- Left: Editorial Identity & Platform Highlights -->
    <aside class="auth-branding-col">
      <a href="/" class="brand-pill">
        <Sparkles size={14} />
        <span>PROJECT NOX</span>
      </a>

      <h1 class="brand-headline">
        Sua leitura,<br />
        <span class="gradient-text">do seu jeito.</span>
      </h1>

      <p class="brand-subtext">
        Acesse sua biblioteca sincronizada, acompanhe seus lançamentos favoritos e personalize seu perfil na comunidade.
      </p>

      <div class="platform-perks-list">
        <div class="perk-item">
          <div class="perk-icon-wrap">
            <BookOpen size={18} />
          </div>
          <div class="perk-content">
            <h3 class="perk-title">Progresso sempre salvo</h3>
            <p class="perk-desc">Retome exatamente da página onde parou, no computador ou no celular.</p>
          </div>
        </div>

        <div class="perk-item">
          <div class="perk-icon-wrap">
            <Trophy size={18} />
          </div>
          <div class="perk-content">
            <h3 class="perk-title">Identidade única e cosméticos</h3>
            <p class="perk-desc">Escolha um nome de exibição livre e um @handle exclusivo na comunidade.</p>
          </div>
        </div>

        <div class="perk-item">
          <div class="perk-icon-wrap">
            <Bell size={18} />
          </div>
          <div class="perk-content">
            <h3 class="perk-title">Avisos em tempo real</h3>
            <p class="perk-desc">Saiba na hora quando novos capítulos das suas obras entrarem no ar.</p>
          </div>
        </div>

        <div class="perk-item">
          <div class="perk-icon-wrap">
            <ShieldCheck size={18} />
          </div>
          <div class="perk-content">
            <h3 class="perk-title">Conta protegida</h3>
            <p class="perk-desc">Suporte a verificação em duas etapas e controle completo das sessões ativas.</p>
          </div>
        </div>
      </div>
    </aside>

    <!-- Right: Focused Auth Card -->
    <main class="auth-form-col">
      <section class="auth-card-glass">
        {#if data.mode === 'entrar' || data.mode === 'cadastrar'}
          <nav class="auth-mode-tabs" aria-label="Alternar entre entrar e cadastrar">
            <a href="/entrar" class="mode-tab" class:active={data.mode === 'entrar'}>Entrar</a>
            <a href="/cadastrar" class="mode-tab" class:active={data.mode === 'cadastrar'}>Criar conta</a>
          </nav>
        {:else}
          <a href="/entrar" class="back-pill">
            <ArrowLeft size={14} />
            <span>Voltar para o login</span>
          </a>
        {/if}

        <header class="auth-card-header">
          <h2 class="auth-card-title">{title}</h2>
          <p class="auth-card-subtitle">
            {#if data.mode === 'entrar'}
              Use seu e-mail ou seu @usuário exclusivo para acessar sua biblioteca.
            {:else if data.mode === 'cadastrar'}
              Preencha seus dados abaixo. Confirmaremos seu e-mail antes do primeiro acesso.
            {:else if data.mode === 'recuperar'}
              Informe o e-mail cadastrado e enviaremos um link seguro válido por 1 hora.
            {:else}
              Escolha uma nova senha forte com pelo menos 10 caracteres.
            {/if}
          </p>
        </header>

        {#if clientError || displayNotice}
          <div
            class="auth-alert"
            class:success={!clientError && displayNoticeSuccess}
            class:error={Boolean(clientError) || !displayNoticeSuccess}
            role="status"
            aria-live="polite"
          >
            {#if !clientError && displayNoticeSuccess}
              <CheckCircle2 size={18} class="alert-icon" />
            {:else}
              <AlertCircle size={18} class="alert-icon" />
            {/if}
            <div class="alert-text">{clientError || displayNotice}</div>
          </div>
        {/if}

        {#if data.mode === 'entrar' && form?.unconfirmed}
          <section class="confirmation-state" aria-labelledby="unconfirmed-title">
            <div class="confirmation-icon"><Mail size={22} /></div>
            <h3 id="unconfirmed-title">Verifique seu e-mail</h3>
            <p>Sua conta já foi criada, mas falta confirmar seu endereço pelo link enviado ao seu e-mail.</p>
            <form
              method="POST"
              class="resend-form"
              use:enhance={() => {
                busy = true;
                return async ({ update, result }) => {
                  try {
                    await update();
                    if (result.type === 'success') startResendCooldown();
                  } finally {
                    busy = false;
                  }
                };
              }}
            >
              <input type="hidden" name="intent" value="resend_confirmation" />
              <input type="hidden" name="email" value={form.email || identifier} />
              <button class="btn-secondary-auth" type="submit" disabled={busy || resendCooldown > 0}>
                {#if resendCooldown > 0}Reenviar em {resendCooldown}s{:else}Reenviar e-mail de verificação{/if}
              </button>
            </form>
          </section>
        {/if}

        {#if data.mode === 'cadastrar' && form?.success}
          <section class="confirmation-state confirmation-done" aria-labelledby="confirmation-title">
            <div class="confirmation-icon"><Mail size={24} /></div>
            <h3 id="confirmation-title">Confira seu e-mail</h3>
            <p>
              Enviamos o link de ativação para
              <strong>{email || 'seu endereço cadastrado'}</strong>. Abra a mensagem mais recente para ativar a conta.
            </p>
            <p class="field-hint">Não encontrou na caixa principal? Confira a aba de spam ou promoções.</p>
            <form
              method="POST"
              class="resend-form"
              use:enhance={() => {
                busy = true;
                return async ({ update, result }) => {
                  try {
                    await update();
                    if (result.type === 'success') startResendCooldown();
                  } finally {
                    busy = false;
                  }
                };
              }}
            >
              <input type="hidden" name="intent" value="resend_confirmation" />
              <input type="hidden" name="email" value={email} />
              <button class="btn-secondary-auth" type="submit" disabled={busy || resendCooldown > 0}>
                {#if resendCooldown > 0}Reenviar em {resendCooldown}s{:else}Reenviar e-mail de confirmação{/if}
              </button>
            </form>
            <div class="confirmation-actions">
              <a href="/cadastrar" class="switch-link" data-sveltekit-reload>Cadastrar outro e-mail</a>
              <span class="dot-sep" aria-hidden="true">·</span>
              <a href="/entrar" class="switch-link">Ir para o login</a>
            </div>
          </section>
        {:else if data.mode === 'recuperar' && form?.success}
          <section class="confirmation-state confirmation-done" aria-labelledby="recovery-sent-title">
            <div class="confirmation-icon"><KeyRound size={24} /></div>
            <h3 id="recovery-sent-title">Verifique sua caixa de entrada</h3>
            <p>
              Se existir uma conta associada a este e-mail, você receberá um link para criar uma nova senha.
            </p>
            <a href="/entrar" class="btn-submit-auth link-btn">
              <span>Voltar para o login</span>
              <ArrowRight size={17} />
            </a>
          </section>
        {:else if data.mode === 'redefinir' && form?.success}
          <section class="confirmation-state confirmation-done" aria-labelledby="reset-done-title">
            <div class="confirmation-icon"><CheckCircle2 size={24} /></div>
            <h3 id="reset-done-title">Senha atualizada</h3>
            <p>Suas sessões anteriores foram encerradas por segurança. Já pode entrar com a nova senha.</p>
            <a href="/entrar" class="btn-submit-auth link-btn">
              <span>Entrar com a nova senha</span>
              <ArrowRight size={17} />
            </a>
          </section>
        {:else if form?.step === '2fa' || data.pending2fa}
          <form
            method="POST"
            class="auth-form-body"
            use:enhance={() => {
              busy = true;
              clientError = '';
              return async ({ update }) => {
                try {
                  await update();
                } finally {
                  busy = false;
                }
              };
            }}
          >
            <input type="hidden" name="intent" value="verify_2fa" />
            <div class="form-group">
              <label for="totp" class="input-label">
                <ShieldCheck size={15} />
                <span>Confirmação em duas etapas</span>
              </label>
              <div class="input-wrap">
                <input
                  id="totp"
                  name="code"
                  type="text"
                  autocomplete="one-time-code"
                  autocapitalize="characters"
                  maxlength="9"
                  required
                  placeholder="000000 ou XXXX-XXXX"
                  class="custom-input"
                />
              </div>
              <span class="field-hint">
                Digite o código de 6 dígitos do aplicativo autenticador ou um código de recuperação.
              </span>
            </div>
            <button class="btn-submit-auth" type="submit" disabled={busy}>
              {#if busy}
                <Loader2 size={18} class="spin-icon" />
                <span>Verificando...</span>
              {:else}
                <span>Confirmar e entrar</span>
                <ArrowRight size={17} />
              {/if}
            </button>
          </form>
        {:else}
          <form
            method="POST"
            onsubmit={validateSubmit}
            use:enhance={() => {
              busy = true;
              return async ({ update }) => {
                try {
                  await update();
                } finally {
                  busy = false;
                }
              };
            }}
            class="auth-form-body"
          >
            {#if data.mode === 'cadastrar'}
              <!-- Display Name -->
              <div class="form-group">
                <label for="displayName" class="input-label">
                  <User size={15} />
                  <span>Nome de exibição</span>
                </label>
                <div class="input-wrap">
                  <input
                    id="displayName"
                    type="text"
                    name="displayName"
                    bind:value={displayName}
                    oninput={() => (clientError = '')}
                    required
                    minlength="2"
                    maxlength="50"
                    autocomplete="name"
                    placeholder="Ex: Maria Silva"
                    class="custom-input"
                  />
                </div>
                <span class="field-hint">
                  Nome público exibido no seu perfil e nos comentários (não é usado para login).
                </span>
              </div>

              <!-- Exclusive Handle (@) -->
              <div class="form-group">
                <div class="label-row">
                  <label for="username" class="input-label">
                    <AtSign size={15} />
                    <span>Handle exclusivo</span>
                  </label>
                  {#if usernameStatus === 'checking'}
                    <span class="status-indicator checking">
                      <Loader2 size={13} class="spin-icon" />
                      <span>Verificando...</span>
                    </span>
                  {:else if usernameStatus === 'available'}
                    <span class="status-indicator available">
                      <CheckCircle2 size={13} />
                      <span>Disponível</span>
                    </span>
                  {:else if usernameStatus === 'error'}
                    <span class="status-indicator error">
                      <AlertCircle size={13} />
                      <span>{usernameMessage}</span>
                    </span>
                  {/if}
                </div>

                <div class="input-wrap has-prefix">
                  <span class="input-prefix" aria-hidden="true">@</span>
                  <input
                    id="username"
                    type="text"
                    name="username"
                    value={username}
                    oninput={onUsernameInput}
                    required
                    aria-required="true"
                    minlength="3"
                    maxlength="30"
                    pattern="[a-z0-9_]+"
                    autocomplete="username"
                    placeholder="seuusuario"
                    class="custom-input with-prefix"
                    class:valid={usernameStatus === 'available'}
                    class:invalid={usernameStatus === 'error'}
                  />
                </div>
                <span class="field-hint">
                  Identificador único e exclusivo da sua conta (3–30 caracteres: letras minúsculas, números e _). Pode ser usado para entrar.
                </span>
              </div>

              <!-- Email + Confirm Email -->
              <div class="form-group">
                <label for="email" class="input-label">
                  <Mail size={15} />
                  <span>E-mail</span>
                </label>
                <div class="input-wrap">
                  <input
                    id="email"
                    type="email"
                    name="email"
                    bind:value={email}
                    oninput={() => (clientError = '')}
                    required
                    maxlength="254"
                    autocomplete="email"
                    placeholder="voce@exemplo.com"
                    class="custom-input"
                  />
                </div>
              </div>

              <div class="form-group">
                <div class="label-row">
                  <label for="emailConfirm" class="input-label">
                    <Mail size={15} />
                    <span>Confirmar e-mail</span>
                  </label>
                  {#if emailConfirm && !emailsMatch}
                    <span class="status-indicator error">E-mails diferentes</span>
                  {/if}
                </div>
                <div class="input-wrap">
                  <input
                    id="emailConfirm"
                    type="email"
                    name="emailConfirm"
                    bind:value={emailConfirm}
                    oninput={() => (clientError = '')}
                    required
                    maxlength="254"
                    autocomplete="email"
                    placeholder="Repita seu e-mail"
                    class="custom-input"
                    class:invalid={Boolean(emailConfirm && !emailsMatch)}
                    class:valid={Boolean(emailConfirm && emailsMatch && email)}
                  />
                </div>
              </div>
            {:else if data.mode === 'entrar'}
              <!-- Login Identifier: Email or Exclusive Handle -->
              <div class="form-group">
                <label for="email" class="input-label">
                  <User size={15} />
                  <span>E-mail ou @usuário</span>
                </label>
                <div class="input-wrap">
                  <input
                    id="email"
                    type="text"
                    name="email"
                    bind:value={identifier}
                    oninput={() => (clientError = '')}
                    required
                    maxlength="254"
                    inputmode="email"
                    autocapitalize="none"
                    autocorrect="off"
                    autocomplete="username"
                    placeholder="E-mail ou @handle"
                    class="custom-input"
                  />
                </div>
                <span class="field-hint">
                  Entre com seu e-mail cadastrado ou seu @handle exclusivo (com ou sem @).
                </span>
              </div>
            {:else if data.mode === 'recuperar'}
              <!-- Recovery Email -->
              <div class="form-group">
                <label for="email" class="input-label">
                  <Mail size={15} />
                  <span>E-mail cadastrado</span>
                </label>
                <div class="input-wrap">
                  <input
                    id="email"
                    type="email"
                    name="email"
                    bind:value={email}
                    oninput={() => (clientError = '')}
                    required
                    maxlength="254"
                    autocomplete="email"
                    placeholder="voce@exemplo.com"
                    class="custom-input"
                  />
                </div>
              </div>
            {/if}

            {#if data.mode !== 'recuperar'}
              <!-- Password (no minlength="10" on login!) -->
              <div class="form-group">
                <div class="label-row">
                  <label for="password" class="input-label">
                    <Lock size={15} />
                    <span>{data.mode === 'redefinir' ? 'Nova senha' : 'Senha'}</span>
                  </label>
                  {#if capsLockOn}
                    <span class="caps-warning">
                      <AlertCircle size={12} />
                      <span>Caps Lock ativo</span>
                    </span>
                  {/if}
                </div>

                <div class="input-wrap has-suffix">
                  <input
                    id="password"
                    type={showPassword ? 'text' : 'password'}
                    name="password"
                    bind:value={password}
                    oninput={() => (clientError = '')}
                    required
                    minlength={data.mode === 'entrar' ? undefined : 10}
                    maxlength="128"
                    onkeydown={handleKeydown}
                    autocomplete={data.mode === 'entrar' ? 'current-password' : 'new-password'}
                    placeholder={data.mode === 'entrar' ? 'Digite sua senha' : 'Mínimo de 10 caracteres'}
                    class="custom-input with-suffix"
                    class:invalid={data.mode !== 'entrar' && Boolean(password) && !passwordMeetsMin}
                  />
                  <button
                    type="button"
                    class="btn-toggle-password"
                    onclick={() => (showPassword = !showPassword)}
                    aria-label={showPassword ? 'Ocultar senha' : 'Exibir senha'}
                  >
                    {#if showPassword}
                      <EyeOff size={17} />
                    {:else}
                      <Eye size={17} />
                    {/if}
                  </button>
                </div>

                {#if data.mode === 'cadastrar' || data.mode === 'redefinir'}
                  <span class="field-hint">
                    Use pelo menos 10 caracteres (letras, números ou símbolos).
                  </span>
                {/if}
              </div>

              {#if data.mode === 'cadastrar' || data.mode === 'redefinir'}
                <!-- Confirm Password -->
                <div class="form-group">
                  <div class="label-row">
                    <label for="passwordConfirm" class="input-label">
                      <Lock size={15} />
                      <span>{data.mode === 'redefinir' ? 'Confirmar nova senha' : 'Confirmar senha'}</span>
                    </label>
                    {#if passwordConfirm && !passwordsMatch}
                      <span class="status-indicator error">Senhas diferentes</span>
                    {/if}
                  </div>
                  <div class="input-wrap has-suffix">
                    <input
                      id="passwordConfirm"
                      type={showPasswordConfirm ? 'text' : 'password'}
                      name="passwordConfirm"
                      bind:value={passwordConfirm}
                      oninput={() => (clientError = '')}
                      required
                      minlength="10"
                      maxlength="128"
                      onkeydown={handleKeydown}
                      autocomplete="new-password"
                      placeholder="Repita a senha digitada"
                      class="custom-input with-suffix"
                      class:invalid={Boolean(passwordConfirm && !passwordsMatch)}
                      class:valid={Boolean(passwordConfirm && passwordsMatch && password.length >= 10)}
                    />
                    <button
                      type="button"
                      class="btn-toggle-password"
                      onclick={() => (showPasswordConfirm = !showPasswordConfirm)}
                      aria-label={showPasswordConfirm ? 'Ocultar confirmação de senha' : 'Exibir confirmação de senha'}
                    >
                      {#if showPasswordConfirm}
                        <EyeOff size={17} />
                      {:else}
                        <Eye size={17} />
                      {/if}
                    </button>
                  </div>
                </div>
              {/if}
            {/if}

            {#if data.mode === 'entrar'}
              <div class="forgot-row">
                <a class="forgot-link" href="/recuperar">Esqueci minha senha</a>
              </div>
            {/if}

            {#if data.mode === 'cadastrar'}
              <div class="terms-consent-box">
                <label class="terms-check-label" for="acceptTerms">
                  <input
                    id="acceptTerms"
                    type="checkbox"
                    name="acceptTerms"
                    value="on"
                    bind:checked={acceptTerms}
                    onchange={() => (clientError = '')}
                    required
                    aria-required="true"
                    class="terms-checkbox"
                  />
                  <span class="terms-check-text">
                    Li e aceito os
                    <a href="/termos" target="_blank" rel="noopener noreferrer" class="legal-inline-link">Termos de Uso</a>
                    do Project Nox.
                  </span>
                </label>
                <p class="legal-disclosure">
                  Ao criar sua conta, você declara ciência da
                  <a href="/privacidade" target="_blank" rel="noopener noreferrer" class="legal-inline-link">Política de Privacidade</a>
                  e concorda em receber e-mails essenciais da conta (confirmação, recuperação e alertas de segurança) e avisos operacionais caso integre Staff ou Scans. Não enviamos marketing.
                </p>
              </div>
            {/if}

            <button
              type="submit"
              class="btn-submit-auth"
              disabled={busy || (data.mode === 'cadastrar' && usernameStatus === 'checking')}
            >
              {#if busy}
                <Loader2 size={18} class="spin-icon" />
                <span>Processando...</span>
              {:else if data.mode === 'entrar'}
                <span>Entrar na Nox</span>
                <ArrowRight size={17} />
              {:else if data.mode === 'cadastrar'}
                <span>Criar minha conta</span>
                <ArrowRight size={17} />
              {:else if data.mode === 'recuperar'}
                <span>Enviar link de recuperação</span>
                <ArrowRight size={17} />
              {:else}
                <span>Salvar nova senha</span>
                <ArrowRight size={17} />
              {/if}
            </button>
          </form>
        {/if}

        <footer class="auth-card-footer">
          {#if data.mode === 'entrar'}
            <p class="switch-text">
              Ainda não tem conta?
              <a href="/cadastrar" class="switch-link">Crie sua conta gratuita</a>
            </p>
          {:else}
            <p class="switch-text">
              Já possui conta?
              <a href="/entrar" class="switch-link">Entrar agora</a>
            </p>
          {/if}

          <p class="privacy-note">
            Seu e-mail é confidencial e nunca aparece publicamente.
            <span class="privacy-links-row">
              <a href="/termos" class="privacy-link">Termos de Uso</a>
              <span aria-hidden="true">&bull;</span>
              <a href="/privacidade" class="privacy-link">Política de Privacidade</a>
            </span>
          </p>
        </footer>
      </section>
    </main>
  </div>
</div>

<style>
  .auth-page-wrapper {
    position: relative;
    min-height: calc(100dvh - 76px);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 2.5rem 1.25rem;
    color: #f1f5f9;
    overflow: hidden;
  }

  .auth-ambient {
    position: absolute;
    inset: 0;
    pointer-events: none;
    background:
      radial-gradient(640px 420px at 14% 20%, rgba(124, 58, 237, 0.14), transparent 70%),
      radial-gradient(520px 380px at 86% 78%, rgba(99, 102, 241, 0.11), transparent 70%);
  }

  .auth-grid-container {
    position: relative;
    z-index: 1;
    max-width: 1120px;
    width: 100%;
    margin: 0 auto;
    display: grid;
    grid-template-columns: 1.05fr 1fr;
    gap: 3.5rem;
    align-items: center;
  }

  .auth-branding-col {
    display: flex;
    flex-direction: column;
  }

  .brand-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    padding: 0.35rem 0.85rem;
    background: rgba(139, 92, 246, 0.14);
    border: 1px solid rgba(167, 139, 250, 0.28);
    border-radius: 9999px;
    color: #ddd6fe;
    font-size: 0.74rem;
    font-weight: 800;
    letter-spacing: 0.08em;
    margin-bottom: 1.15rem;
    width: fit-content;
    text-decoration: none;
  }

  .brand-headline {
    font-family: 'Manrope', -apple-system, BlinkMacSystemFont, sans-serif;
    font-size: clamp(2.1rem, 4vw, 3.15rem);
    font-weight: 800;
    line-height: 1.1;
    color: #ffffff;
    margin: 0 0 1rem;
    letter-spacing: -0.025em;
  }

  .gradient-text {
    background: linear-gradient(135deg, #c4b5fd 0%, #a78bfa 48%, #f0d7a7 100%);
    background-clip: text;
    -webkit-background-clip: text;
    -webkit-text-fill-color: transparent;
  }

  .brand-subtext {
    font-size: 1rem;
    color: #94a3b8;
    line-height: 1.6;
    margin: 0 0 2.1rem;
    max-width: 460px;
  }

  .platform-perks-list {
    display: grid;
    gap: 1.15rem;
  }

  .perk-item {
    display: flex;
    align-items: flex-start;
    gap: 0.9rem;
  }

  .perk-icon-wrap {
    width: 38px;
    height: 38px;
    border-radius: 10px;
    background: rgba(139, 92, 246, 0.12);
    border: 1px solid rgba(139, 92, 246, 0.24);
    display: flex;
    align-items: center;
    justify-content: center;
    color: #c4b5fd;
    flex-shrink: 0;
  }

  .perk-content {
    display: flex;
    flex-direction: column;
    gap: 0.18rem;
  }

  .perk-title {
    font-size: 0.94rem;
    font-weight: 700;
    color: #f8fafc;
    margin: 0;
  }

  .perk-desc {
    font-size: 0.83rem;
    color: #94a3b8;
    line-height: 1.45;
    margin: 0;
  }

  .auth-form-col {
    display: flex;
    justify-content: center;
    width: 100%;
  }

  .auth-card-glass {
    width: 100%;
    max-width: 480px;
    background: rgba(15, 16, 26, 0.94);
    border: 1px solid rgba(255, 255, 255, 0.09);
    border-radius: 22px;
    padding: 2rem 2.15rem;
    box-shadow:
      0 24px 60px -12px rgba(0, 0, 0, 0.78),
      0 0 0 1px rgba(139, 92, 246, 0.08);
    backdrop-filter: blur(16px);
  }

  .auth-mode-tabs {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 0.35rem;
    padding: 0.3rem;
    border-radius: 12px;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.07);
    margin-bottom: 1.4rem;
  }

  .mode-tab {
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 40px;
    border-radius: 9px;
    font-size: 0.88rem;
    font-weight: 700;
    color: #94a3b8;
    text-decoration: none;
    transition: all 0.18s ease;
  }

  .mode-tab:hover {
    color: #f1f5f9;
  }

  .mode-tab.active {
    background: linear-gradient(135deg, rgba(124, 58, 237, 0.35), rgba(99, 102, 241, 0.25));
    border: 1px solid rgba(167, 139, 250, 0.35);
    color: #ffffff;
  }

  .back-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    font-size: 0.82rem;
    font-weight: 600;
    color: #c4b5fd;
    text-decoration: none;
    margin-bottom: 1rem;
  }

  .back-pill:hover {
    color: #ffffff;
    text-decoration: underline;
  }

  .auth-card-header {
    margin-bottom: 1.4rem;
  }

  .auth-card-title {
    font-size: 1.55rem;
    font-weight: 800;
    color: #ffffff;
    margin: 0 0 0.4rem;
    letter-spacing: -0.015em;
  }

  .auth-card-subtitle {
    font-size: 0.88rem;
    color: #94a3b8;
    line-height: 1.5;
    margin: 0;
  }

  .auth-alert {
    display: flex;
    align-items: flex-start;
    gap: 0.7rem;
    padding: 0.82rem 0.95rem;
    border-radius: 12px;
    font-size: 0.85rem;
    line-height: 1.45;
    margin-bottom: 1.2rem;
  }

  .auth-alert.error {
    background: rgba(239, 68, 68, 0.12);
    border: 1px solid rgba(239, 68, 68, 0.35);
    color: #fecaca;
  }

  .auth-alert.success {
    background: rgba(16, 185, 129, 0.12);
    border: 1px solid rgba(16, 185, 129, 0.35);
    color: #a7f3d0;
  }

  :global(.alert-icon) {
    flex-shrink: 0;
    margin-top: 2px;
  }

  .confirmation-state {
    display: grid;
    justify-items: center;
    gap: 0.7rem;
    text-align: center;
    padding: 1rem 0 1.25rem;
    margin-bottom: 0.75rem;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  }

  .confirmation-state.confirmation-done {
    border-bottom: none;
    margin-bottom: 0;
    padding: 0.5rem 0 0.25rem;
  }

  .confirmation-icon {
    width: 50px;
    height: 50px;
    display: grid;
    place-items: center;
    border-radius: 14px;
    color: #c4b5fd;
    background: rgba(139, 92, 246, 0.16);
    border: 1px solid rgba(167, 139, 250, 0.35);
  }

  .confirmation-state h3 {
    margin: 0;
    color: #ffffff;
    font-size: 1.12rem;
  }

  .confirmation-state p {
    max-width: 34rem;
    margin: 0;
    color: #cbd5e1;
    font-size: 0.87rem;
    line-height: 1.55;
  }

  .confirmation-state strong {
    display: inline-block;
    color: #e9d5ff;
    overflow-wrap: anywhere;
  }

  .confirmation-actions {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.6rem;
    flex-wrap: wrap;
    margin-top: 0.25rem;
    font-size: 0.85rem;
  }

  .dot-sep {
    color: #475569;
  }

  .resend-form {
    width: 100%;
    display: grid;
    justify-items: center;
    margin-top: 0.25rem;
  }

  .btn-secondary-auth {
    width: 100%;
    min-height: 44px;
    padding: 0.7rem 1rem;
    border: 1px solid rgba(196, 181, 253, 0.28);
    border-radius: 10px;
    color: #ddd6fe;
    background: rgba(139, 92, 246, 0.09);
    font: inherit;
    font-size: 0.86rem;
    font-weight: 700;
    cursor: pointer;
  }

  .btn-secondary-auth:hover:not(:disabled) {
    background: rgba(139, 92, 246, 0.18);
  }

  .btn-secondary-auth:disabled {
    cursor: not-allowed;
    opacity: 0.55;
  }

  .auth-form-body {
    display: flex;
    flex-direction: column;
    gap: 1.05rem;
  }

  .form-group {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }

  .label-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    flex-wrap: wrap;
  }

  .input-label {
    display: inline-flex;
    align-items: center;
    gap: 0.42rem;
    font-size: 0.84rem;
    font-weight: 600;
    color: #e2e8f0;
  }

  .status-indicator {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    font-size: 0.75rem;
    font-weight: 600;
  }

  .status-indicator.checking {
    color: #94a3b8;
  }

  .status-indicator.available {
    color: #34d399;
  }

  .status-indicator.error {
    color: #fca5a5;
  }

  .caps-warning {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    font-size: 0.72rem;
    font-weight: 600;
    color: #fbbf24;
  }

  .input-wrap {
    position: relative;
    display: flex;
    align-items: center;
  }

  .custom-input {
    width: 100%;
    min-height: 46px;
    padding: 0.72rem 0.95rem;
    background: rgba(255, 255, 255, 0.045);
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 11px;
    color: #ffffff;
    font-size: 0.96rem;
    font-family: inherit;
    outline: none;
    transition: border-color 0.18s ease, box-shadow 0.18s ease, background 0.18s ease;
  }

  .custom-input::placeholder {
    color: #64748b;
  }

  .custom-input:focus {
    border-color: #8b5cf6;
    background: rgba(255, 255, 255, 0.07);
    box-shadow: 0 0 0 3px rgba(139, 92, 246, 0.2);
  }

  .input-wrap.has-prefix .input-prefix {
    position: absolute;
    left: 0.95rem;
    color: #94a3b8;
    font-weight: 700;
    font-size: 0.96rem;
    pointer-events: none;
  }

  .custom-input.with-prefix {
    padding-left: 2.05rem;
  }

  .custom-input.with-suffix {
    padding-right: 2.9rem;
  }

  .custom-input.valid {
    border-color: rgba(52, 211, 153, 0.55);
  }

  .custom-input.invalid {
    border-color: rgba(248, 113, 113, 0.6);
  }

  .btn-toggle-password {
    position: absolute;
    right: 0.45rem;
    min-width: 36px;
    min-height: 36px;
    background: none;
    border: none;
    color: #94a3b8;
    padding: 0.4rem;
    cursor: pointer;
    border-radius: 8px;
    display: flex;
    align-items: center;
    justify-content: center;
    transition: color 0.18s, background 0.18s;
  }

  .btn-toggle-password:hover {
    color: #ffffff;
    background: rgba(255, 255, 255, 0.06);
  }

  .field-hint {
    font-size: 0.76rem;
    color: #94a3b8;
    line-height: 1.45;
  }

  .forgot-row {
    display: flex;
    justify-content: flex-end;
    margin-top: -0.2rem;
  }

  .forgot-link {
    font-size: 0.82rem;
    color: #c4b5fd;
    text-decoration: none;
    font-weight: 600;
  }

  .forgot-link:hover {
    color: #ffffff;
    text-decoration: underline;
  }

  .btn-submit-auth {
    width: 100%;
    min-height: 48px;
    margin-top: 0.35rem;
    padding: 0.85rem 1.2rem;
    border-radius: 12px;
    background: linear-gradient(135deg, #7c3aed 0%, #6d28d9 100%);
    border: 1px solid rgba(255, 255, 255, 0.14);
    color: #ffffff;
    font-size: 0.95rem;
    font-weight: 700;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.55rem;
    text-decoration: none;
    box-shadow: 0 6px 22px rgba(124, 58, 237, 0.35);
    transition: transform 0.18s ease, box-shadow 0.18s ease, background 0.18s ease;
  }

  .btn-submit-auth:hover:not(:disabled) {
    background: linear-gradient(135deg, #8b5cf6 0%, #7c3aed 100%);
    box-shadow: 0 8px 26px rgba(124, 58, 237, 0.5);
    transform: translateY(-1px);
  }

  .btn-submit-auth:disabled {
    background: rgba(255, 255, 255, 0.08);
    border-color: rgba(255, 255, 255, 0.06);
    color: #64748b;
    cursor: not-allowed;
    box-shadow: none;
    transform: none;
  }

  .link-btn {
    margin-top: 0.65rem;
  }

  .mode-tab:focus-visible,
  .back-pill:focus-visible,
  .btn-toggle-password:focus-visible,
  .btn-submit-auth:focus-visible,
  .btn-secondary-auth:focus-visible,
  .switch-link:focus-visible,
  .forgot-link:focus-visible {
    outline: 2px solid #c4b5fd;
    outline-offset: 3px;
  }

  .auth-card-footer {
    margin-top: 1.45rem;
    padding-top: 1.15rem;
    border-top: 1px solid rgba(255, 255, 255, 0.07);
    text-align: center;
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
  }

  .switch-text {
    font-size: 0.86rem;
    color: #94a3b8;
    margin: 0;
  }

  .switch-link {
    color: #c4b5fd;
    font-weight: 700;
    text-decoration: none;
  }

  .switch-link:hover {
    color: #ffffff;
    text-decoration: underline;
  }

  .privacy-note {
    font-size: 0.74rem;
    color: #64748b;
    line-height: 1.5;
    margin: 0;
  }

  .privacy-links-row {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    margin-left: 0.25rem;
  }

  .terms-consent-box {
    background: rgba(15, 19, 34, 0.78);
    border: 1px solid rgba(167, 139, 250, 0.2);
    border-radius: 12px;
    padding: 0.85rem 0.95rem;
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
  }

  .terms-check-label {
    display: flex;
    align-items: flex-start;
    gap: 0.65rem;
    cursor: pointer;
    font-size: 0.84rem;
    line-height: 1.45;
    color: #e2e8f0;
  }

  .terms-checkbox {
    width: 17px;
    height: 17px;
    margin-top: 0.14rem;
    accent-color: #8b5cf6;
    cursor: pointer;
    flex-shrink: 0;
  }

  .legal-inline-link {
    color: #c4b5fd;
    font-weight: 700;
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  .legal-inline-link:hover {
    color: #ffffff;
  }

  .legal-disclosure {
    margin: 0;
    padding-left: 1.68rem;
    font-size: 0.74rem;
    line-height: 1.48;
    color: #94a3b8;
  }

  .privacy-link {
    color: #94a3b8;
    text-decoration: none;
  }

  .privacy-link:hover {
    color: #cbd5e1;
    text-decoration: underline;
  }

  :global(.spin-icon) {
    animation: spin 1s linear infinite;
  }

  @keyframes spin {
    from {
      transform: rotate(0deg);
    }
    to {
      transform: rotate(360deg);
    }
  }

  @media (max-width: 960px) {
    .auth-grid-container {
      grid-template-columns: 1fr;
      gap: 1.5rem;
    }

    .auth-branding-col {
      text-align: center;
      align-items: center;
    }

    .brand-subtext {
      margin-bottom: 0;
      font-size: 0.92rem;
    }

    .platform-perks-list {
      display: none;
    }
  }

  @media (max-width: 500px) {
    .auth-page-wrapper {
      padding: 1rem 0.75rem 2rem;
      align-items: flex-start;
    }

    .brand-pill {
      margin-bottom: 0.6rem;
    }

    .brand-headline {
      font-size: 1.65rem;
      margin-bottom: 0.45rem;
    }

    .brand-subtext {
      display: none;
    }

    .auth-card-glass {
      padding: 1.35rem 1rem;
      border-radius: 18px;
    }

    .auth-card-title {
      font-size: 1.35rem;
    }

    .custom-input {
      font-size: 1rem;
    }
  }
</style>
