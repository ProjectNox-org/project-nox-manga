<script lang="ts">
  import { enhance } from '$app/forms';
  import { ShieldCheck, Smartphone, CheckCircle2, XCircle, AlertTriangle } from '@lucide/svelte';

  let { data, form } = $props();
  let busy = $state(false);
  let manualCode = $state('');
</script>

<svelte:head>
  <title>Autorizar Dispositivo Mihon | Project Nox</title>
  <meta name="robots" content="noindex" />
</svelte:head>

<div class="container mihon-auth-wrap">
  <div class="mihon-auth-card">
    <div class="mihon-auth-header">
      <div class="mihon-badge">
        <ShieldCheck size={14} />
        <span>CONEXÃO OFICIAL MIHON</span>
      </div>
      <h1>Autorizar dispositivo no Project Nox</h1>
      <p class="subtitle">
        Conectando como <strong>{data.account.displayName}</strong> (@{data.account.username})
      </p>
    </div>

    {#if form?.success}
      <div class="status-box {form.decision === 'APPROVED' ? 'ok' : 'denied'}">
        {#if form.decision === 'APPROVED'}
          <CheckCircle2 size={24} />
        {:else}
          <XCircle size={24} />
        {/if}
        <div>
          <strong>{form.decision === 'APPROVED' ? 'Dispositivo conectado!' : 'Solicitação recusada'}</strong>
          <p>{form.message}</p>
        </div>
      </div>
    {:else if form?.message}
      <div class="status-box error">
        <AlertTriangle size={20} />
        <span>{form.message}</span>
      </div>
    {/if}

    {#if !form?.success}
      {#if data.requestInfo}
        <div class="device-box">
          <div class="device-row">
            <Smartphone size={20} />
            <div>
              <div class="device-label">Dispositivo</div>
              <div class="device-name">{data.requestInfo.deviceName}</div>
            </div>
            <div class="code-pill">{data.requestInfo.userCode}</div>
          </div>
        </div>

        {#if data.requestInfo.status !== 'PENDING'}
          <div class="status-box error">
            <AlertTriangle size={20} />
            <span>Esta solicitação já foi processada ou expirou ({data.requestInfo.status}). Gere um novo código no Mihon.</span>
          </div>
        {:else}
          <div class="scopes-list">
            <div class="scopes-title">Permissões solicitadas (escopo mínimo):</div>
            {#each data.requestInfo.scopes as scope (scope.id)}
              <div class="scope-item">
                <CheckCircle2 size={16} />
                <div>
                  <div class="scope-name">{scope.title}</div>
                  <div class="scope-desc">{scope.description}</div>
                </div>
              </div>
            {/each}
          </div>

          <div class="security-note">
            <AlertTriangle size={16} />
            <span>Nunca autorize códigos recebidos de desconhecidos. Você pode revogar este acesso a qualquer momento em seu perfil.</span>
          </div>

          <form
            method="POST"
            use:enhance={() => {
              busy = true;
              return async ({ update }) => {
                busy = false;
                await update();
              };
            }}
            class="actions-row"
          >
            <input type="hidden" name="user_code" value={data.requestInfo.userCode} />
            {#if data.requestInfo.clientKind === 'nox_app' && data.requestInfo.scopes.some((s: any) => s.id === 'xp:claim')}
              <label class="xp-consent-box" style="width:100%;display:flex;gap:10px;align-items:flex-start;margin-bottom:10px;font-size:13px;color:#d1d5db;">
                <input type="checkbox" name="allow_xp" value="1" checked />
                <span>Permitir sessões validadas de XP durante leitura ativa (sujeito às regras antifraude e limites do site).</span>
              </label>
            {/if}
            <button type="submit" name="intent" value="deny" class="btn-deny" disabled={busy}>
              Recusar
            </button>
            <button type="submit" name="intent" value="approve" class="btn-approve" disabled={busy}>
              {busy ? 'Autorizando...' : 'Autorizar aplicativo'}
            </button>
          </form>
        {/if}
      {:else}
        <form method="GET" class="manual-code-form">
          <label for="code-input">Digite o código exibido na extensão Project Nox:</label>
          <div class="manual-row">
            <input
              id="code-input"
              name="code"
              type="text"
              placeholder="XXXX-YYYY"
              bind:value={manualCode}
              maxlength={12}
              required
            />
            <button type="submit" class="btn-approve">Continuar</button>
          </div>
        </form>
      {/if}
    {/if}
  </div>
</div>

<style>
  .mihon-auth-wrap {
    min-height: 75vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 2rem 1rem;
  }
  .mihon-auth-card {
    width: 100%;
    max-width: 520px;
    background: rgba(15, 17, 28, 0.94);
    border: 1px solid rgba(139, 92, 246, 0.28);
    border-radius: 18px;
    padding: 1.75rem;
    box-shadow: 0 20px 60px rgba(0, 0, 0, 0.55);
  }
  .mihon-badge {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    font-size: 0.75rem;
    font-weight: 700;
    letter-spacing: 0.08em;
    color: #c4b5fd;
    background: rgba(139, 92, 246, 0.14);
    border: 1px solid rgba(139, 92, 246, 0.35);
    padding: 0.3rem 0.7rem;
    border-radius: 999px;
    margin-bottom: 0.85rem;
  }
  h1 {
    font-size: 1.45rem;
    margin: 0 0 0.4rem;
    color: #f8fafc;
  }
  .subtitle {
    margin: 0 0 1.25rem;
    color: #94a3b8;
    font-size: 0.95rem;
  }
  .device-box {
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.09);
    border-radius: 12px;
    padding: 0.9rem 1rem;
    margin-bottom: 1.15rem;
  }
  .device-row {
    display: flex;
    align-items: center;
    gap: 0.85rem;
    color: #e2e8f0;
  }
  .device-label {
    font-size: 0.75rem;
    color: #94a3b8;
  }
  .device-name {
    font-weight: 600;
  }
  .code-pill {
    margin-left: auto;
    font-family: monospace;
    font-weight: 700;
    letter-spacing: 0.08em;
    background: rgba(139, 92, 246, 0.22);
    color: #ddd6fe;
    padding: 0.35rem 0.65rem;
    border-radius: 8px;
  }
  .scopes-list {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    margin-bottom: 1.1rem;
  }
  .scopes-title {
    font-size: 0.85rem;
    font-weight: 600;
    color: #cbd5e1;
  }
  .scope-item {
    display: flex;
    gap: 0.65rem;
    align-items: flex-start;
    color: #a78bfa;
    font-size: 0.9rem;
  }
  .scope-name {
    color: #f1f5f9;
    font-weight: 600;
    font-size: 0.9rem;
  }
  .scope-desc {
    color: #94a3b8;
    font-size: 0.82rem;
  }
  .security-note {
    display: flex;
    gap: 0.6rem;
    align-items: flex-start;
    background: rgba(245, 158, 11, 0.1);
    border: 1px solid rgba(245, 158, 11, 0.28);
    color: #fcd34d;
    padding: 0.75rem 0.9rem;
    border-radius: 10px;
    font-size: 0.82rem;
    margin-bottom: 1.25rem;
  }
  .actions-row {
    display: flex;
    gap: 0.75rem;
  }
  .btn-approve,
  .btn-deny {
    flex: 1;
    border: none;
    border-radius: 10px;
    padding: 0.8rem 1rem;
    font-weight: 700;
    cursor: pointer;
  }
  .btn-approve {
    background: linear-gradient(135deg, #7c3aed, #6366f1);
    color: #fff;
  }
  .btn-deny {
    background: rgba(255, 255, 255, 0.08);
    color: #e2e8f0;
  }
  .status-box {
    display: flex;
    align-items: flex-start;
    gap: 0.75rem;
    padding: 1rem;
    border-radius: 12px;
    margin-bottom: 1rem;
  }
  .status-box.ok {
    background: rgba(16, 185, 129, 0.14);
    border: 1px solid rgba(16, 185, 129, 0.35);
    color: #6ee7b7;
  }
  .status-box.denied,
  .status-box.error {
    background: rgba(239, 68, 68, 0.14);
    border: 1px solid rgba(239, 68, 68, 0.35);
    color: #fca5a5;
  }
  .manual-code-form label {
    display: block;
    font-size: 0.9rem;
    color: #cbd5e1;
    margin-bottom: 0.6rem;
  }
  .manual-row {
    display: flex;
    gap: 0.6rem;
  }
  .manual-row input {
    flex: 1;
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.16);
    border-radius: 10px;
    padding: 0.75rem 0.9rem;
    color: #f8fafc;
    font-family: monospace;
    text-transform: uppercase;
  }
</style>
