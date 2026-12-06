import { beforeEach, describe, expect, it } from 'vitest';
import { clearDynamicBanners, registerDynamicBanner, resolveBannerVisual } from '../src/lib/cosmetic-banners';
import {
  resolveEquippedCommentBanner,
  resolveEquippedCommentBannerVisual
} from '../src/lib/comment-banner';

beforeEach(() => {
  clearDynamicBanners();
});

describe('dynamic comment banners & framing', () => {
  it('resolves dynamic uploaded GIF banner with framing metadata', () => {
    registerDynamicBanner('banner_qa_anim_gif', '/media/abc-123', {
      media_framing: { x: 28, y: 74, zoom: 1.65, fit: 'cover' }
    });

    expect(
      resolveEquippedCommentBanner({ equipped_comment_banner_id: 'banner_qa_anim_gif' })
    ).toBe('url(/media/abc-123) 28% 74%/cover no-repeat');

    expect(
      resolveEquippedCommentBannerVisual({ equipped_comment_banner_id: 'banner_qa_anim_gif' })
    ).toEqual({
      background: 'url(/media/abc-123) 28% 74%/cover no-repeat',
      assetUrl: '/media/abc-123',
      framing: { x: 28, y: 74, zoom: 1.65, fit: 'cover' }
    });

    expect(resolveBannerVisual('banner_qa_anim_gif')?.assetUrl).toBe('/media/abc-123');
  });

  it('honors privacy_show_cosmetics = false and empty values', () => {
    registerDynamicBanner('banner_qa_priv', '/media/priv-1', {});
    expect(
      resolveEquippedCommentBanner({
        equipped_comment_banner_id: 'banner_qa_priv',
        privacy_show_cosmetics: false
      })
    ).toBeNull();
    expect(
      resolveEquippedCommentBannerVisual({ equipped_comment_banner_id: 'default' })
    ).toBeNull();
  });
});
