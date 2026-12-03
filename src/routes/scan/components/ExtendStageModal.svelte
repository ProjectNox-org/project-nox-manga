<script lang="ts">
  import { CalendarPlus, Check, AlertCircle, Info, X } from '@lucide/svelte';
  import {
    getExtendDeadlineOptions,
    getExtensionBlockedReason,
    getStageDeadlineBounds
  } from '$lib/scan-deadlines';

  interface Props {
    open: boolean;
    stage: any | null;
    workTitle: string;
    chapterLabel: string;
    stageLabel: string;
    busy?: boolean;
    errorMessage?: string | null;
    onCancel: () => void;
    onConfirm: (payload: { stageId: string; newDueAt: string }) => void | Promise<void>;
  }

  let {
    open,
    stage,
    workTitle,
    chapterLabel,
    stageLabel,
    busy = false,
    errorMessage = null,
    onCancel,
    onConfirm
  }: Props = $props();

  let options = $derived(stage ? getExtendDeadlineOptions(stage) : []);
  let blockedReason = $derived(stage ? getExtensionBlockedReason(stage) : null);
  let bounds = $derived(stage ? getStageDeadlineBounds(stage) : null);
  let selectedDueIso = $state('');

  $effect(() => {
    if (open && options.length > 0) {
      if (!options.some((o) => o.dueIso === selectedDueIso)) {
        selectedDueIso = options[0].dueIso;
      }
    } else if (!open) {
      selectedDueIso = '';
    }
  });

  function handleKeydown(e: KeyboardEvent) {
    if (open && e.key === 'Escape' && !busy) {
      e.preventDefault();
      onCancel();
    }
  }

  function handleSubmit(e: SubmitEvent) {
    e.preventDefault();
    if (!stage?.id || !selectedDueIso || busy || options.length === 0) return;
    onConfirm({ stageId: stage.id, newDueAt: selectedDueIso });
  }
</script>

<svelte:window onkeydown={handleKeydown} />

{#if open && stage}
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
      aria-labelledby="extend-stage-modal-title"
    >
      <header class="p0-modal-header">
        <div class="p0-modal-title-group">
          <div class="p0-modal-icon is-amber">
            <CalendarPlus size={18} />
          </div>
          <div>
            <h3 id="extend-stage-modal-title">Prorrogar prazo da tarefa</h3>
            <p class="p0-modal-sub">{workTitle} · {chapterLabel} · {stageLabel}</p>
          </div>
        </div>
        <button
          type="button"
          class="p0-modal-close"
          aria-label="Fechar modal de prorrogação"
          disabled={busy}
          onclick={onCancel}
        >
          <X size={16} />
        </button>
      </header>

      {#if bounds}
        <div class="p0-modal-meta-grid">
          <div class="p0-meta-item">
            <span class="p0-meta-label">Assumida em</span>
            <strong class="p0-meta-val">{bounds.anchorBr}</strong>
          </div>
          <div class="p0-meta-item">
            <span class="p0-meta-label">Prazo atual</span>
            <strong class="p0-meta-val">{bounds.currentBr || 'Sem prazo'}</strong>
          </div>
          <div class="p0-meta-item">
            <span class="p0-meta-label">Limite máximo (D+3)</span>
            <strong class="p0-meta-val">{bounds.maxBr}</strong>
          </div>
          <div class="p0-meta-item">
            <span class="p0-meta-label">Prorrogações feitas</span>
            <strong class="p0-meta-val">{Number(stage.extension_count) || 0}</strong>
          </div>
        </div>
      {/if}

      <div class="p0-rule-notice">
        <Info size={15} />
        <span>
          O teto máximo de D+3 corridos conta sempre a partir da data original em que a etapa foi assumida, sem reiniciar o limite.
        </span>
      </div>

      {#if errorMessage}
        <div class="p0-error-banner" role="alert">
          <AlertCircle size={15} />
          <span>{errorMessage}</span>
        </div>
      {/if}

      {#if options.length === 0}
        <div class="p0-blocked-box" role="status">
          <AlertCircle size={16} />
          <span>{blockedReason || 'Não há datas adicionais disponíveis para prorrogação.'}</span>
        </div>
        <footer class="p0-modal-footer">
          <button type="button" class="p0-btn-cancel" onclick={onCancel}>Fechar</button>
        </footer>
      {:else}
        <form class="p0-modal-form" onsubmit={handleSubmit}>
          <fieldset class="p0-date-fieldset" disabled={busy}>
            <legend class="p0-field-label">Nova data de entrega (horário de Brasília)</legend>
            <div class="p0-date-list">
              {#each options as opt (opt.dueIso)}
                <label class="p0-date-option" class:is-selected={selectedDueIso === opt.dueIso}>
                  <input
                    type="radio"
                    name="extend_new_due_at"
                    value={opt.dueIso}
                    checked={selectedDueIso === opt.dueIso}
                    onchange={() => (selectedDueIso = opt.dueIso)}
                  />
                  <div>
                    <div class="p0-opt-top">{opt.fullDate}</div>
                    <div class="p0-opt-desc">{opt.label}</div>
                  </div>
                </label>
              {/each}
            </div>
          </fieldset>

          <footer class="p0-modal-footer">
            <button type="button" class="p0-btn-cancel" disabled={busy} onclick={onCancel}>
              Cancelar
            </button>
            <button type="submit" class="p0-btn-primary" disabled={busy || !selectedDueIso}>
              {#if busy}
                <span class="p0-spinner"></span>
                <span>Prorrogando...</span>
              {:else}
                <Check size={15} />
                <span>Confirmar prorrogação</span>
              {/if}
            </button>
          </footer>
        </form>
      {/if}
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
    width: min(500px, 100%);
    max-height: 92dvh;
    overflow-y: auto;
    background: #101522;
    border: 1px solid rgba(251, 191, 36, 0.28);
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

  .p0-modal-icon {
    width: 36px;
    height: 36px;
    border-radius: 10px;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }

  .p0-modal-icon.is-amber {
    background: rgba(245, 158, 11, 0.16);
    border: 1px solid rgba(251, 191, 36, 0.35);
    color: #fcd34d;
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

  .p0-modal-meta-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
    padding: 12px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.07);
    border-radius: 10px;
  }

  .p0-meta-item {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .p0-meta-label {
    font-size: 0.68rem;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: #94a3b8;
  }

  .p0-meta-val {
    font-size: 0.82rem;
    color: #f8fafc;
    font-variant-numeric: tabular-nums;
  }

  .p0-rule-notice {
    display: flex;
    align-items: flex-start;
    gap: 9px;
    padding: 10px 12px;
    border-radius: 10px;
    background: rgba(245, 158, 11, 0.1);
    border: 1px solid rgba(251, 191, 36, 0.25);
    color: #fde68a;
    font-size: 0.77rem;
    line-height: 1.45;
  }

  .p0-blocked-box,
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

  .p0-date-fieldset {
    border: 0;
    margin: 0;
    padding: 0;
  }

  .p0-field-label {
    display: block;
    font-size: 0.78rem;
    font-weight: 600;
    color: #cbd5e1;
    margin-bottom: 8px;
  }

  .p0-date-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .p0-date-option {
    position: relative;
    display: flex;
    align-items: center;
    padding: 10px 12px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.1);
    cursor: pointer;
  }

  .p0-date-option input {
    position: absolute;
    opacity: 0;
    pointer-events: none;
  }

  .p0-date-option.is-selected {
    background: rgba(245, 158, 11, 0.16);
    border-color: #fbbf24;
  }

  .p0-opt-top {
    font-size: 0.84rem;
    font-weight: 700;
    color: #f8fafc;
    font-variant-numeric: tabular-nums;
  }

  .p0-opt-desc {
    font-size: 0.75rem;
    color: #cbd5e1;
    margin-top: 2px;
  }

  .p0-modal-footer {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 10px;
  }

  .p0-btn-cancel,
  .p0-btn-primary {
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

  .p0-btn-primary {
    background: linear-gradient(135deg, #f59e0b, #d97706);
    border: 1px solid rgba(253, 230, 138, 0.35);
    color: #090d16;
  }

  .p0-btn-primary:disabled,
  .p0-btn-cancel:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }

  .p0-spinner {
    width: 14px;
    height: 14px;
    border: 2px solid rgba(9, 13, 22, 0.3);
    border-top-color: #090d16;
    border-radius: 50%;
    animation: p0-spin 0.7s linear infinite;
  }

  @keyframes p0-spin {
    to { transform: rotate(360deg); }
  }
</style>
