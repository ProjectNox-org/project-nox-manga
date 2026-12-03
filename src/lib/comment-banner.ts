import { CURATED_BANNER_BACKGROUNDS } from './cosmetic-banners';

export type CommentBannerSource = {
  equipped_comment_banner_id?: string | null;
  privacy_show_cosmetics?: boolean | null;
};

/**
 * Resolves the equipped official comment banner from `equipped_comment_banner_id`.
 * Never falls back to profile cover/banner fields and honors `privacy_show_cosmetics`.
 */
export function resolveEquippedCommentBanner(source: CommentBannerSource | null | undefined): string | null {
  if (!source || source.privacy_show_cosmetics === false) return null;
  const raw = typeof source.equipped_comment_banner_id === 'string'
    ? source.equipped_comment_banner_id.trim()
    : '';
  if (!raw || raw === 'none' || raw === 'default') return null;
  return CURATED_BANNER_BACKGROUNDS[raw] || null;
}
