<script lang="ts">
  import { RotateCcw, Info, AlertCircle, X } from '@lucide/svelte';

  interface Props {
    open: boolean;
    stageId: string;
    targetType?: 'stage' | 'task';
    workTitle: string;
    chapterLabel: string;
    stageLabel: string;
    busy?: boolean;
    errorMessage?: string | null;
    onCancel: () => void;
    onConfirm: (payload: { stageId: string; reason: string }) => void | Promise<void>;
  }

  let {
    open,
    stageId,
    targetType = 'stage',
    workTitle,
    chapterLabel,
    stageLabel,
    busy = false,
    errorMessage = null,
    onCancel,
    onConfirm
  }: Props = $props();

  let reason = $state('');

  $effect(() => {
    if (open) reason = '';
  });

  function handleKeydown(e: KeyboardEvent) {
    if (open && e.key === 'Escape' && !busy) {
      e.preventDefault();
      onCancel();
    }
  }

  function handleSubmit(e: SubmitEvent) {
    e.preventDefault();
    if (!stageId || busy) return;
    onConfirm({ stageId, reason: reason.trim() });
  }
</script>

<svelte:window onkeydown={handleKeydown} />

{#if open}
  <div
    class="p0-modal-backdrop"
    role="presentation"
    onclick={(e) => {
      if (e.target === e.currentTarget && !busy) onCancel();
    }}
  >
    <div
      class="p0-modal-card"
      role="dialog"
      aria-modal="true"
      aria-labelledby="release-stage-modal-title"
    >
      <header class="p0-modal-header">
        <div class="p0-modal-title-group">
          <div class="p0-modal-icon is-slate">
            <RotateCcw size={18} />
          </div>
          <div>
            <h3 id="release-stage-modal-title">
              {targetType === 'task' ? 'Devolver tarefa à fila' : 'Devolver etapa à fila'}
            </h3>
            <p class="p0-modal-sub">{workTitle}{chapterLabel ? ` · ${chapterLabel}` : ''} · {stageLabel}</p>
          </div>
        </div>
        <button
          type="button"
          class="p0-modal-close"
          aria-label="Fechar modal de devolução"
          disabled={busy}
          onclick={onCancel}
        >
          <X size={16} />
        </button>
      </header>

      <div class="p0-rule-notice">
        <Info size={15} />
        <span>
          {#if targetType === 'task'}
            A tarefa volta imediatamente para <strong>Disponível</strong> para outro membro elegível assumir. Comentários e histórico permanecem intactos.
          {:else}
            A etapa volta imediatamente para <strong>Aguardando</strong> para outro membro elegível assumir. Arquivos enviados, histórico e etapas paralelas de outros colegas permanecem intactos.
          {/if}
        </span>
      </div>

      {#if errorMessage}
        <div class="p0-error-banner" role="alert">
          <AlertCircle size={15} />
          <span>{errorMessage}</span>
        </div>
      {/if}

      <form class="p0-modal-form" onsubmit={handleSubmit}>
        <div class="p0-field-group">
          <label for="release-modal-reason" class="p0-field-label">Motivo da devolução (opcional)</label>
          <input
            id="release-modal-reason"
            type="text"
            class="p0-text-input"
            bind:value={reason}
            maxlength="240"
            disabled={busy}
            placeholder="Ex.: Sem disponibilidade esta semana"
          />
        </div>

        <footer class="p0-modal-footer">
          <button type="button" class="p0-btn-cancel" disabled={busy} onclick={onCancel}>
            Cancelar
          </button>
          <button type="submit" class="p0-btn-release" disabled={busy}>
            {#if busy}
              <span class="p0-spinner"></span>
              <span>Devolvendo...</span>
            {:else}
              <RotateCcw size={15} />
              <span>Confirmar devolução</span>
            {/if}
          </button>
        </footer>
      </form>
    </div>
  </div>
{/if}

<style>
  .p0-modal-backdrop {
    position: fixed;
    inset: 0;
    z-index: 120;
    background: rgba(2, 6, 23, 0.78);
    backdrop-filter: blur(6px);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
  }

  .p0-modal-card {
    width: min(480px, 100%);
    background: #101522;
    border: 1px solid rgba(148, 163, 184, 0.28);
    border-radius: 16px;
    padding: 20px;
    color: #e2e8f0;
    box-shadow: 0 28px 70px rgba(0, 0, 0, 0.7);
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .p0-modal-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
  }

  .p0-modal-title-group {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    min-width: 0;
  }

  .p0-modal-icon.is-slate {
    width: 36px;
    height: 36px;
    border-radius: 10px;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    background: rgba(148, 163, 184, 0.14);
    border: 1px solid rgba(148, 163, 184, 0.3);
    color: #e2e8f0;
  }

  .p0-modal-header h3 {
    margin: 0;
    font-size: 1.02rem;
    font-weight: 700;
    color: #f8fafc;
  }

  .p0-modal-sub {
    margin: 3px 0 0;
    font-size: 0.78rem;
    color: #94a3b8;
  }

  .p0-modal-close {
    width: 32px;
    height: 32px;
    border-radius: 8px;
    border: 1px solid rgba(255, 255, 255, 0.1);
    background: rgba(255, 255, 255, 0.04);
    color: #94a3b8;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    flex-shrink: 0;
  }

  .p0-rule-notice {
    display: flex;
    align-items: flex-start;
    gap: 9px;
    padding: 10px 12px;
    border-radius: 10px;
    background: rgba(148, 163, 184, 0.1);
    border: 1px solid rgba(148, 163, 184, 0.24);
    color: #e2e8f0;
    font-size: 0.78rem;
    line-height: 1.45;
  }

  .p0-error-banner {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 10px 12px;
    border-radius: 10px;
    background: rgba(239, 68, 68, 0.14);
    border: 1px solid rgba(248, 113, 113, 0.36);
    color: #fecaca;
    font-size: 0.8rem;
  }

  .p0-modal-form {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .p0-field-label {
    display: block;
    font-size: 0.78rem;
    font-weight: 600;
    color: #cbd5e1;
    margin-bottom: 6px;
  }

  .p0-text-input {
    width: 100%;
    box-sizing: border-box;
    padding: 9px 11px;
    border-radius: 9px;
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: #090d16;
    color: #f8fafc;
    font-size: 0.83rem;
  }

  .p0-modal-footer {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 10px;
  }

  .p0-btn-cancel,
  .p0-btn-release {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 7px;
    padding: 9px 15px;
    border-radius: 9px;
    font-size: 0.82rem;
    font-weight: 700;
    cursor: pointer;
  }

  .p0-btn-cancel {
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.14);
    color: #cbd5e1;
  }

  .p0-btn-release {
    background: linear-gradient(135deg, #475569, #334155);
    border: 1px solid rgba(203, 213, 225, 0.3);
    color: #ffffff;
  }

  .p0-btn-release:disabled,
  .p0-btn-cancel:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }

  .p0-spinner {
    width: 14px;
    height: 14px;
    border: 2px solid rgba(255, 255, 255, 0.3);
    border-top-color: #ffffff;
    border-radius: 50%;
    animation: p0-spin 0.7s linear infinite;
  }

  @keyframes p0-spin {
    to { transform: rotate(360deg); }
  }
</style>
