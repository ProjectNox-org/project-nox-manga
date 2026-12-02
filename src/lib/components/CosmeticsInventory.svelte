<script lang="ts">
  import { invalidateAll } from '$app/navigation';
  import { Check, ShoppingBag } from '@lucide/svelte';
  import CosmeticPreview from '$lib/components/CosmeticPreview.svelte';
  import {
    COSMETIC_CATEGORIES,
    filterCosmetics,
    getCategoryCounts,
    isCosmeticEquipped,
    type Cosmetic,
    type CosmeticCategory
  } from '$lib/cosmetics-profile';

  let { items, member, profile }: { items: Cosmetic[]; member: Record<string, any>; profile: Record<string, any> } = $props();
  let category = $state<CosmeticCategory>('ALL');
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

  async function toggle(item: Cosmetic) {
    busyId = item.id;
    error = '';
    const equipped = isCosmeticEquipped(item, member);
    try {
      const response = await fetch('/api/shop/equip', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: item.kind, itemId: equipped ? '' : item.id })
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message || result.error || 'Não foi possível atualizar o cosmético.');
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
    <p>Você ainda não possui itens cosméticos. Visite a Loja Nox para adquirir molduras e cores!</p>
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
  {#if error}<p class="inventory-error" role="alert">{error}</p>{/if}
  {#if filteredItems.length === 0}
    <div class="empty-state"><p>Nenhum cosmético nesta categoria.</p><a href="/loja">Ver Loja Nox</a></div>
  {:else}
    <div class="cosmetics-grid">
      {#each filteredItems as item (item.id)}
        {@const equipped = isCosmeticEquipped(item, member)}
        {@const rarityConf = item.rarity ? (RARITY_CONFIG[item.rarity] || RARITY_CONFIG.COMUM) : null}
        <article class="cosmetic-card" class:equipped>
          <div class="preview">
            {#if rarityConf}
              <span
                class="rarity-chip"
                style="color: {rarityConf.color}; background: {rarityConf.bg}; border-color: {rarityConf.border};"
              >{rarityConf.label}</span>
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
  .inventory-toolbar button { min-height:44px; white-space: nowrap; border: 1px solid rgba(255,255,255,.13); border-radius: 999px; padding: .45rem .75rem; background: rgba(255,255,255,.04); color: #cbd5e1; font-weight: 700; cursor: pointer; }
  .inventory-toolbar button.active { border-color: #a78bfa; background: rgba(139,92,246,.2); color: #fff; }
  .inventory-toolbar span { opacity: .7; }
   .cosmetics-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 1rem; }
  .cosmetic-card { overflow: hidden; padding: 0; border: 1px solid rgba(255,255,255,.1); border-radius: 12px; background: rgba(13,16,28,.72); transition: transform .2s ease, border-color .2s ease; }
  .cosmetic-card:hover { transform: translateY(-2px); border-color: rgba(167,139,250,.65); }
  .cosmetic-card.equipped { border-color: rgba(223,194,141,.7); box-shadow: 0 0 20px -2px rgba(223,194,141,.25); }
  .preview { position: relative; min-height: 130px; display: flex; align-items: center; justify-content: center; background: radial-gradient(circle, rgba(139,92,246,.08), rgba(10,12,20,.9)); border-bottom: 1px solid rgba(255,255,255,.06); }
  .rarity-chip { position: absolute; top: 10px; left: 10px; padding: 0.2rem 0.55rem; border-radius: 6px; font-size: 0.68rem; font-weight: 800; text-transform: uppercase; letter-spacing: 0.04em; border: 1px solid; z-index: 2; }
  h3 { margin: 1rem 1rem .35rem; color: #fff; font-size: 1rem; overflow-wrap: anywhere; }
  .cosmetic-card > p { margin: 0 1rem 1rem; color: #94a3b8; font-size: .85rem; display: -webkit-box; line-clamp: 2; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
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
