import { error } from '@sveltejs/kit';
import { CURATED_COSMETIC_ITEMS, LEGACY_UNREFURBISHED_IDS } from '$lib/cosmetics-catalog';
import {
  adminAuxPanelCache,
  adminAuxPanelFlights,
  withSingleFlightCache
} from '$lib/server/admin-cache';
import { executePostgresSql } from '$lib/server/postgres';
import { isSiteStaffRole } from '$lib/role-labels';

export const load = async ({ locals, platform, depends }: any) => {
  depends?.('admin:loja');
  const isEditor = isSiteStaffRole(locals.role);
  if (!isEditor) error(403, 'Acesso restrito à equipe editorial');

  return withSingleFlightCache(
    adminAuxPanelCache,
    adminAuxPanelFlights,
    'admin:loja',
    0,
    async () => {
      // A failed query must not look like an empty shop (owners_count 0 would turn archive into delete).
      const [itemsRes, inventoryAggRes] = await Promise.all([
        executePostgresSql(`SELECT * FROM public.shop_items ORDER BY order_index ASC;`, [], platform?.env),
        executePostgresSql(
          `SELECT GROUPING(item_id) AS is_total,
                  item_id,
                  count(*)::int AS cnt,
                  count(*) FILTER (WHERE origin = 'SHOP')::int AS total,
                  count(*) FILTER (WHERE origin = 'SHOP' AND acquired_at >= now() - interval '7 days')::int AS last7d,
                  count(DISTINCT user_id) FILTER (WHERE origin = 'SHOP')::int AS buyers
             FROM public.member_inventory
            GROUP BY GROUPING SETS ((item_id), ());`,
          [],
          platform?.env
        )
      ]).catch(() => error(503, 'Não foi possível carregar a loja agora. Tente novamente.'));

      const ownershipMap: Record<string, number> = {};
      let purchasesSummary: { total?: number; last7d?: number; buyers?: number } = {};
      for (const row of (inventoryAggRes.rows || [])) {
        if (Number(row.is_total) === 1 || row.item_id == null) {
          purchasesSummary = row;
        } else {
          ownershipMap[row.item_id] = Number(row.cnt) || 0;
        }
      }

      const dbItems = itemsRes.rows || [];
      const dbMap = new Map(dbItems.map((it: any) => [it.id, it]));

      const combinedItems: any[] = [];

      // 1. Process all curated items
      for (const curated of CURATED_COSMETIC_ITEMS) {
        if (LEGACY_UNREFURBISHED_IDS.has(curated.id)) continue;

        const dbItem = dbMap.get(curated.id);
        if (dbItem) {
          combinedItems.push({
            ...dbItem,
            kind: dbItem.kind === 'PROFILE_BANNER' ? 'COMMENT_BANNER' : dbItem.kind,
            color_variants: dbItem.style_data?.color_variants || curated.color_variants || [],
            owners_count: ownershipMap[dbItem.id] || 0
          });
        } else {
          const defaultItem = {
            id: curated.id,
            name: curated.name,
            description: curated.description,
            kind: curated.kind === 'PROFILE_BANNER' ? 'COMMENT_BANNER' : curated.kind,
            rarity: curated.rarity,
            price_xp: curated.price_xp,
            min_level: curated.min_level,
            is_animated: curated.is_animated,
            is_active: true,
            status: 'ACTIVE',
            order_index: curated.order_index,
            asset_url: curated.asset_url || '',
            style_data: {
              ...curated.style_data,
              ...(curated.color_variants ? { color_variants: curated.color_variants } : {})
            },
            color_variants: curated.color_variants || [],
            owners_count: ownershipMap[curated.id] || 0
          };
          combinedItems.push(defaultItem);
        }
      }

      // 2. Add genuine custom items created directly in DB
      const curatedIds = new Set(CURATED_COSMETIC_ITEMS.map((c) => c.id));
      for (const dbItem of dbItems) {
        if (!curatedIds.has(dbItem.id) && !LEGACY_UNREFURBISHED_IDS.has(dbItem.id)) {
          combinedItems.push({
            ...dbItem,
            color_variants: dbItem.style_data?.color_variants || [],
            owners_count: ownershipMap[dbItem.id] || 0
          });
        }
      }

      // Sort by order_index
      combinedItems.sort((a, b) => (a.order_index ?? 999) - (b.order_index ?? 999));

      const isOn = (it: any) => it.is_active !== false && (it.status || 'ACTIVE') === 'ACTIVE';
      const p = purchasesSummary;
      return {
        items: combinedItems,
        summary: {
          total: combinedItems.length,
          active: combinedItems.filter(isOn).length,
          draft: combinedItems.filter((it) => it.status === 'DRAFT').length,
          archived: combinedItems.filter((it) => !isOn(it) && it.status !== 'DRAFT').length,
          owned: combinedItems.filter((it) => it.owners_count > 0).length,
          purchases: Number(p.total) || 0,
          purchases7d: Number(p.last7d) || 0,
          buyers: Number(p.buyers) || 0,
          generatedAt: new Date().toISOString()
        }
      };
    }
  );
};
