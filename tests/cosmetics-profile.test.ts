import { describe, expect, it } from 'vitest';
import { filterCosmetics, getCategoryCounts, isCosmeticEquipped } from '$lib/cosmetics-profile';

const item = (kind: any, id = 'one', extra = {}) => ({ kind, id, name: 'Nome', ...extra });

describe('cosmetics profile helpers', () => {
  it('detects every equipped cosmetic representation', () => {
    expect(isCosmeticEquipped(item('AVATAR_FRAME'), { avatar_frame_id: 'one' })).toBe(true);
    expect(isCosmeticEquipped(item('AVATAR_FRAME'), { avatar_frame_id: 'one:gold' }, 'gold')).toBe(true);
    expect(isCosmeticEquipped(item('AVATAR_FRAME'), { avatar_frame_id: 'one:gold' })).toBe(true);
    expect(isCosmeticEquipped(item('NAME_COLOR'), { name_color: 'one' })).toBe(true);
    expect(isCosmeticEquipped(item('NAME_COLOR', 'color', { style_data: { color: '#fff' } }), { name_color: '#fff' })).toBe(true);
    expect(isCosmeticEquipped(item('TITLE'), { equipped_title_id: 'Nome' })).toBe(true);
    expect(isCosmeticEquipped(item('PROFILE_BANNER'), { equipped_comment_banner_id: 'one' })).toBe(true);
    expect(isCosmeticEquipped(item('BADGE'), { equipped_badge_id: 'one' })).toBe(true);
  });

  it('groups comment banners and excludes empty category counts', () => {
    const items = [item('PROFILE_BANNER', 'a'), item('COMMENT_BANNER', 'b'), item('TITLE', 'c')];
    expect(filterCosmetics(items, 'PROFILE_BANNER')).toHaveLength(2);
    expect(getCategoryCounts(items)).toEqual({ ALL: 3, PROFILE_BANNER: 2, TITLE: 1 });
  });
});
