<script lang="ts">
  import { Calendar, Check, Info, X, AlertCircle } from '@lucide/svelte';
  import { getClaimDeadlineOptions, formatBrtDate } from '$lib/scan-deadlines';

  interface Props {
    open: boolean;
    stageId: string;
    workTitle: string;
    chapterLabel: string;
    stageLabel: string;
    defaultDueIso?: string;
    busy?: boolean;
    errorMessage?: string | null;
    onCancel: () => void;
    onConfirm: (payload: { stageId: string; dueAt: string; notes: string }) => void | Promise<void>;
  }

  let {
    open,
    stageId,
    workTitle,
    chapterLabel,
    stageLabel,
    defaultDueIso = '',
    busy = false,
    errorMessage = null,
    onCancel,
    onConfirm
  }: Props = $props();

  let deadlineOptions = $derived(getClaimDeadlineOptions());
  let selectedDueIso = $state('');
  let notes = $state('');

  $effect(() => {
    if (open) {
      const isValidPreselect = deadlineOptions.some((o) => o.dueIso === defaultDueIso);
      selectedDueIso = isValidPreselect ? defaultDueIso : '';
      notes = '';
    }
  });

  const todayBr = $derived(formatBrtDate(new Date().toISOString()) || 'Hoje');

  function handleKeydown(e: KeyboardEvent) {
    if (open && e.key === 'Escape' && !busy) {
      e.preventDefault();
      onCancel();
    }
  }

  function handleSubmit(e: SubmitEvent) {
    e.preventDefault();
    if (!stageId || !selectedDueIso || busy) return;
    onConfirm({ stageId, dueAt: selectedDueIso, notes: notes.trim() });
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
      aria-labelledby="claim-stage-modal-title"
    >
      <header class="p0-modal-header">
        <div class="p0-modal-title-group">
          <div class="p0-modal-icon is-purple">
            <Calendar size={18} />
          </div>
          <div>
            <h3 id="claim-stage-modal-title">Assumir capítulo e definir prazo</h3>
            <p class="p0-modal-sub">Escolha até qual data você pretende entregar esta etapa.</p>
          </div>
        </div>
        <button
          type="button"
          class="p0-modal-close"
          aria-label="Fechar modal de assunção"
          disabled={busy}
          onclick={onCancel}
        >
          <X size={16} />
        </button>
      </header>

      <div class="p0-modal-meta-grid">
        <div class="p0-meta-item">
          <span class="p0-meta-label">Obra</span>
          <strong class="p0-meta-val">{workTitle || 'Obra sem título'}</strong>
        </div>
        <div class="p0-meta-item">
          <span class="p0-meta-label">Capítulo</span>
          <strong class="p0-meta-val">{chapterLabel}</strong>
        </div>
        <div class="p0-meta-item">
          <span class="p0-meta-label">Etapa / Cargo</span>
          <strong class="p0-meta-val">{stageLabel}</strong>
        </div>
        <div class="p0-meta-item">
          <span class="p0-meta-label">Data da assunção</span>
          <strong class="p0-meta-val">{todayBr}</strong>
        </div>
      </div>

      <div class="p0-rule-notice">
        <Info size={15} />
        <span>
          <strong>Regra dos 3 dias (horário de Brasília):</strong> você pode escolher de hoje (D+0) até D+3 ({deadlineOptions[3]?.fullDate || ''}).
          Prorrogações futuras nunca ultrapassam D+3 a partir de hoje.
        </span>
      </div>

      {#if errorMessage}
        <div class="p0-error-banner" role="alert">
          <AlertCircle size={15} />
          <span>{errorMessage}</span>
        </div>
      {/if}

      <form class="p0-modal-form" onsubmit={handleSubmit}>
        <fieldset class="p0-date-fieldset" disabled={busy}>
          <legend class="p0-field-label">Prazo de entrega (até 23:59 BRT) — seleção obrigatória</legend>
          <div class="p0-date-grid">
            {#each deadlineOptions as opt (opt.dueIso)}
              <label class="p0-date-option" class:is-selected={selectedDueIso === opt.dueIso}>
                <input
                  type="radio"
                  name="claim_due_at"
                  value={opt.dueIso}
                  checked={selectedDueIso === opt.dueIso}
                  onchange={() => (selectedDueIso = opt.dueIso)}
                />
                <span class="p0-opt-top">{opt.label}</span>
                <span class="p0-opt-date">{opt.fullDate}</span>
              </label>
            {/each}
          </div>
          {#if !selectedDueIso}
            <p class="p0-field-hint">Selecione uma data acima para confirmar a assunção.</p>
          {/if}
        </fieldset>

        <div class="p0-field-group">
          <label for="claim-modal-notes" class="p0-field-label">Observação inicial (opcional)</label>
          <input
            id="claim-modal-notes"
            type="text"
            class="p0-text-input"
            bind:value={notes}
            maxlength="240"
            disabled={busy}
            placeholder="Ex.: Começo ainda hoje após revisar o glossário"
          />
        </div>

        <footer class="p0-modal-footer">
          <button type="button" class="p0-btn-cancel" disabled={busy} onclick={onCancel}>
            Cancelar
          </button>
          <button
            type="submit"
            class="p0-btn-primary"
            disabled={busy || !selectedDueIso}
          >
            {#if busy}
              <span class="p0-spinner"></span>
              <span>Assumindo...</span>
            {:else}
              <Check size={15} />
              <span>Confirmar assunção</span>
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
    width: min(520px, 100%);
    max-height: 92dvh;
    overflow-y: auto;
    background: #101522;
    border: 1px solid rgba(167, 139, 250, 0.28);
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

  .p0-modal-icon.is-purple {
    background: rgba(139, 92, 246, 0.16);
    border: 1px solid rgba(167, 139, 250, 0.35);
    color: #c4b5fd;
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
    min-width: 0;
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
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .p0-rule-notice {
    display: flex;
    align-items: flex-start;
    gap: 9px;
    padding: 10px 12px;
    border-radius: 10px;
    background: rgba(59, 130, 246, 0.1);
    border: 1px solid rgba(96, 165, 250, 0.25);
    color: #bfdbfe;
    font-size: 0.77rem;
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

  .p0-date-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }

  .p0-date-option {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 3px;
    padding: 10px 12px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.1);
    cursor: pointer;
    transition: border-color 0.15s ease, background 0.15s ease;
  }

  .p0-date-option input {
    position: absolute;
    opacity: 0;
    pointer-events: none;
  }

  .p0-date-option.is-selected {
    background: rgba(139, 92, 246, 0.16);
    border-color: #a78bfa;
  }

  .p0-opt-top {
    font-size: 0.78rem;
    font-weight: 700;
    color: #f8fafc;
  }

  .p0-opt-date {
    font-size: 0.75rem;
    color: #a5b4fc;
    font-variant-numeric: tabular-nums;
  }

  .p0-field-group {
    display: flex;
    flex-direction: column;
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
    padding-top: 4px;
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
    background: linear-gradient(135deg, #8b5cf6, #6d28d9);
    border: 1px solid rgba(196, 181, 253, 0.35);
    color: #ffffff;
  }

  .p0-btn-primary:disabled,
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

  @media (max-width: 480px) {
    .p0-modal-meta-grid,
    .p0-date-grid {
      grid-template-columns: 1fr;
    }
  }
</style>
