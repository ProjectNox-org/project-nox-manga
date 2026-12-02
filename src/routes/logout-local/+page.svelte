<script lang="ts">
  let { data, form } = $props();
</script>

<svelte:head>
  <title>Sair deste navegador | Project Nox</title>
  <meta name="robots" content="noindex, nofollow" />
</svelte:head>

<div class="logout-local">
  <span class="eyebrow">PROJECT NOX · ACESSO</span>
  <h1>Sair apenas deste navegador</h1>

  {#if form?.localLogout}
    <div class="notice done" role="status">
      <strong>Cookies de acesso apagados deste navegador.</strong>
      <p>
        A sessão no servidor <strong>não foi revogada</strong>. Se o cookie tiver sido copiado,
        ele pode continuar válido até expirar.
      </p>
      <p>
        Quando o serviço voltar, entre novamente e use
        <strong>Perfil → Segurança → Encerrar outras sessões</strong> para revogar a sessão antiga.
      </p>
    </div>
    <a class="button secondary" href="/sobre">Voltar</a>
  {:else if !data.serviceAvailable}
    <div class="notice warning">
      <strong>Esta é uma saída local de emergência.</strong>
      <p>
        Ela só está disponível porque o servidor não consegue validar sessões agora. O logout
        normal não pode confirmar a revogação neste momento.
      </p>
      <p>
        Ao continuar, os cookies de acesso serão apagados <strong>somente deste navegador</strong>.
        A sessão no servidor <strong>não será revogada</strong> e o token pode continuar válido
        até expirar.
      </p>
      <p>
        Depois que o serviço voltar, entre novamente e use
        <strong>Perfil → Segurança → Encerrar outras sessões</strong> para revogar a sessão antiga.
      </p>
    </div>

    {#if form?.error}
      <p class="error" role="alert">{form.error}</p>
    {/if}

    <form method="POST">
      <button type="submit">Sair deste navegador sem revogar no servidor</button>
    </form>
    <p class="hint">
      Em operação normal, use o logout padrão para que a sessão seja revogada no servidor.
    </p>
    <a class="button secondary" href="/sobre">Cancelar</a>
  {:else}
    <div class="notice" role="status">
      <strong>O serviço está disponível.</strong>
      <p>
        Não é necessário usar a saída local de emergência. O logout normal revoga a sessão no
        servidor.
      </p>
    </div>

    {#if form?.error}
      <p class="error" role="alert">{form.error}</p>
    {/if}

    {#if data.isAuthenticated}
      <form method="POST" action="/auth/sair">
        <button type="submit">Sair e revogar a sessão no servidor</button>
      </form>
    {:else}
      <p class="hint">Nenhuma sessão autenticada neste navegador.</p>
      <a class="button secondary" href="/entrar">Entrar</a>
    {/if}
    <a class="button secondary" href="/sobre">Voltar</a>
  {/if}
</div>

<style>
  .logout-local {
    max-width: 640px;
    margin: 6rem auto;
    padding: 0 1.25rem;
    color: var(--text, #f4f1f8);
  }
  .eyebrow {
    font-size: 0.72rem;
    letter-spacing: 0.18em;
    color: #b59af5;
  }
  h1 {
    font-size: clamp(1.8rem, 4vw, 2.6rem);
    margin: 0.75rem 0 1.5rem;
  }
  .notice {
    border-radius: 12px;
    padding: 1.1rem 1.25rem;
    margin-bottom: 1.5rem;
    line-height: 1.6;
    border: 1px solid #3a3350;
    background: #14111f;
  }
  .notice.warning {
    border-color: #7c5a1f;
    background: #1d1608;
  }
  .notice.done {
    border-color: #2f6b4f;
    background: #0d1a14;
  }
  .notice p {
    margin: 0.6rem 0 0;
    color: #c4c0d0;
  }
  .error {
    color: #ff9b9b;
    margin-bottom: 1rem;
  }
  form {
    margin: 1rem 0;
  }
  button {
    background: #7c3aed;
    color: #fff;
    border: 0;
    border-radius: 10px;
    padding: 0.85rem 1.25rem;
    font-weight: 700;
    cursor: pointer;
  }
  .button.secondary {
    display: inline-block;
    margin-top: 0.75rem;
    color: #c4c0d0;
    text-decoration: underline;
  }
  .hint {
    color: #8a859b;
    font-size: 0.88rem;
  }
</style>
