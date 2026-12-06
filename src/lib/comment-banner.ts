import {
  resolveBannerVisual,
  type BannerVisual
} from './cosmetic-banners';

export type CommentBannerSource = {
  equipped_comment_banner_id?: string | null;
  privacy_show_cosmetics?: boolean | null;
};

function cleanCommentBannerId(source: CommentBannerSource | null | undefined): string | null {
  if (!source || source.privacy_show_cosmetics === false) return null;
  const raw = typeof source.equipped_comment_banner_id === 'string'
    ? source.equipped_comment_banner_id.trim()
    : '';
  if (!raw || raw === 'none' || raw === 'default') return null;
  return raw;
}

function isExplicitVisualValue(val: string): boolean {
  return (
    val.startsWith('/media/') ||
    val.startsWith('/cosmetics/') ||
    val.startsWith('http://') ||
    val.startsWith('https://') ||
    val.startsWith('linear-gradient(') ||
    val.startsWith('radial-gradient(') ||
    val.startsWith('#')
  );
}

/**
 * Resolves the equipped official comment banner from `equipped_comment_banner_id`
 * (supports both curated banners and admin-uploaded shop banners; revoked unknown IDs return null).
 */
export function resolveEquippedCommentBanner(source: CommentBannerSource | null | undefined): string | null {
  const visual = resolveEquippedCommentBannerVisual(source);
  return visual?.background ?? null;
}

/**
 * Resolves full visual metadata (assetUrl + framing OR CSS background) for comment/chat banners.
 */
export function resolveEquippedCommentBannerVisual(
  source: CommentBannerSource | null | undefined
): BannerVisual | null {
  const id = cleanCommentBannerId(source);
  if (!id) return null;
  const visual = resolveBannerVisual(id);
  if (!visual) return null;
  if (!visual.assetUrl && visual.background === id && !isExplicitVisualValue(id)) {
    return null;
  }
  return visual;
}
