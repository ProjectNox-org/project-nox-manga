<script lang="ts">
  import {
    Maximize2,
    Minimize2,
    Move,
    RotateCcw,
    Sparkles,
    ZoomIn,
    ZoomOut
  } from '@lucide/svelte';
  import UserAvatar from '$lib/components/UserAvatar.svelte';
  import {
    getCosmeticImageStyle,
    normalizeCosmeticFraming,
    type CosmeticImageFit,
    type CosmeticImageFraming
  } from '$lib/cosmetic-framing';

  type CosmeticKind = 'AVATAR_FRAME' | 'COMMENT_BANNER' | 'PROFILE_BANNER' | 'BADGE';
  type BannerPreviewMode = 'comment' | 'mobile' | 'profile';

  let {
    kind,
    assetUrl,
    itemName = '',
    profile = null,
    frameScale = $bindable(1.25),
    frameOffsetX = $bindable(0),
    frameOffsetY = $bindable(0),
    frameFit = $bindable<'contain' | 'cover'>('contain'),
    showCircleGuide = $bindable(true),
    mediaFraming = $bindable<CosmeticImageFraming>({ x: 50, y: 50, zoom: 1, fit: 'cover' }),
    onAutoFit,
    autoFitNotice = ''
  }: {
    kind: CosmeticKind;
    assetUrl: string;
    itemName?: string;
    profile?: Record<string, any> | null;
    frameScale?: number;
    frameOffsetX?: number;
    frameOffsetY?: number;
    frameFit?: 'contain' | 'cover';
    showCircleGuide?: boolean;
    mediaFraming?: CosmeticImageFraming;
    onAutoFit?: () => void;
    autoFitNotice?: string;
  } = $props();

  let bannerPreviewMode = $state<BannerPreviewMode>('comment');
  let isDragging = $state(false);
  let dragStart = $state({ clientX: 0, clientY: 0, startX: 0, startY: 0, w: 320, h: 160 });

  let isFrame = $derived(kind === 'AVATAR_FRAME');
  let isBadge = $derived(kind === 'BADGE');
  let isBanner = $derived(kind === 'COMMENT_BANNER' || kind === 'PROFILE_BANNER');

  let normalizedMedia = $derived(
    normalizeCosmeticFraming(mediaFraming, isBadge ? 'contain' : 'cover')
  );
  let mediaImageStyle = $derived(
    getCosmeticImageStyle(normalizedMedia, isBadge ? 'contain' : 'cover')
  );

  function clampRound(val: number, min: number, max: number, step = 10): number {
    return Math.min(max, Math.max(min, Math.round(val * step) / step));
  }

  function handlePointerDown(e: PointerEvent) {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    const el = e.currentTarget as HTMLElement;
    const rect = el.getBoundingClientRect();
    isDragging = true;
    el.setPointerCapture?.(e.pointerId);
    dragStart = {
      clientX: e.clientX,
      clientY: e.clientY,
      startX: isFrame ? frameOffsetX : normalizedMedia.x,
      startY: isFrame ? frameOffsetY : normalizedMedia.y,
      w: Math.max(80, rect.width),
      h: Math.max(80, rect.height)
    };
  }

  function handlePointerMove(e: PointerEvent) {
    if (!isDragging) return;
    const dx = e.clientX - dragStart.clientX;
    const dy = e.clientY - dragStart.clientY;
    if (isFrame) {
      const pctX = (dx / dragStart.w) * 100;
      const pctY = (dy / dragStart.h) * 100;
      frameOffsetX = clampRound(dragStart.startX + pctX, -60, 60, 2);
      frameOffsetY = clampRound(dragStart.startY + pctY, -60, 60, 2);
    } else {
      const zoomFactor = Math.max(0.75, normalizedMedia.zoom);
      const pctX = (dx / (dragStart.w * zoomFactor)) * 100;
      const pctY = (dy / (dragStart.h * zoomFactor)) * 100;
      const nextX = isBadge
        ? clampRound(dragStart.startX + pctX, 0, 100, 2)
        : clampRound(dragStart.startX - pctX, 0, 100, 2);
      const nextY = isBadge
        ? clampRound(dragStart.startY + pctY, 0, 100, 2)
        : clampRound(dragStart.startY - pctY, 0, 100, 2);
      mediaFraming = { ...normalizedMedia, x: nextX, y: nextY };
    }
  }

  function handlePointerUp(e: PointerEvent) {
    if (!isDragging) return;
    isDragging = false;
    (e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId);
  }

  function adjustZoom(delta: number) {
    if (isFrame) {
      frameScale = clampRound(frameScale + delta, 0.5, 4, 100);
    } else {
      mediaFraming = {
        ...normalizedMedia,
        zoom: clampRound(normalizedMedia.zoom + delta, 0.5, 3, 100)
      };
    }
  }

  function handleWheel(e: WheelEvent) {
    e.preventDefault();
    adjustZoom(e.deltaY < 0 ? 0.08 : -0.08);
  }

  function handleReset() {
    if (isFrame) {
      frameScale = 1.25;
      frameOffsetX = 0;
      frameOffsetY = 0;
      frameFit = 'contain';
    } else {
      mediaFraming = {
        x: 50,
        y: 50,
        zoom: 1,
        fit: isBadge ? 'contain' : 'cover'
      };
    }
  }

  function toggleFit() {
    if (isFrame) {
      frameFit = frameFit === 'contain' ? 'cover' : 'contain';
      if (frameFit === 'cover' && frameScale === 1.25) frameScale = 1;
    } else {
      const nextFit: CosmeticImageFit = normalizedMedia.fit === 'cover' ? 'contain' : 'cover';
      mediaFraming = { ...normalizedMedia, fit: nextFit };
    }
  }

  let currentZoom = $derived(isFrame ? frameScale : normalizedMedia.zoom);
  let currentFit = $derived(isFrame ? frameFit : normalizedMedia.fit);
  let coordsLabel = $derived(
    isFrame
      ? `X ${frameOffsetX > 0 ? '+' : ''}${frameOffsetX}% · Y ${frameOffsetY > 0 ? '+' : ''}${frameOffsetY}%`
      : `Foco ${Math.round(normalizedMedia.x)}% × ${Math.round(normalizedMedia.y)}%`
  );
</script>

<div
  class="cosmetic-framing-editor"
  data-testid="cosmetic-framing-editor"
  data-no-drawer-swipe="true"
>
  <div class="framing-top-bar">
    <div>
      <h4 class="framing-heading">Posição e Enquadramento Visual</h4>
      <p class="framing-help">
        Arraste a imagem para posicionar e use os botões de zoom. GIFs animados e fundos transparentes são preservados.
      </p>
    </div>
    <div class="framing-badges">
      <span class="framing-stat">{currentZoom.toFixed(2)}×</span>
      <span class="framing-stat">{coordsLabel}</span>
    </div>
  </div>

  {#if isBanner}
    <div class="preview-mode-pills" role="tablist" aria-label="Formato de visualização">
      <button
        type="button"
        role="tab"
        aria-selected={bannerPreviewMode === 'comment'}
        class="mode-pill"
        class:active={bannerPreviewMode === 'comment'}
        onclick={() => (bannerPreviewMode = 'comment')}
      >
        Comentário
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={bannerPreviewMode === 'mobile'}
        class="mode-pill"
        class:active={bannerPreviewMode === 'mobile'}
        onclick={() => (bannerPreviewMode = 'mobile')}
      >
        Celular (320px)
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={bannerPreviewMode === 'profile'}
        class="mode-pill"
        class:active={bannerPreviewMode === 'profile'}
        onclick={() => (bannerPreviewMode = 'profile')}
      >
        Cabeçalho Perfil
      </button>
    </div>
  {/if}

  <div
    class="framing-canvas"
    class:is-frame={isFrame}
    class:is-badge={isBadge}
    class:is-banner-comment={isBanner && bannerPreviewMode === 'comment'}
    class:is-banner-mobile={isBanner && bannerPreviewMode === 'mobile'}
    class:is-banner-profile={isBanner && bannerPreviewMode === 'profile'}
    class:is-dragging={isDragging}
    data-testid="framing-canvas"
    role="application"
    aria-label="Área interativa para arrastar e enquadrar cosmético"
    onpointerdown={handlePointerDown}
    onpointermove={handlePointerMove}
    onpointerup={handlePointerUp}
    onpointercancel={handlePointerUp}
    onwheel={handleWheel}
  >
    {#if isFrame}
      <div class="avatar-stage-inner">
        <UserAvatar
          user={profile}
          avatarId={profile?.avatar_id}
          crop={profile?.avatar_crop}
          frameId={null}
          frameUrl={assetUrl}
          frameScale={frameScale}
          frameOffsetX={frameOffsetX}
          frameOffsetY={frameOffsetY}
          frameFit={frameFit}
          displayName={itemName || 'Moldura'}
          size={112}
        />
        {#if showCircleGuide}
          <div class="circle-guide-ring" aria-hidden="true"></div>
        {/if}
      </div>
    {:else if isBadge}
      <div class="badge-stage-inner">
        <img
          src={assetUrl}
          alt={itemName || 'Emblema'}
          class="framing-img"
          style={mediaImageStyle}
          draggable="false"
        />
      </div>
    {:else}
      <img
        src={assetUrl}
        alt={itemName || 'Banner'}
        class="framing-img banner-stage-img"
        style={mediaImageStyle}
        draggable="false"
      />
      <div class="banner-stage-overlay" aria-hidden="true">
        <div class="overlay-card-sample">
          {#if bannerPreviewMode === 'profile'}
            <div class="overlay-avatar-dot"></div>
            <div>
              <strong>{profile?.display_name || 'Leitor Nox'}</strong>
              <span>Capa de Perfil</span>
            </div>
          {:else}
            <strong>@{profile?.username || 'leitor_nox'}</strong>
            <span>Prévia de legibilidade com o banner equipado</span>
          {/if}
        </div>
      </div>
    {/if}

    <span class="drag-pill" aria-hidden="true">
      <Move size={13} />
      <span>{isDragging ? 'Solte para fixar' : 'Arraste para ajustar'}</span>
    </span>
  </div>

  <div class="framing-toolbar">
    <div class="zoom-row">
      <button
        type="button"
        class="tool-icon-btn"
        data-testid="framing-zoom-out"
        aria-label="Reduzir zoom"
        onclick={() => adjustZoom(-0.1)}
      >
        <ZoomOut size={16} />
      </button>

      {#if isFrame}
        <input
          type="range"
          min="0.5"
          max="4"
          step="0.01"
          bind:value={frameScale}
          aria-label="Zoom do cosmético"
          class="zoom-slider"
        />
      {:else}
        <input
          type="range"
          min="0.5"
          max="3"
          step="0.01"
          value={normalizedMedia.zoom}
          oninput={(e) => {
            mediaFraming = {
              ...normalizedMedia,
              zoom: Number((e.currentTarget as HTMLInputElement).value)
            };
          }}
          aria-label="Zoom do cosmético"
          class="zoom-slider"
        />
      {/if}

      <button
        type="button"
        class="tool-icon-btn"
        data-testid="framing-zoom-in"
        aria-label="Ampliar zoom"
        onclick={() => adjustZoom(0.1)}
      >
        <ZoomIn size={16} />
      </button>
    </div>

    <div class="quick-actions-row">
      <button
        type="button"
        class="action-chip"
        data-testid="framing-reset"
        onclick={handleReset}
      >
        <RotateCcw size={14} />
        <span>Centralizar</span>
      </button>

      <button
        type="button"
        class="action-chip"
        data-testid="framing-fit-toggle"
        onclick={toggleFit}
      >
        {#if currentFit === 'cover'}
          <Minimize2 size={14} />
          <span>Mostrar tudo (sem cortar)</span>
        {:else}
          <Maximize2 size={14} />
          <span>Preencher espaço</span>
        {/if}
      </button>

      {#if isFrame}
        <button
          type="button"
          class="action-chip"
          class:is-on={showCircleGuide}
          onclick={() => (showCircleGuide = !showCircleGuide)}
        >
          <span>{showCircleGuide ? '✓ Guia Circular' : 'Guia Circular'}</span>
        </button>

        {#if onAutoFit}
          <button
            type="button"
            class="action-chip accent"
            onclick={onAutoFit}
          >
            <Sparkles size={14} />
            <span>Auto-detectar</span>
          </button>
        {/if}
      {/if}
    </div>

    {#if autoFitNotice}
      <p class="auto-fit-msg">{autoFitNotice}</p>
    {/if}
  </div>
</div>

<style>
  .cosmetic-framing-editor {
    background: rgba(17, 19, 31, 0.9);
    border: 1px solid rgba(168, 85, 247, 0.28);
    border-radius: 14px;
    padding: 0.9rem;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .framing-top-bar {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 0.75rem;
    flex-wrap: wrap;
  }

  .framing-heading {
    margin: 0;
    font-size: 0.9rem;
    font-weight: 700;
    color: #f3e8ff;
  }

  .framing-help {
    margin: 0.2rem 0 0;
    font-size: 0.76rem;
    color: #9ca3af;
    line-height: 1.35;
  }

  .framing-badges {
    display: flex;
    gap: 0.35rem;
    flex-wrap: wrap;
  }

  .framing-stat {
    font-size: 0.72rem;
    font-weight: 600;
    color: #d8b4fe;
    background: rgba(168, 85, 247, 0.14);
    border: 1px solid rgba(168, 85, 247, 0.28);
    padding: 0.22rem 0.55rem;
    border-radius: 999px;
    font-variant-numeric: tabular-nums;
  }

  .preview-mode-pills {
    display: flex;
    gap: 0.4rem;
    flex-wrap: wrap;
  }

  .mode-pill {
    min-height: 36px;
    padding: 0.35rem 0.7rem;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(255, 255, 255, 0.04);
    color: #cbd5e1;
    font-size: 0.75rem;
    font-weight: 600;
    cursor: pointer;
  }

  .mode-pill.active {
    background: rgba(168, 85, 247, 0.22);
    border-color: rgba(192, 132, 252, 0.65);
    color: #f5f3ff;
  }

  .framing-canvas {
    position: relative;
    width: 100%;
    height: 184px;
    margin: 0 auto;
    border-radius: 12px;
    border: 1px solid rgba(255, 255, 255, 0.16);
    overflow: hidden;
    touch-action: none;
    user-select: none;
    cursor: grab;
    display: flex;
    align-items: center;
    justify-content: center;
    background-color: #141624;
    background-image:
      linear-gradient(45deg, rgba(255, 255, 255, 0.045) 25%, transparent 25%),
      linear-gradient(-45deg, rgba(255, 255, 255, 0.045) 25%, transparent 25%),
      linear-gradient(45deg, transparent 75%, rgba(255, 255, 255, 0.045) 75%),
      linear-gradient(-45deg, transparent 75%, rgba(255, 255, 255, 0.045) 75%);
    background-size: 16px 16px;
    background-position: 0 0, 0 8px, 8px -8px, -8px 0;
  }

  .framing-canvas.is-dragging {
    cursor: grabbing;
    border-color: rgba(192, 132, 252, 0.85);
  }

  .framing-canvas.is-frame {
    height: 200px;
  }

  .framing-canvas.is-banner-comment {
    height: 150px;
  }

  .framing-canvas.is-banner-mobile {
    max-width: 320px;
    height: 128px;
  }

  .framing-canvas.is-banner-profile {
    height: 196px;
  }

  .framing-canvas.is-badge {
    height: 160px;
  }

  .framing-img {
    width: 100%;
    height: 100%;
    pointer-events: none;
    display: block;
  }

  .banner-stage-img {
    position: absolute;
    inset: 0;
    z-index: 1;
  }

  .badge-stage-inner {
    width: 112px;
    height: 112px;
    border-radius: 16px;
    border: 1px dashed rgba(223, 194, 141, 0.45);
    overflow: hidden;
    display: flex;
    align-items: center;
    justify-content: center;
    pointer-events: none;
  }

  .avatar-stage-inner {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    pointer-events: none;
  }

  .circle-guide-ring {
    position: absolute;
    width: 112px;
    height: 112px;
    border-radius: 50%;
    border: 2px dashed rgba(56, 189, 248, 0.85);
    box-shadow: 0 0 0 999px rgba(9, 11, 20, 0.25);
    pointer-events: none;
  }

  .banner-stage-overlay {
    position: relative;
    z-index: 2;
    width: 100%;
    height: 100%;
    padding: 0.75rem;
    background: linear-gradient(180deg, rgba(10, 12, 22, 0.18) 0%, rgba(10, 12, 22, 0.78) 100%);
    display: flex;
    align-items: flex-end;
    pointer-events: none;
  }

  .overlay-card-sample {
    display: flex;
    align-items: center;
    gap: 0.55rem;
    color: #f8fafc;
    font-size: 0.78rem;
    text-shadow: 0 1px 4px rgba(0, 0, 0, 0.85);
  }

  .overlay-card-sample strong {
    display: block;
    font-size: 0.82rem;
  }

  .overlay-card-sample span {
    display: block;
    font-size: 0.72rem;
    color: #cbd5e1;
  }

  .overlay-avatar-dot {
    width: 34px;
    height: 34px;
    border-radius: 50%;
    background: rgba(168, 85, 247, 0.55);
    border: 2px solid rgba(255, 255, 255, 0.75);
    flex-shrink: 0;
  }

  .drag-pill {
    position: absolute;
    top: 8px;
    right: 8px;
    z-index: 3;
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    font-size: 0.7rem;
    font-weight: 600;
    color: #f8fafc;
    background: rgba(11, 13, 24, 0.78);
    border: 1px solid rgba(255, 255, 255, 0.16);
    border-radius: 999px;
    padding: 0.22rem 0.55rem;
    pointer-events: none;
  }

  .framing-toolbar {
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
  }

  .zoom-row {
    display: flex;
    align-items: center;
    gap: 0.6rem;
  }

  .tool-icon-btn {
    min-width: 44px;
    min-height: 44px;
    border-radius: 10px;
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: rgba(255, 255, 255, 0.06);
    color: #e2e8f0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    flex-shrink: 0;
  }

  .tool-icon-btn:hover {
    background: rgba(168, 85, 247, 0.2);
    border-color: rgba(192, 132, 252, 0.5);
  }

  .zoom-slider {
    flex: 1;
    accent-color: #a855f7;
    min-height: 32px;
  }

  .quick-actions-row {
    display: flex;
    flex-wrap: wrap;
    gap: 0.45rem;
  }

  .action-chip {
    min-height: 40px;
    padding: 0.4rem 0.72rem;
    border-radius: 10px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(255, 255, 255, 0.05);
    color: #e2e8f0;
    font-size: 0.78rem;
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    cursor: pointer;
  }

  .action-chip.is-on {
    background: rgba(56, 189, 248, 0.16);
    border-color: rgba(56, 189, 248, 0.55);
    color: #bae6fd;
  }

  .action-chip.accent {
    background: rgba(168, 85, 247, 0.16);
    border-color: rgba(168, 85, 247, 0.45);
    color: #e9d5ff;
  }

  .auto-fit-msg {
    margin: 0;
    font-size: 0.75rem;
    color: #cbd5e1;
  }
</style>
