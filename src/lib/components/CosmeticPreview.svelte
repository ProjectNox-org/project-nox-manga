<script lang="ts">
  import { Crown } from '@lucide/svelte';
  import UserAvatar from '$lib/components/UserAvatar.svelte';
  import { CURATED_BANNER_BACKGROUNDS } from '$lib/cosmetic-banners';
  import { getNameColorInfo } from '$lib/name-colors';

  type Item = Record<string, any>;
  let { item, profile, variant = null, size = 72 }: {
    item: Item;
    profile: Record<string, any> | null | undefined;
    variant?: string | null;
    size?: number;
  } = $props();

  let style = $derived(item.style_data || {});
  let bannerBackground = $derived(
    CURATED_BANNER_BACKGROUNDS[item.id] || item.asset_url || style.background || '#1e1b4b'
  );
  let colorInfo = $derived(getNameColorInfo(item.id));
</script>

{#if item.kind === 'AVATAR_FRAME'}
  <div class="frame-demo-wrap">
    <UserAvatar
      user={profile}
      avatarId={profile?.avatar_id}
      crop={profile?.avatar_crop}
      frameId={item.asset_url ? null : item.id}
      frameUrl={item.asset_url || null}
      frameScale={style.frame_scale}
      frameOffsetX={style.frame_offset_x}
      frameOffsetY={style.frame_offset_y}
      frameFit={style.frame_fit}
      frameColor={variant === 'default' ? null : variant}
      displayName={item.name}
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
    <span class="title-demo-badge"><Crown size={13} /><span>{item.name}</span></span>
  </div>
{:else if item.kind === 'PROFILE_BANNER' || item.kind === 'COMMENT_BANNER'}
  <div class="banner-demo-wrap" style={`background: ${bannerBackground};`}>
    <span class="banner-label">{item.name}</span>
  </div>
{:else if item.kind === 'BADGE'}
  <span
    class="badge-demo"
    style={`color: ${style.color || '#dfc28d'}; background: ${style.background || 'rgba(223, 194, 141, 0.15)'};`}
  >{item.name}</span>
{/if}

<style>
  .frame-demo-wrap, .color-demo-wrap, .title-demo-wrap {
    display: flex;
    align-items: center;
    justify-content: center;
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
    gap: 0.4rem;
    padding: 0.4rem 0.9rem;
    background: rgba(223, 194, 141, 0.15);
    border: 1px solid rgba(223, 194, 141, 0.4);
    border-radius: 9999px;
    color: #dfc28d;
    font-size: 0.85rem;
    font-weight: 800;
  }
  .banner-demo-wrap {
    width: 90%;
    aspect-ratio: 16 / 6;
    border-radius: 10px;
    display: flex;
    align-items: center;
    justify-content: center;
    border: 1px solid rgba(255, 255, 255, 0.1);
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.5);
    position: relative;
    overflow: hidden;
  }
  .banner-label {
    font-size: 0.8rem;
    font-weight: 700;
    color: #ffffff;
    text-shadow: 0 1px 4px rgba(0, 0, 0, 0.8);
    position: relative;
    z-index: 1;
  }
  @media (prefers-reduced-motion: reduce) {
    .color-demo-text { transition: none; }
  }
</style>
