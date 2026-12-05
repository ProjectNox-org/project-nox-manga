<script lang="ts">
  import { Trash2, AlertCircle, ShieldAlert, X } from '@lucide/svelte';

  interface Props {
    open: boolean;
    productionChapterId: string;
    workTitle: string;
    chapterNumber: string | number;
    chapterLabel?: string | null;
    chapterStatus?: string | null;
    busy?: boolean;
    errorMessage?: string | null;
    onCancel: () => void;
    onConfirm: (payload: {
      productionChapterId: string;
      confirmation: string;
      reason: string;
    }) => void | Promise<void>;
  }

  let {
    open,
    productionChapterId,
    workTitle,
    chapterNumber,
    chapterLabel = null,
    chapterStatus = null,
    busy = false,
    errorMessage = null,
    onCancel,
    onConfirm
  }: Props = $props();

  let confirmation = $state('');
  let reason = $state('');
  let localError = $state('');

  const expectedString = $derived(String(chapterNumber ?? 'CONFIRMAR').trim());
  const isPublished = $derived(String(chapterStatus || '').toUpperCase() === 'PUBLISHED');
  const isValidConfirmation = $derived.by(() => {
    const t = confirmation.trim();
    return Boolean(t) && (t === expectedString || t === 'CONFIRMAR' || (chapterLabel && t === String(chapterLabel).trim()));
  });

  $effect(() => {
    if (open) {
      confirmation = '';
      reason = '';
      localError = '';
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
    if (!productionChapterId || busy) return;
    if (!isValidConfirmation) {
      localError = `Para confirmar, digite "${expectedString}" ou "CONFIRMAR".`;
      return;
    }
    localError = '';
    onConfirm({
      productionChapterId,
      confirmation: confirmation.trim(),
      reason: reason.trim()
    });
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
      aria-labelledby="delete-chapter-modal-title"
    >
      <header class="p0-modal-header">
        <div class="p0-modal-title-group">
          <div class="p0-modal-icon is-danger">
            <Trash2 size={18} />
          </div>
          <div>
            <h3 id="delete-chapter-modal-title">Excluir capítulo da pipeline</h3>
            <p class="p0-modal-sub">
              {workTitle} · Capítulo {chapterNumber}{chapterLabel ? ` (${chapterLabel})` : ''}
            </p>
          </div>
        </div>
        <button
          type="button"
          class="p0-modal-close"
          aria-label="Fechar modal de exclusão"
          disabled={busy}
          onclick={onCancel}
        >
          <X size={16} />
        </button>
      </header>

      <div class="p0-warning-box" class:is-published={isPublished}>
        <ShieldAlert size={16} />
        <div>
          {#if isPublished}
            <strong>Capítulo já publicado no site oficial:</strong>
            esta ação remove <strong>apenas o registro interno da pipeline</strong> da Scan. O capítulo publicado em <strong>public.chapters</strong> e suas imagens WebP para leitores permanecem 100% intactos.
          {:else}
            Esta ação remove permanentemente o capítulo da pipeline interna, suas etapas em produção, prazos e rascunhos privados desta Scan.
          {/if}
        </div>
      </div>

      {#if errorMessage || localError}
        <div class="p0-error-banner" role="alert">
          <AlertCircle size={15} />
          <span>{errorMessage || localError}</span>
        </div>
      {/if}

      <form class="p0-modal-form" onsubmit={handleSubmit}>
        <div class="p0-field-group">
          <label for="delete-modal-confirmation" class="p0-field-label">
            Confirmação obrigatória: digite <strong>{expectedString}</strong> ou <strong>CONFIRMAR</strong>
          </label>
          <input
            id="delete-modal-confirmation"
            type="text"
            class="p0-text-input"
            bind:value={confirmation}
            required
            autocomplete="off"
            disabled={busy}
            placeholder={expectedString}
          />
        </div>

        <div class="p0-field-group">
          <label for="delete-modal-reason" class="p0-field-label">Motivo (opcional)</label>
          <input
            id="delete-modal-reason"
            type="text"
            class="p0-text-input"
            bind:value={reason}
            maxlength="240"
            disabled={busy}
            placeholder="Ex.: Capítulo duplicado ou limpeza interna"
          />
        </div>

        <footer class="p0-modal-footer">
          <button type="button" class="p0-btn-cancel" disabled={busy} onclick={onCancel}>
            Cancelar
          </button>
          <button type="submit" class="p0-btn-danger" disabled={busy || !isValidConfirmation}>
            {#if busy}
              <span class="p0-spinner"></span>
              <span>Excluindo...</span>
            {:else}
              <Trash2 size={15} />
              <span>Excluir da pipeline</span>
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
    z-index: 125;
    background: rgba(2, 6, 23, 0.8);
    backdrop-filter: blur(6px);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
  }

  .p0-modal-card {
    width: min(500px, 100%);
    background: #101522;
    border: 1px solid rgba(239, 68, 68, 0.35);
    border-radius: 16px;
    padding: 20px;
    color: #e2e8f0;
    box-shadow: 0 28px 70px rgba(0, 0, 0, 0.72);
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
    border: 1px solid rgba(248, 113, 113, 0.38);
    color: #fca5a5;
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

  .p0-warning-box {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 11px 12px;
    border-radius: 10px;
    background: rgba(239, 68, 68, 0.12);
    border: 1px solid rgba(248, 113, 113, 0.28);
    color: #fecaca;
    font-size: 0.78rem;
    line-height: 1.48;
  }

  .p0-warning-box.is-published {
    background: rgba(59, 130, 246, 0.12);
    border-color: rgba(96, 165, 250, 0.3);
    color: #dbeafe;
  }

  .p0-error-banner {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 10px 12px;
    border-radius: 10px;
    background: rgba(239, 68, 68, 0.18);
    border: 1px solid rgba(248, 113, 113, 0.45);
    color: #fecaca;
    font-size: 0.8rem;
  }

  .p0-modal-form {
    display: flex;
    flex-direction: column;
    gap: 12px;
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
    border: 1px solid rgba(255, 255, 255, 0.16);
    background: #090d16;
    color: #f8fafc;
    font-size: 0.84rem;
  }

  .p0-modal-footer {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 10px;
    padding-top: 4px;
  }

  .p0-btn-cancel,
  .p0-btn-danger {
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

  .p0-btn-danger {
    background: linear-gradient(135deg, #ef4444, #b91c1c);
    border: 1px solid rgba(252, 165, 165, 0.35);
    color: #ffffff;
  }

  .p0-btn-danger:disabled,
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
