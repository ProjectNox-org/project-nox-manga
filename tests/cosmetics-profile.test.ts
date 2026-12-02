import { describe, expect, it } from 'vitest';
import {
  COSMETIC_CATEGORIES,
  filterCosmetics,
  getCategoryCounts,
  getOriginBadgeLabel,
  groupTitlesByCategory,
  isCosmeticEquipped
} from '$lib/cosmetics-profile';
import { getSiteRoleLabel, resolveActiveSiteTitle } from '$lib/role-labels';

const item = (kind: any, id = 'one', extra = {}) => ({ kind, id, name: 'Nome', ...extra });

describe('cosmetics profile helpers', () => {
  it('detects every equipped cosmetic representation including 3 title categories', () => {
    expect(isCosmeticEquipped(item('AVATAR_FRAME'), { avatar_frame_id: 'one' })).toBe(true);
    expect(isCosmeticEquipped(item('AVATAR_FRAME'), { avatar_frame_id: 'one:gold' }, 'gold')).toBe(true);
    expect(isCosmeticEquipped(item('AVATAR_FRAME'), { avatar_frame_id: 'one:gold' })).toBe(true);
    expect(isCosmeticEquipped(item('NAME_COLOR'), { name_color: 'one' })).toBe(true);
    expect(isCosmeticEquipped(item('NAME_COLOR', 'color', { style_data: { color: '#fff' } }), { name_color: '#fff' })).toBe(true);
    expect(isCosmeticEquipped(item('TITLE'), { equipped_title_id: 'Nome' })).toBe(true);
    expect(
      isCosmeticEquipped(
        item('TITLE', 'site_leader', { title_category: 'SITE', equip_slot: 'SITE_TITLE' }),
        { equipped_site_title_id: 'site_leader' }
      )
    ).toBe(true);
    expect(
      isCosmeticEquipped(
        item('TITLE', 'scan:abc', { title_category: 'SCAN', equip_slot: 'SCAN_TITLE' }),
        { equipped_scan_title_id: 'scan:abc' }
      )
    ).toBe(true);
    expect(isCosmeticEquipped(item('PROFILE_BANNER'), { equipped_comment_banner_id: 'one' })).toBe(true);
    expect(isCosmeticEquipped(item('BADGE'), { equipped_badge_id: 'one' })).toBe(true);
  });

  it('groups comment banners and excludes empty category counts', () => {
    const items = [item('PROFILE_BANNER', 'a'), item('COMMENT_BANNER', 'b'), item('TITLE', 'c')];
    expect(filterCosmetics(items, 'PROFILE_BANNER')).toHaveLength(2);
    expect(getCategoryCounts(items)).toEqual({ ALL: 3, PROFILE_BANNER: 2, TITLE: 1 });
  });

  it('exposes the 4 canonical tabs (Títulos, Molduras, Cores, Banners) and groups titles cleanly', () => {
    expect(COSMETIC_CATEGORIES.map((c) => c.label)).toEqual([
      'Todos',
      'Títulos',
      'Molduras',
      'Cores',
      'Banners'
    ]);

    const titles = [
      item('TITLE', 'iniciado-nox', { name: 'Iniciado da Nox', title_category: 'LOJA_RANKING' }),
      item('TITLE', 'site_leader', { name: 'Líder', title_category: 'SITE' }),
      item('TITLE', 'scan:1', { name: 'Dono · Project Nox', title_category: 'SCAN' })
    ];
    const groups = groupTitlesByCategory(titles);
    expect(groups.map((g) => g.category)).toEqual(['LOJA_RANKING', 'SITE', 'SCAN']);
    expect(getOriginBadgeLabel('DEFAULT')).toBe('Padrão');
    expect(getOriginBadgeLabel('RANKING')).toBe('Ranking');
    expect(getOriginBadgeLabel('SHOP')).toBe('Comprado');
  });

  it('maps site roles cleanly and revokes site title when suspended or stripped', () => {
    expect(getSiteRoleLabel('ADMIN')).toBe('Líder');
    expect(getSiteRoleLabel('MODERATOR')).toBe('Moderador');
    expect(getSiteRoleLabel('STAFF_SITE')).toBe('Staff do Site');
    expect(resolveActiveSiteTitle('ADMIN', false, 'site_leader')?.name).toBe('Líder');
    expect(resolveActiveSiteTitle('ADMIN', true, 'site_leader')).toBeNull();
    expect(resolveActiveSiteTitle('USER', false, 'site_leader')).toBeNull();
    expect(resolveActiveSiteTitle('MODERATOR', false, 'site_leader')).toBeNull();
    expect(resolveActiveSiteTitle('MODERATOR', false, 'site_moderator')?.name).toBe('Moderador');
  });
});
