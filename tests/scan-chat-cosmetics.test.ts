import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { resolveEquippedCommentBanner } from '../src/lib/comment-banner';
import { CURATED_BANNER_BACKGROUNDS } from '../src/lib/cosmetic-banners';

describe('official scan chat cosmetics integration', () => {
  it('resolves only equipped curated comment banners and ignores profile banner fallback or revoked ids', () => {
    const expectedBg = CURATED_BANNER_BACKGROUNDS['banner_nebulosa_vazio'];
    expect(expectedBg).toBeTruthy();

    // 1. Equipped comment banner
    expect(resolveEquippedCommentBanner({ equipped_comment_banner_id: 'banner_nebulosa_vazio' })).toBe(expectedBg);

    // 2. Profile banner without comment banner must NOT leak into chat
    expect(resolveEquippedCommentBanner({ equipped_comment_banner_id: null, equipped_banner_id: 'banner_nebulosa_vazio' } as any)).toBeNull();

    // 3. Explicit unequip values
    expect(resolveEquippedCommentBanner({ equipped_comment_banner_id: 'none' })).toBeNull();
    expect(resolveEquippedCommentBanner({ equipped_comment_banner_id: 'default' })).toBeNull();

    // 4. Revoked / nonexistent banner ID returns null gracefully
    expect(resolveEquippedCommentBanner({ equipped_comment_banner_id: 'banner_revogado_inexistente' })).toBeNull();

    // 5. Privacy preference hides cosmetics
    expect(
      resolveEquippedCommentBanner({
        equipped_comment_banner_id: 'banner_nebulosa_vazio',
        privacy_show_cosmetics: false
      })
    ).toBeNull();
  });

  it('hydrates avatar_crop, avatar_frame_id, equipped_comment_banner_id, name_color, privacy_show_cosmetics in chat and notes endpoints', () => {
    const chatApiSrc = readFileSync(resolve('src/routes/api/scan/chat/+server.ts'), 'utf8');
    const moduleApiSrc = readFileSync(resolve('src/routes/api/scan/module/+server.ts'), 'utf8');
    const pageServerSrc = readFileSync(resolve('src/routes/scan/+page.server.ts'), 'utf8');

    for (const src of [chatApiSrc, moduleApiSrc, pageServerSrc]) {
      expect(src).toContain('avatar_crop');
      expect(src).toContain('avatar_frame_id');
      expect(src).toContain('equipped_comment_banner_id');
      expect(src).toContain('name_color');
      expect(src).toContain('privacy_show_cosmetics');
    }
  });

  it('reuses UserAvatar with crop/frameId and curated comment banners cleanly in ChatTab, ChapterDetailsView, and UserAvatar reduced-motion', () => {
    const chatTabSrc = readFileSync(resolve('src/routes/scan/components/ChatTab.svelte'), 'utf8');
    const detailsSrc = readFileSync(resolve('src/routes/scan/components/ChapterDetailsView.svelte'), 'utf8');
    const avatarSrc = readFileSync(resolve('src/lib/components/UserAvatar.svelte'), 'utf8');

    expect(chatTabSrc).toContain('resolveMessageAuthorProfile');
    expect(chatTabSrc).toContain('resolveEquippedCommentBannerVisual(authorProfile)');
    expect(chatTabSrc).toContain('crop={authorProfile.avatar_crop}');
    expect(chatTabSrc).toContain('frameId={authorProfile.avatar_frame_id}');
    expect(chatTabSrc).toContain('chat-banner-backdrop-wrap');

    expect(detailsSrc).toContain('noteAuthorProfile');
    expect(detailsSrc).toContain('resolveEquippedCommentBannerVisual(noteAuthorProfile)');
    expect(detailsSrc).toContain('frameId={noteAuthorProfile?.avatar_frame_id ?? null}');
    expect(detailsSrc).toContain('note-banner-backdrop-wrap');
    expect(avatarSrc).toContain('prefers-reduced-motion: reduce');
  });
});
