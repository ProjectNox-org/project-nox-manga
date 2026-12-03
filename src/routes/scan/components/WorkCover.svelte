<script lang="ts">
  import { BookOpen } from '@lucide/svelte';

  let {
    coverId = null,
    coverUrl = '',
    title = 'Obra',
    width = 52,
    height = 76,
    radius = 8,
    loading = 'eager' as 'eager' | 'lazy'
  } = $props();

  let failedSrc = $state<string | null>(null);

  let resolvedSrc = $derived.by(() => {
    if (coverId) return `/media/${coverId}?size=thumb&v=3`;
    if (coverUrl && typeof coverUrl === 'string' && coverUrl.trim()) return coverUrl.trim();
    return '';
  });

  let monogram = $derived(
    String(title || 'O').trim().slice(0, 2).toUpperCase() || 'NX'
  );

  $effect(() => {
    if (failedSrc && failedSrc !== resolvedSrc) {
      failedSrc = null;
    }
  });

  function watchImageError(node: HTMLImageElement) {
    const onErr = () => {
      failedSrc = resolvedSrc;
    };
    if (node.complete && node.naturalWidth === 0) {
      onErr();
    }
    node.addEventListener('error', onErr);
    return {
      destroy() {
        node.removeEventListener('error', onErr);
      }
    };
  }
</script>

<div
  class="nox-work-cover"
  style="width: {width}px; height: {height}px; border-radius: {radius}px;"
>
  {#if resolvedSrc && failedSrc !== resolvedSrc}
    <img
      src={resolvedSrc}
      alt={title ? `Capa de ${title}` : 'Capa da obra'}
      loading={loading}
      class="nox-work-cover-img"
      use:watchImageError
    />
  {:else}
    <div class="nox-work-cover-fallback" aria-label={title}>
      <BookOpen size={Math.max(14, Math.round(width * 0.34))} />
      {#if width >= 44}
        <span class="cover-monogram">{monogram}</span>
      {/if}
    </div>
  {/if}
</div>

<style>
  .nox-work-cover {
    position: relative;
    flex-shrink: 0;
    overflow: hidden;
    background: linear-gradient(155deg, rgba(139, 92, 246, 0.22), rgba(16, 18, 27, 0.96));
    border: 1px solid rgba(148, 163, 184, 0.2);
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .nox-work-cover-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }

  .nox-work-cover-fallback {
    width: 100%;
    height: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 4px;
    color: #c4b5fd;
    padding: 4px;
  }

  .cover-monogram {
    font-size: 0.65rem;
    font-weight: 700;
    letter-spacing: 0.06em;
    color: #e2e8f0;
    opacity: 0.85;
  }
</style>
