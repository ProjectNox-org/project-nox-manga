<script lang="ts">
  import { invalidateAll } from '$app/navigation';
  import { Check, Crown, ShieldCheck, ShoppingBag, Users } from '@lucide/svelte';
  import CosmeticPreview from '$lib/components/CosmeticPreview.svelte';
  import {
    COSMETIC_CATEGORIES,
    filterCosmetics,
    getCategoryCounts,
    getOriginBadgeLabel,
    groupTitlesByCategory,
    isCosmeticEquipped,
    type Cosmetic,
    type CosmeticCategory,
    type TitleCategory
  } from '$lib/cosmetics-profile';

  let { items, member, profile }: { items: Cosmetic[]; member: Record<string, any>; profile: Record<string, any> } = $props();
  let category = $state<CosmeticCategory['id']>('ALL');
  let busyId = $state<string | null>(null);
  let error = $state('');

  const RARITY_CONFIG: Record<string, { label: string; color: string; bg: string; border: string }> = {
    COMUM: { label: 'Comum', color: '#94a3b8', bg: 'rgba(148, 163, 184, 0.12)', border: 'rgba(148, 163, 184, 0.3)' },
    INCOMUM: { label: 'Incomum', color: '#10b981', bg: 'rgba(16, 185, 129, 0.12)', border: 'rgba(16, 185, 129, 0.35)' },
    RARA: { label: 'Rara', color: '#38bdf8', bg: 'rgba(56, 189, 248, 0.12)', border: 'rgba(56, 189, 248, 0.35)' },
    EPICA: { label: 'Épica', color: '#c084fc', bg: 'rgba(192, 132, 252, 0.12)', border: 'rgba(192, 132, 252, 0.35)' },
    LENDARIA: { label: 'Lendária', color: '#fbbf24', bg: 'rgba(251, 191, 36, 0.12)', border: 'rgba(251, 191, 36, 0.35)' },
    MITICA: { label: 'Mítica', color: '#f43f5e', bg: 'rgba(244, 63, 94, 0.15)', border: 'rgba(244, 63, 94, 0.45)' }
  };

  let counts = $derived(getCategoryCounts(items));
  let filteredItems = $derived(filterCosmetics(items, category));
  let titleGroups = $derived(category === 'TITLE' ? groupTitlesByCategory(filteredItems) : []);

  function resolveOriginText(item: Cosmetic): string | null {
    if (item.origin_label) return item.origin_label;
    if (item.origin) return getOriginBadgeLabel(item.origin);
    return null;
  }

  function resolveEquipSlot(item: Cosmetic): string | undefined {
    if (item.equip_slot) return item.equip_slot;
    if (item.kind === 'TITLE') {
      if (item.title_category === 'SITE' || item.id.startsWith('site_')) return 'SITE_TITLE';
      if (item.title_category === 'SCAN' || item.id.startsWith('scan:')) return 'SCAN_TITLE';
      return 'TITLE';
    }
    return item.kind || undefined;
  }

  function categoryHint(cat: TitleCategory): string {
    if (cat === 'LOJA_RANKING') return 'Títulos comprados na Loja Cósmica ou desbloqueados gratuitamente por nível e ranking (máx. 1 ativo).';
    if (cat === 'SITE') return 'Título institucional vinculado ao seu cargo oficial no Project Nox (máx. 1 ativo).';
    return 'Título vinculado às suas participações ativas em equipes de Scans (máx. 1 ativo).';
  }

  async function toggle(item: Cosmetic) {
    busyId = item.id;
    error = '';
    const equipped = isCosmeticEquipped(item, member);
    const slot = resolveEquipSlot(item);
    try {
      const response = await fetch('/api/shop/equip', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: item.kind,
          ...(slot && slot !== item.kind ? { slot } : {}),
          itemId: equipped ? '' : item.id
        })
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message || result.error || 'Não foi possível atualizar o cosmético.');
      if (typeof window !== 'undefined') {
        const userId = profile?.id || member?.id;
        const nextValue = equipped ? null : item.id;
        const fallbackUpdate: Record<string, any> = {};
        if (slot === 'AVATAR_FRAME' || item.kind === 'AVATAR_FRAME') fallbackUpdate.avatar_frame_id = nextValue;
        else if (slot === 'NAME_COLOR' || item.kind === 'NAME_COLOR') fallbackUpdate.name_color = nextValue;
        else if (slot === 'SITE_TITLE') {
          fallbackUpdate.equipped_site_title_id = nextValue;
          fallbackUpdate.equipped_site_title_name = equipped ? null : item.name;
        } else if (slot === 'SCAN_TITLE') {
          fallbackUpdate.equipped_scan_title_id = nextValue;
        } else if (slot === 'TITLE' || item.kind === 'TITLE') {
          fallbackUpdate.equipped_title_id = nextValue;
          fallbackUpdate.equipped_title_name = equipped ? null : item.name;
          fallbackUpdate.equipped_title_rarity = equipped ? null : (item.rarity || null);
        } else if (slot === 'PROFILE_BANNER' || slot === 'COMMENT_BANNER' || item.kind === 'PROFILE_BANNER' || item.kind === 'COMMENT_BANNER') {
          fallbackUpdate.equipped_banner_id = nextValue;
          fallbackUpdate.equipped_comment_banner_id = nextValue;
        }

        const updatedFields = {
          ...(result.profile && typeof result.profile === 'object' ? result.profile : fallbackUpdate),
          ...(userId ? { id: userId } : {})
        };
        if (updatedFields.id) {
          window.dispatchEvent(new CustomEvent('nox:profile-updated', { detail: updatedFields }));
        }
        window.dispatchEvent(new CustomEvent('nox:achievement-check'));
      }
      await invalidateAll();
    } catch (cause) {
      error = cause instanceof Error ? cause.message : 'Não foi possível atualizar o cosmético.';
    } finally {
      busyId = null;
    }
  }
</script>

{#if items.length === 0}
  <div class="empty-state">
    <ShoppingBag size={36} />
    <p>Você ainda não possui itens cosméticos desbloqueados nesta conta. Visite a Loja Nox para explorar molduras, cores e banners!</p>
    <a href="/loja" class="btn-primary">Visitar Loja Nox</a>
  </div>
{:else}
  <div class="inventory-toolbar" role="group" aria-label="Filtrar cosméticos">
    {#each COSMETIC_CATEGORIES as option (option.id)}
      <button
        type="button"
        class:active={category === option.id}
        aria-pressed={category === option.id}
        onclick={() => (category = option.id)}
      >{option.label} <span>{counts[option.id] ?? 0}</span></button>
    {/each}
  </div>

  {#if category === 'TITLE'}
    <p class="titles-cap-hint">
      Você pode manter até <strong>1 título ativo em cada categoria</strong> (Loja / Ranking, Site e Scans), exibindo até 3 títulos simultaneamente no seu perfil.
    </p>
  {/if}

  {#if error}<p class="inventory-error" role="alert">{error}</p>{/if}

  {#if filteredItems.length === 0}
    <div class="empty-state"><p>Nenhum cosmético disponível nesta categoria.</p><a href="/loja">Ver Loja Nox</a></div>
  {:else if category === 'TITLE'}
    <div class="title-subgroups">
      {#each titleGroups as group (group.category)}
        <section
          class="title-group-section"
          class:wide={group.category === 'LOJA_RANKING' || group.items.length > 2 || titleGroups.length === 1}
          aria-label={`Categoria de títulos: ${group.label}`}
        >
          <div class="title-group-header">
            <div class="title-group-heading">
              {#if group.category === 'SITE'}
                <ShieldCheck size={16} />
              {:else if group.category === 'SCAN'}
                <Users size={16} />
              {:else}
                <Crown size={16} />
              {/if}
              <h3>{group.label}</h3>
              <span class="group-count">{group.items.length}</span>
            </div>
            <p class="group-hint">{categoryHint(group.category)}</p>
          </div>

          <div class="cosmetics-grid">
            {#each group.items as item (item.id)}
              {@const equipped = isCosmeticEquipped(item, member)}
              {@const rarityConf = item.rarity ? (RARITY_CONFIG[item.rarity] || RARITY_CONFIG.COMUM) : null}
              {@const originLabel = resolveOriginText(item)}
              <article class="cosmetic-card" class:equipped data-item-id={item.id}>
                <div class="preview">
                  {#if rarityConf}
                    <span
                      class="rarity-chip"
                      style="color: {rarityConf.color}; background: {rarityConf.bg}; border-color: {rarityConf.border};"
                    >{rarityConf.label}</span>
                  {/if}
                  {#if originLabel}
                    <span class="origin-chip">{originLabel}</span>
                  {/if}
                  <CosmeticPreview {item} {profile} size={84} />
                </div>
                <h3>{item.name}</h3>
                {#if item.description}<p>{item.description}</p>{/if}
                <div class="card-footer">
                  <span class:equipped class="status">{equipped ? 'Equipado' : 'Disponível'}</span>
                  <button type="button" disabled={busyId !== null} onclick={() => toggle(item)}>
                    {#if equipped}<Check size={15} />Desequipar{:else}Equipar{/if}
                  </button>
                </div>
              </article>
            {/each}
          </div>
        </section>
      {/each}
    </div>
  {:else}
    <div class="cosmetics-grid">
      {#each filteredItems as item (item.id)}
        {@const equipped = isCosmeticEquipped(item, member)}
        {@const rarityConf = item.rarity ? (RARITY_CONFIG[item.rarity] || RARITY_CONFIG.COMUM) : null}
        {@const originLabel = resolveOriginText(item)}
        <article class="cosmetic-card" class:equipped data-item-id={item.id}>
          <div class="preview">
            {#if rarityConf}
              <span
                class="rarity-chip"
                style="color: {rarityConf.color}; background: {rarityConf.bg}; border-color: {rarityConf.border};"
              >{rarityConf.label}</span>
            {/if}
            {#if originLabel}
              <span class="origin-chip">{originLabel}</span>
            {/if}
            <CosmeticPreview {item} {profile} size={84} />
          </div>
          <h3>{item.name}</h3>
          {#if item.description}<p>{item.description}</p>{/if}
          <div class="card-footer">
            <span class:equipped class="status">{equipped ? 'Equipado' : 'Disponível'}</span>
            <button type="button" disabled={busyId !== null} onclick={() => toggle(item)}>
              {#if equipped}<Check size={15} />Desequipar{:else}Equipar{/if}
            </button>
          </div>
        </article>
      {/each}
    </div>
  {/if}
{/if}

<style>
  .inventory-toolbar { display: flex; flex-wrap:wrap; gap: .5rem; padding-bottom: .75rem; }
  .inventory-toolbar button { min-height:44px; white-space: nowrap; border: 1px solid rgba(255,255,255,.13); border-radius: 999px; padding: .45rem .85rem; background: rgba(255,255,255,.04); color: #cbd5e1; font-weight: 700; cursor: pointer; display: inline-flex; align-items: center; gap: .4rem; }
  .inventory-toolbar button.active { border-color: #a78bfa; background: rgba(139,92,246,.22); color: #fff; }
  .inventory-toolbar span { opacity: .75; font-size: .82em; }
  .titles-cap-hint { margin: 0 0 1rem; padding: .65rem .85rem; border-radius: 10px; border: 1px solid rgba(167, 139, 250, 0.22); background: rgba(139, 92, 246, 0.08); color: #cbd5e1; font-size: .85rem; line-height: 1.45; }
  .title-subgroups { display: grid; grid-template-columns: 1fr; gap: 1rem; align-items: stretch; }
  .title-group-section { display: flex; flex-direction: column; gap: .8rem; padding: .95rem 1rem 1rem; border-radius: 14px; border: 1px solid rgba(255,255,255,.08); background: rgba(10,13,24,.55); min-width: 0; }
  .title-group-section.wide { grid-column: 1 / -1; }
  .title-group-header { display: flex; flex-direction: column; gap: .2rem; border-bottom: 1px solid rgba(255,255,255,.07); padding-bottom: .5rem; }
  .title-group-heading { display: flex; align-items: center; gap: .45rem; color: #f8fafc; }
  .title-group-heading h3 { margin: 0; font-size: .98rem; font-weight: 800; color: #f8fafc; }
  .group-count { font-size: .75rem; font-weight: 800; padding: .12rem .5rem; border-radius: 999px; background: rgba(255,255,255,.08); color: #cbd5e1; }
  .group-hint { margin: 0; color: #94a3b8; font-size: .8rem; }
  .cosmetics-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(175px, 1fr)); gap: 1rem; }
  @media (min-width: 900px) {
    .title-subgroups { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .title-group-section:not(.wide) .cosmetics-grid { grid-template-columns: repeat(auto-fill, minmax(210px, 280px)); }
  }
  .cosmetic-card { overflow: hidden; padding: 0; border: 1px solid rgba(255,255,255,.1); border-radius: 12px; background: rgba(13,16,28,.72); transition: transform .2s ease, border-color .2s ease; display: flex; flex-direction: column; }
  .cosmetic-card:hover { transform: translateY(-2px); border-color: rgba(167,139,250,.65); }
  .cosmetic-card.equipped { border-color: rgba(223,194,141,.7); box-shadow: 0 0 20px -2px rgba(223,194,141,.25); }
  .preview { position: relative; min-height: 130px; display: flex; align-items: center; justify-content: center; background: radial-gradient(circle, rgba(139,92,246,.08), rgba(10,12,20,.9)); border-bottom: 1px solid rgba(255,255,255,.06); padding-top: 1.4rem; }
  .rarity-chip { position: absolute; top: 10px; left: 10px; padding: 0.2rem 0.55rem; border-radius: 6px; font-size: 0.68rem; font-weight: 800; text-transform: uppercase; letter-spacing: 0.04em; border: 1px solid; z-index: 2; }
  .origin-chip { position: absolute; top: 10px; right: 10px; padding: 0.18rem 0.5rem; border-radius: 6px; font-size: 0.66rem; font-weight: 700; background: rgba(15, 23, 42, 0.78); color: #cbd5e1; border: 1px solid rgba(255, 255, 255, 0.14); z-index: 2; }
  .cosmetic-card > h3 { margin: .9rem 1rem .35rem; color: #fff; font-size: .96rem; overflow-wrap: anywhere; }
  .cosmetic-card > p { margin: 0 1rem 1rem; color: #94a3b8; font-size: .82rem; display: -webkit-box; line-clamp: 2; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; flex: 1 1 auto; }
  /* Narrow grid columns cannot fit status + action on one line; wrapping keeps the
     button inside the card instead of letting overflow:hidden clip it. */
  .card-footer { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .5rem .6rem; padding: 0 1rem 1rem; }
  .status { flex: 0 0 auto; color: #94a3b8; font-size: .75rem; font-weight: 700; }.status.equipped { color: #dfc28d; }
  .card-footer button { display: inline-flex; flex: 1 1 auto; justify-content: center; min-width: 0; min-height: 40px; align-items: center; gap: .3rem; border: 0; border-radius: 7px; padding: .45rem .65rem; background: #7c3aed; color: white; font-weight: 700; cursor: pointer; }.card-footer button:disabled { opacity: .55; cursor: wait; }
  .inventory-error { color: #fca5a5; margin: 0 0 1rem; }
  .empty-state { display: grid; justify-items: center; gap: .75rem; padding: 2rem; text-align: center; color: #94a3b8; }.empty-state a { color: #c4b5fd; font-weight: 700; }
  @media (prefers-reduced-motion: reduce) { .cosmetic-card { transition: none; }.cosmetic-card:hover { transform: none; } }
  @media (max-width: 359px) { .cosmetics-grid { grid-template-columns: 1fr; } }
</style>
