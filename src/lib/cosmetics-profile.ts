/**
 * Helper utilities for member cosmetics inventory & equipped state normalization.
 */

export type CosmeticKind =
  | 'AVATAR_FRAME'
  | 'NAME_COLOR'
  | 'TITLE'
  | 'PROFILE_BANNER'
  | 'COMMENT_BANNER'
  | 'BADGE';

export type TitleCategory = 'LOJA_RANKING' | 'SITE' | 'SCAN';

export type CosmeticEquipSlot =
  | 'TITLE'
  | 'SITE_TITLE'
  | 'SCAN_TITLE'
  | 'AVATAR_FRAME'
  | 'NAME_COLOR'
  | 'PROFILE_BANNER'
  | 'COMMENT_BANNER'
  | 'BADGE';

export interface CosmeticCategory {
  id: 'ALL' | CosmeticKind;
  label: string;
}

export const COSMETIC_CATEGORIES: readonly CosmeticCategory[] = [
  { id: 'ALL', label: 'Todos' },
  { id: 'TITLE', label: 'Títulos' },
  { id: 'AVATAR_FRAME', label: 'Molduras' },
  { id: 'NAME_COLOR', label: 'Cores' },
  { id: 'PROFILE_BANNER', label: 'Banners' }
];

export const TITLE_CATEGORY_LABELS: Record<TitleCategory, string> = {
  LOJA_RANKING: 'Loja / Ranking',
  SITE: 'Site',
  SCAN: 'Scans'
};

export interface CosmeticItemLike {
  id: string;
  name?: string | null;
  kind?: string | null;
  description?: string | null;
  rarity?: string | null;
  is_animated?: boolean;
  style_data?: Record<string, any> | null;
  color_variants?: Array<{ id: string; label?: string; color?: string }>;
  origin?: string | null;
  origin_label?: string | null;
  title_category?: TitleCategory;
  equip_slot?: CosmeticEquipSlot;
  scan_id?: string | null;
  scan_slug?: string | null;
  scan_name?: string | null;
  role_label?: string | null;
  min_level?: number | null;
  price_xp?: number | null;
  acquired_at?: string | null;
}

export type Cosmetic = CosmeticItemLike;

export interface CosmeticProfileState {
  avatar_frame_id?: string | null;
  frame_id?: string | null;
  name_color?: string | null;
  equipped_title_id?: string | null;
  equipped_site_title_id?: string | null;
  equipped_scan_title_id?: string | null;
  equipped_banner_id?: string | null;
  equipped_comment_banner_id?: string | null;
  equipped_badge_id?: string | null;
}

export interface EquippedTitlePill {
  category: TitleCategory;
  categoryLabel: string;
  id: string;
  name: string;
  slug?: string | null;
  href?: string | null;
  tier?: string | null;
}

export function normalizeCosmeticCategory(kind?: string | null): CosmeticKind | 'ALL' {
  if (!kind || kind === 'ALL') return 'ALL';
  if (kind === 'COMMENT_BANNER') return 'PROFILE_BANNER';
  if (kind === 'AVATAR_FRAME' || kind === 'NAME_COLOR' || kind === 'TITLE' || kind === 'PROFILE_BANNER' || kind === 'BADGE') {
    return kind;
  }
  return 'ALL';
}

export function getOriginBadgeLabel(origin?: string | null): string {
  switch (String(origin || '').toUpperCase()) {
    case 'SHOP':
      return 'Comprado';
    case 'DEFAULT':
      return 'Padrão';
    case 'FREE':
      return 'Gratuito';
    case 'RANKING':
      return 'Ranking';
    case 'HALL_OF_FAME':
      return 'Hall da Fama';
    case 'SITE':
      return 'Site';
    case 'SCAN':
      return 'Scan';
    case 'ADMIN_GRANT':
      return 'Concedido';
    default:
      return 'Desbloqueado';
  }
}

export function isCosmeticEquipped(
  item: CosmeticItemLike,
  profile?: CosmeticProfileState | null,
  variantId?: string | null
): boolean {
  if (!item || !profile) return false;
  const kind = item.kind;

  if (kind === 'TITLE') {
    if (item.equip_slot === 'SITE_TITLE' || item.title_category === 'SITE') {
      return Boolean(profile.equipped_site_title_id && profile.equipped_site_title_id === item.id);
    }
    if (item.equip_slot === 'SCAN_TITLE' || item.title_category === 'SCAN') {
      return Boolean(profile.equipped_scan_title_id && profile.equipped_scan_title_id === item.id);
    }
    return Boolean(
      profile.equipped_title_id &&
      (profile.equipped_title_id === item.id || (item.name && profile.equipped_title_id === item.name))
    );
  }

  if (kind === 'AVATAR_FRAME') {
    const equippedFrame = profile.avatar_frame_id || profile.frame_id;
    if (!equippedFrame) return false;
    if (variantId && variantId !== 'default') {
      return equippedFrame === `${item.id}:${variantId}`;
    }
    return equippedFrame === item.id || equippedFrame.startsWith(`${item.id}:`);
  }

  if (kind === 'NAME_COLOR') {
    const equippedColor = profile.name_color;
    if (!equippedColor) return false;
    return (
      equippedColor === item.id ||
      Boolean(item.style_data?.color && equippedColor === item.style_data.color)
    );
  }

  if (kind === 'PROFILE_BANNER' || kind === 'COMMENT_BANNER') {
    return (
      profile.equipped_banner_id === item.id ||
      profile.equipped_comment_banner_id === item.id
    );
  }

  if (kind === 'BADGE') {
    return profile.equipped_badge_id === item.id;
  }

  return false;
}

export function filterCosmetics<T extends CosmeticItemLike>(items: T[], category: string): T[] {
  if (!category || category === 'ALL') return items;
  if (category === 'PROFILE_BANNER') {
    return items.filter((item) => item.kind === 'PROFILE_BANNER' || item.kind === 'COMMENT_BANNER');
  }
  return items.filter((item) => item.kind === category);
}

export function getCategoryCounts<T extends CosmeticItemLike>(items: T[]): Record<string, number> {
  const counts: Record<string, number> = { ALL: items.length };
  for (const item of items) {
    const key = normalizeCosmeticCategory(item.kind);
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

export function groupTitlesByCategory<T extends CosmeticItemLike>(
  items: T[]
): Array<{ category: TitleCategory; label: string; items: T[] }> {
  const titles = items.filter((item) => item.kind === 'TITLE');
  const order: TitleCategory[] = ['LOJA_RANKING', 'SITE', 'SCAN'];
  return order
    .map((category) => ({
      category,
      label: TITLE_CATEGORY_LABELS[category],
      items: titles.filter((item) => (item.title_category || 'LOJA_RANKING') === category)
    }))
    .filter((group) => group.items.length > 0);
}
