<script lang="ts">
  import { Trash2, AlertCircle, ShieldAlert, X } from '@lucide/svelte';

  interface Props {
    open: boolean;
    taskId: string;
    taskTitle: string;
    stageLabel?: string | null;
    busy?: boolean;
    errorMessage?: string | null;
    onCancel: () => void;
    onConfirm: (payload: { taskId: string }) => void | Promise<void>;
  }

  let {
    open,
    taskId,
    taskTitle,
    stageLabel = null,
    busy = false,
    errorMessage = null,
    onCancel,
    onConfirm
  }: Props = $props();

  function handleKeydown(e: KeyboardEvent) {
    if (open && e.key === 'Escape' && !busy) {
      e.preventDefault();
      onCancel();
    }
  }

  function handleSubmit(e: SubmitEvent) {
    e.preventDefault();
    if (!taskId || busy) return;
    onConfirm({ taskId });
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
      aria-labelledby="delete-task-modal-title"
    >
      <header class="p0-modal-header">
        <div class="p0-modal-title-group">
          <div class="p0-modal-icon is-danger">
            <Trash2 size={18} />
          </div>
          <div>
            <h3 id="delete-task-modal-title">Excluir tarefa geral</h3>
            <p class="p0-modal-sub">{taskTitle}{stageLabel ? ` · ${stageLabel}` : ''}</p>
          </div>
        </div>
        <button
          type="button"
          class="p0-modal-close"
          aria-label="Fechar modal de exclusão de tarefa"
          disabled={busy}
          onclick={onCancel}
        >
          <X size={16} />
        </button>
      </header>

      <div class="p0-danger-notice">
        <ShieldAlert size={16} />
        <span>
          Esta ação remove permanentemente a tarefa geral e seus comentários de tarefa. Capítulos publicados e capítulos da pipeline editorial não são afetados.
        </span>
      </div>

      {#if errorMessage}
        <div class="p0-error-banner" role="alert">
          <AlertCircle size={15} />
          <span>{errorMessage}</span>
        </div>
      {/if}

      <form class="p0-modal-form" onsubmit={handleSubmit}>
        <footer class="p0-modal-footer">
          <button type="button" class="p0-btn-cancel" disabled={busy} onclick={onCancel}>
            Cancelar
          </button>
          <button type="submit" class="p0-btn-danger" disabled={busy}>
            {#if busy}
              <span class="p0-spinner"></span>
              <span>Excluindo...</span>
            {:else}
              <Trash2 size={15} />
              <span>Excluir tarefa</span>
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
    width: min(460px, 100%);
    background: #101522;
    border: 1px solid rgba(239, 68, 68, 0.34);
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

  .p0-modal-icon.is-danger {
    width: 36px;
    height: 36px;
    border-radius: 10px;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    background: rgba(239, 68, 68, 0.16);
    border: 1px solid rgba(239, 68, 68, 0.35);
    color: #fca5a5;
  }

  .p0-modal-header h3 {
    margin: 0;
    font-size: 1.02rem;
    font-weight: 700;
    color: #f8fafc;
  }

  .p0-modal-sub {
    margin: 2px 0 0;
    font-size: 0.79rem;
    color: #94a3b8;
    word-break: break-word;
  }

  .p0-modal-close {
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.1);
    color: #94a3b8;
    width: 32px;
    height: 32px;
    border-radius: 8px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }

  .p0-danger-notice {
    display: flex;
    align-items: flex-start;
    gap: 9px;
    padding: 11px 12px;
    border-radius: 10px;
    background: rgba(239, 68, 68, 0.12);
    border: 1px solid rgba(239, 68, 68, 0.3);
    font-size: 0.8rem;
    line-height: 1.45;
    color: #fecaca;
  }

  .p0-error-banner {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 9px 11px;
    border-radius: 8px;
    background: rgba(239, 68, 68, 0.15);
    border: 1px solid rgba(239, 68, 68, 0.4);
    color: #fecaca;
    font-size: 0.8rem;
  }

  .p0-modal-form {
    display: flex;
    flex-direction: column;
  }

  .p0-modal-footer {
    display: flex;
    justify-content: flex-end;
    gap: 10px;
  }

  .p0-btn-cancel,
  .p0-btn-danger {
    padding: 9px 14px;
    border-radius: 10px;
    font-size: 0.83rem;
    font-weight: 700;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }

  .p0-btn-cancel {
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.12);
    color: #cbd5e1;
  }

  .p0-btn-danger {
    background: linear-gradient(135deg, #dc2626, #b91c1c);
    border: 1px solid rgba(248, 113, 113, 0.5);
    color: #fff;
  }

  .p0-btn-danger:disabled,
  .p0-btn-cancel:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  .p0-spinner {
    width: 14px;
    height: 14px;
    border: 2px solid rgba(255, 255, 255, 0.3);
    border-top-color: #fff;
    border-radius: 50%;
    animation: p0-spin 0.7s linear infinite;
  }

  @keyframes p0-spin {
    to {
      transform: rotate(360deg);
    }
  }
</style>
