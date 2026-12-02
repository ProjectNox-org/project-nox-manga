<script lang="ts">
  import { Crown, ShieldCheck, Users } from '@lucide/svelte';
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
  let titleCat = $derived(item.title_category || 'LOJA_RANKING');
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
    padding: 0 0.5rem;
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
    padding: 0.42rem 0.85rem;
    background: rgba(223, 194, 141, 0.15);
    border: 1px solid rgba(223, 194, 141, 0.4);
    border-radius: 9999px;
    color: #dfc28d;
    font-size: 0.82rem;
    font-weight: 700;
    line-height: 1.2;
    max-width: 100%;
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
    color: white;
    font-weight: 700;
    font-size: 0.8rem;
    text-shadow: 0 2px 6px rgba(0, 0, 0, 0.85);
    background: rgba(0, 0, 0, 0.45);
    padding: 0.25rem 0.65rem;
    border-radius: 9999px;
  }
</style>
