<script lang="ts">
  import { Crown, ShieldCheck, Users } from '@lucide/svelte';
  import UserAvatar from '$lib/components/UserAvatar.svelte';
  import { resolveBannerBackground } from '$lib/cosmetic-banners';
  import { getCosmeticImageStyle } from '$lib/cosmetic-framing';
  import { getNameColorInfo } from '$lib/name-colors';
  import { resolveMediaResizeUrl } from '$lib/covers';
  import { gifPerf, isGifUrl } from '$lib/actions/gif-perf';

  type Item = Record<string, any>;
  let { item, profile, variant = null, size = 72, preferPoster = false }: {
    item: Item;
    profile: Record<string, any> | null | undefined;
    variant?: string | null;
    size?: number;
    preferPoster?: boolean;
  } = $props();

  let style = $derived(item.style_data || {});
  let frameAssetUrl = $derived(item.asset_url ? resolveMediaResizeUrl(item.asset_url, 384) : null);
  let bannerAssetUrl = $derived(item.asset_url ? resolveMediaResizeUrl(item.asset_url, 384) : null);
  let badgeAssetUrl = $derived(item.asset_url ? resolveMediaResizeUrl(item.asset_url, 192) : null);
  let itemIsAnimated = $derived(
    Boolean(item.is_animated || style.is_animated || isGifUrl(item.asset_url))
  );
  let bannerBackground = $derived(
    (bannerAssetUrl ? `url(${bannerAssetUrl}) center/cover no-repeat` : null) ||
      style.background ||
      resolveBannerBackground(item.id) ||
      '#1e1b4b'
  );
  let colorInfo = $derived.by(() => {
    if (item.kind === 'NAME_COLOR' && item.style_data && (item.style_data.style || item.style_data.color || item.style_data.gradient)) {
      const s = item.style_data;
      const className = s.animationClass || (s.gradient || s.isGradient ? 'nox-anim-grad-flow' : 'nox-color-static');
      const inlineStyle =
        s.style ||
        (s.gradient
          ? `background-image: ${s.gradient};`
          : `color: ${s.color || '#ffffff'}; text-shadow: 0 0 8px ${s.color || '#ffffff'}66;`);
      return { className, style: inlineStyle, isAnimated: className !== 'nox-color-static', rawColor: s.color || null };
    }
    return getNameColorInfo(item.id);
  });
  let titleCat = $derived(item.title_category || 'LOJA_RANKING');
</script>

{#if item.kind === 'AVATAR_FRAME'}
  <div class="frame-demo-wrap">
    <UserAvatar
      user={profile}
      avatarId={profile?.avatar_id}
      crop={profile?.avatar_crop}
      frameId={frameAssetUrl ? null : item.id}
      frameUrl={frameAssetUrl}
      frameScale={style.frame_scale}
      frameOffsetX={style.frame_offset_x}
      frameOffsetY={style.frame_offset_y}
      frameFit={style.frame_fit}
      frameColor={variant === 'default' ? null : variant}
      displayName={item.name}
      {preferPoster}
      {size}
    />
  </div>
{:else if item.kind === 'NAME_COLOR'}
  <div class="color-demo-wrap">
    <span class="color-demo-text {colorInfo.className}" style={colorInfo.style}>
      {profile?.username || 'ProjetoNox'}
    </span>
  </div>
{:else if item.kind === 'TITLE'}
  <div class="title-demo-wrap">
    <span
      class="title-demo-badge"
      class:is-site={titleCat === 'SITE'}
      class:is-scan={titleCat === 'SCAN'}
    >
      {#if titleCat === 'SITE'}
        <ShieldCheck size={13} />
      {:else if titleCat === 'SCAN'}
        <Users size={13} />
      {:else}
        <Crown size={13} />
      {/if}
      <span>{item.name}</span>
    </span>
  </div>
{:else if item.kind === 'PROFILE_BANNER' || item.kind === 'COMMENT_BANNER'}
  <div
    class="banner-demo-wrap"
    style={!item.asset_url ? `background: ${bannerBackground};` : 'background: #141624;'}
  >
    {#if bannerAssetUrl}
      <img
        src={bannerAssetUrl}
        alt=""
        class="cosmetic-banner-media"
        loading="lazy"
        decoding="async"
        use:gifPerf={{ isAnimated: itemIsAnimated, pauseOffscreen: true, pauseHidden: true }}
        style={getCosmeticImageStyle(style.media_framing, 'cover')}
      />
    {/if}
    <span class="banner-label">{item.name}</span>
  </div>
{:else if item.kind === 'BADGE'}
  {#if badgeAssetUrl}
    <span class="badge-demo-img-wrap" title={item.name}>
      <img
        src={badgeAssetUrl}
        alt={item.name}
        class="badge-demo-img"
        loading="lazy"
        decoding="async"
        use:gifPerf={{ isAnimated: itemIsAnimated, pauseOffscreen: true, pauseHidden: true }}
        style={getCosmeticImageStyle(style.media_framing, 'contain')}
      />
      <span>{item.name}</span>
    </span>
  {:else}
    <span
      class="badge-demo"
      style={`color: ${style.color || '#dfc28d'}; background: ${style.background || 'rgba(223, 194, 141, 0.15)'};`}
    >{item.name}</span>
  {/if}
{/if}

<style>
  .frame-demo-wrap, .color-demo-wrap, .title-demo-wrap {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0 0.5rem;
    min-width: 0;
    max-width: 100%;
  }
  .color-demo-text {
    font-size: 1.4rem;
    font-weight: 800;
    display: inline-block;
    transition: transform 0.2s ease;
  }
  .title-demo-badge, .badge-demo {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.35rem;
    padding: 0.28rem 0.65rem;
    background: rgba(223, 194, 141, 0.15);
    border: 1px solid rgba(223, 194, 141, 0.4);
    border-radius: 9999px;
    color: #dfc28d;
    font-size: clamp(0.72rem, 2.8vw, 0.82rem);
    font-weight: 700;
    line-height: 1.25;
    max-width: 100%;
    min-width: 0;
    overflow-wrap: anywhere;
    text-align: center;
  }
  .title-demo-badge.is-site {
    background: rgba(244, 63, 94, 0.14);
    border-color: rgba(251, 113, 133, 0.45);
    color: #fda4af;
  }
  .title-demo-badge.is-scan {
    background: rgba(56, 189, 248, 0.14);
    border-color: rgba(56, 189, 248, 0.42);
    color: #7dd3fc;
  }
  .banner-demo-wrap {
    width: 100%;
    height: 100%;
    min-height: 112px;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0.5rem 0.75rem;
    border-radius: 8px;
    position: relative;
    overflow: hidden;
  }
  .banner-label {
    position: relative;
    z-index: 1;
    color: white;
    font-weight: 700;
    font-size: 0.8rem;
    text-shadow: 0 2px 6px rgba(0, 0, 0, 0.85);
    background: rgba(0, 0, 0, 0.45);
    padding: 0.25rem 0.65rem;
    border-radius: 9999px;
  }
  .cosmetic-banner-media {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    pointer-events: none;
  }
  .badge-demo-img-wrap {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    padding: 0.3rem 0.7rem;
    border-radius: 9999px;
    background: rgba(223, 194, 141, 0.12);
    border: 1px solid rgba(223, 194, 141, 0.35);
    color: #dfc28d;
    font-size: 0.8rem;
    font-weight: 700;
  }
  .badge-demo-img {
    width: 24px;
    height: 24px;
    border-radius: 6px;
    flex-shrink: 0;
  }
</style>
