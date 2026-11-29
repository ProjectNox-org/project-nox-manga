export type CosmeticKind =
  | 'AVATAR_FRAME'
  | 'NAME_COLOR'
  | 'TITLE'
  | 'PROFILE_BANNER'
  | 'COMMENT_BANNER'
  | 'BADGE';

export type CosmeticCategory = CosmeticKind | 'ALL';

export const COSMETIC_CATEGORIES: { id: CosmeticCategory; label: string }[] = [
  { id: 'ALL', label: 'Todos' },
  { id: 'AVATAR_FRAME', label: 'Molduras' },
  { id: 'NAME_COLOR', label: 'Cores de Nome' },
  { id: 'TITLE', label: 'Títulos' },
  { id: 'PROFILE_BANNER', label: 'Banners' },
  { id: 'BADGE', label: 'Medalhas' }
];

export type Cosmetic = {
  id: string;
  name?: string | null;
  description?: string | null;
  kind: CosmeticKind;
  rarity?: string | null;
  style_data?: Record<string, any> | null;
};
type Member = Record<string, any> | null | undefined;

const normalizedKind = (kind: CosmeticKind): CosmeticCategory =>
  kind === 'COMMENT_BANNER' ? 'PROFILE_BANNER' : kind;

export function isCosmeticEquipped(item: Cosmetic, member: Member, variant?: string | null): boolean {
  if (!member) return false;
  const style = item.style_data || {};
  switch (item.kind) {
    case 'AVATAR_FRAME': {
      const frame = member.avatar_frame_id ?? member.frame_id;
      return frame === item.id || frame === `${item.id}:${variant}` || frame?.split(':')[0] === item.id;
    }
    case 'NAME_COLOR':
      return [item.id, style.color, style.backgroundImage].filter(Boolean).includes(member.name_color);
    case 'TITLE':
      return member.equipped_title_id === item.id || member.equipped_title_id === item.name;
    case 'PROFILE_BANNER':
    case 'COMMENT_BANNER':
      return [member.equipped_banner_id, member.equipped_comment_banner_id].includes(item.id);
    case 'BADGE':
      return member.equipped_badge_id === item.id;
  }
}

export function filterCosmetics<T extends Cosmetic>(items: T[], kind: CosmeticCategory): T[] {
  return kind === 'ALL' ? items : items.filter((item) => normalizedKind(item.kind) === kind);
}

export function getCategoryCounts(items: Cosmetic[]): Partial<Record<CosmeticCategory, number>> {
  const counts: Partial<Record<CosmeticCategory, number>> = { ALL: items.length };
  for (const item of items) {
    const kind = normalizedKind(item.kind);
    counts[kind] = (counts[kind] || 0) + 1;
  }
  return counts;
}
