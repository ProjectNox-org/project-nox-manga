import { executeYugabyteSql } from '$lib/server/yugabyte';
import { CURATED_COSMETIC_ITEMS } from '$lib/cosmetics-catalog';
import { NOX_TITLES } from '$lib/levels';
import { getDefaultSiteTitleForRole, normalizeSiteRole, resolveActiveSiteTitle } from '$lib/role-labels';
import { formatScanBadgeText, formatScanRoleTitle, getScanPreposition } from '$lib/scans';
import { getOriginBadgeLabel, type EquippedTitlePill, type TitleCategory } from '$lib/cosmetics-profile';

const ALL_NOX_TITLES = Array.isArray(NOX_TITLES) ? NOX_TITLES : [];
const SEASON_TITLES = ALL_NOX_TITLES.filter((t) => !t.isExclusiveWinner);
const HOF_TITLES = ALL_NOX_TITLES.filter((t) => Boolean(t.isExclusiveWinner));
const CURATED_ITEMS = Array.isArray(CURATED_COSMETIC_ITEMS) ? CURATED_COSMETIC_ITEMS : [];
const safeGetLevelFromXp = (xp: number) =>
  Math.min(100, Math.max(1, Math.floor(Math.sqrt(1 + Math.max(0, Math.floor(xp || 0)) / 50))));

export interface ResolvedCosmeticItem {
  id: string;
  name: string;
  description: string;
  kind: 'TITLE' | 'AVATAR_FRAME' | 'NAME_COLOR' | 'PROFILE_BANNER' | 'COMMENT_BANNER';
  rarity: string;
  price_xp: number;
  min_level: number;
  is_animated: boolean;
  order_index: number;
  asset_url: string;
  style_data: Record<string, any>;
  color_variants?: Array<{ id: string; label: string; color: string }>;
  origin: string;
  origin_label: string;
  acquired_at: string | null;
  title_category?: TitleCategory;
  equip_slot?: 'TITLE' | 'SITE_TITLE' | 'SCAN_TITLE' | 'AVATAR_FRAME' | 'NAME_COLOR' | 'PROFILE_BANNER' | 'COMMENT_BANNER';
  scan_id?: string;
  scan_slug?: string;
  scan_name?: string;
  role_label?: string;
}

export interface ScanMembershipSnapshot {
  scanId: string;
  scanName: string;
  scanSlug: string;
  scanLogoId: string | null;
  displayPreposition: string;
  role: string;
  isPublic: boolean;
  hiddenByAdmin: boolean;
  primaryPositionName: string | null;
  badgeText: string;
  fullTitle: string;
  createdAt: string | null;
}

export interface MemberTitleContext {
  items: ResolvedCosmeticItem[];
  activeTitles: EquippedTitlePill[];
  equippedTitleName: string | null;
  staffRole: 'ADMIN' | 'MODERATOR' | 'STAFF_SITE' | null;
  scanMemberships: ScanMembershipSnapshot[];
}

function parseStyleData(raw: any): Record<string, any> {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof raw === 'object' ? raw : {};
}

function mapTitleRarity(tier?: string): string {
  switch (tier) {
    case 'mitica':
      return 'MITICA';
    case 'lendaria':
      return 'LENDARIA';
    case 'epica':
      return 'EPICA';
    case 'rara':
      return 'RARA';
    case 'incomum':
      return 'INCOMUM';
    default:
      return 'COMUM';
  }
}

export async function resolveTitleDisplayName(
  equippedTitleId: string | null | undefined,
  knownItems: ResolvedCosmeticItem[],
  platformEnv?: any
): Promise<string | null> {
  if (!equippedTitleId || equippedTitleId === 'none') return null;

  const fromInventory = knownItems.find(
    (item) =>
      item.kind === 'TITLE' &&
      (item.id === equippedTitleId || item.name.toLowerCase() === equippedTitleId.toLowerCase())
  );
  if (fromInventory) return fromInventory.name;

  const fromCurated = CURATED_ITEMS.find(
    (item) =>
      item.kind === 'TITLE' &&
      (item.id === equippedTitleId || item.name.toLowerCase() === equippedTitleId.toLowerCase())
  );
  if (fromCurated) return fromCurated.name;

  const fromLevelTitles = [...SEASON_TITLES, ...HOF_TITLES].find(
    (item) =>
      item.id.toLowerCase() === equippedTitleId.toLowerCase() ||
      item.name.toLowerCase() === equippedTitleId.toLowerCase()
  );
  if (fromLevelTitles) return fromLevelTitles.name;

  const dbRes = await executeYugabyteSql<{ name: string }>(
    `SELECT name FROM public.shop_items WHERE kind = 'TITLE' AND (id = $1 OR lower(name) = lower($1)) LIMIT 1;`,
    [equippedTitleId],
    platformEnv
  ).catch(() => ({ rows: [] as any[] }));

  return dbRes.rows?.[0]?.name || equippedTitleId;
}

export async function loadUnifiedCosmeticsAndTitles(
  memberRow: {
    id: string;
    xp?: number | null;
    season_xp?: number | null;
    created_at?: string | null;
    equipped_title_id?: string | null;
    equipped_site_title_id?: string | null;
    equipped_scan_title_id?: string | null;
    avatar_frame_id?: string | null;
    equipped_banner_id?: string | null;
    equipped_comment_banner_id?: string | null;
    name_color?: string | null;
    privacy_show_scans?: boolean | null;
    privacy_scan_mode?: string | null;
    admin_hide_scan_badges?: boolean | null;
  },
  options: {
    isSelf?: boolean;
    viewerIsAdmin?: boolean;
    respectScanPrivacy?: boolean;
    preloadedInventoryRows?: any[];
  } = {},
  platformEnv?: any
): Promise<MemberTitleContext> {
  const userId = memberRow.id;
  const effectiveXp = Math.max(0, Number(memberRow.season_xp ?? 0), Number(memberRow.xp ?? 0));
  const userLevel = safeGetLevelFromXp(effectiveXp);
  const isSelf = Boolean(options.isSelf);
  const viewerIsAdmin = Boolean(options.viewerIsAdmin);

  const [invRowsRes, freeShopTitlesRes, accessRes, scanRowsRes, scanPosRes, hofRes] = await Promise.all([
    options.preloadedInventoryRows
      ? Promise.resolve({ rows: options.preloadedInventoryRows })
      : executeYugabyteSql(
          `SELECT mi.item_id, mi.acquired_at, mi.origin, row_to_json(si.*) AS shop_items
           FROM public.member_inventory mi
           LEFT JOIN public.shop_items si ON si.id = mi.item_id
           WHERE mi.user_id = $1
           ORDER BY mi.acquired_at DESC;`,
          [userId],
          platformEnv
        ).catch(() => ({ rows: [] as any[] })),

    executeYugabyteSql(
      `SELECT id, name, description, kind, rarity, price_xp, min_level, is_animated, order_index, asset_url, style_data
       FROM public.shop_items
       WHERE kind = 'TITLE' AND COALESCE(price_xp, 0) = 0 AND is_active IS NOT FALSE
       ORDER BY min_level ASC, order_index ASC, id ASC;`,
      [],
      platformEnv
    ).catch(() => ({ rows: [] as any[] })),

    executeYugabyteSql<{ role: string; suspended: boolean }>(
      `SELECT role, suspended FROM public.access_roles WHERE user_id = $1 LIMIT 1;`,
      [userId],
      platformEnv
    ).catch(() => ({ rows: [] as any[] })),

    executeYugabyteSql(
      `SELECT sm.scan_id, sm.role, sm.is_public, sm.hidden_by_admin, sm.created_at,
              s.id AS s_id, s.name AS s_name, s.slug AS s_slug, s.logo_id AS s_logo_id,
              s.status AS s_status
       FROM public.scan_members sm
       JOIN public.scans s ON s.id = sm.scan_id
       WHERE sm.user_id = $1 AND s.status = 'ACTIVE'
       ORDER BY CASE sm.role WHEN 'OWNER' THEN 1 WHEN 'ADMIN' THEN 2 ELSE 3 END, sm.created_at ASC;`,
      [userId],
      platformEnv
    ).catch(() => ({ rows: [] as any[] })),

    executeYugabyteSql(
      `SELECT smp.scan_id, smp.is_primary, sp.id AS position_id, sp.name AS position_name,
              smp.is_public, smp.hidden_by_admin
       FROM public.scan_member_positions smp
       JOIN public.scan_positions sp ON sp.id = smp.position_id
       WHERE smp.user_id = $1 AND sp.is_active = true;`,
      [userId],
      platformEnv
    ).catch(() => ({ rows: [] as any[] })),

    executeYugabyteSql<{ rank: number; season_id: string }>(
      `SELECT rank, season_id FROM public.hall_of_fame WHERE user_id = $1 AND rank IN (1, 2, 3) LIMIT 3;`,
      [userId],
      platformEnv
    ).catch(() => ({ rows: [] as any[] }))
  ]);

  const itemsMap = new Map<string, ResolvedCosmeticItem>();

  // 1. Owned inventory items (shop purchases & granted items — NEVER fabricated)
  for (const inv of invRowsRes.rows || []) {
    const shopItem = typeof inv.shop_items === 'string'
      ? parseStyleData(inv.shop_items)
      : (inv.shop_items && typeof inv.shop_items === 'object' ? inv.shop_items : {});
    const itemId = String(shopItem?.id || inv.item_id || '').trim();
    if (!itemId) continue;

    const curated = CURATED_ITEMS.find((entry) => entry.id === itemId);
    const kind = (shopItem?.kind || curated?.kind || 'TITLE') as ResolvedCosmeticItem['kind'];
    if (!['TITLE', 'AVATAR_FRAME', 'NAME_COLOR', 'PROFILE_BANNER', 'COMMENT_BANNER'].includes(kind)) {
      continue;
    }

    const origin = String(inv.origin || 'SHOP').toUpperCase();
    itemsMap.set(itemId, {
      id: itemId,
      name: String(shopItem?.name || curated?.name || itemId),
      description: String(shopItem?.description || curated?.description || 'Item do seu inventário.'),
      kind,
      rarity: String(shopItem?.rarity || curated?.rarity || 'COMUM'),
      price_xp: Number(shopItem?.price_xp ?? curated?.price_xp ?? 0),
      min_level: Number(shopItem?.min_level ?? curated?.min_level ?? 1),
      is_animated: Boolean(shopItem?.is_animated ?? curated?.is_animated),
      order_index: Number(shopItem?.order_index ?? curated?.order_index ?? 999),
      asset_url: String(shopItem?.asset_url || curated?.asset_url || ''),
      style_data: { ...(curated?.style_data || {}), ...parseStyleData(shopItem?.style_data) },
      color_variants: curated?.color_variants,
      origin,
      origin_label: getOriginBadgeLabel(origin),
      acquired_at: inv.acquired_at || null,
      ...(kind === 'TITLE' ? { title_category: 'LOJA_RANKING' as TitleCategory, equip_slot: 'TITLE' as const } : {}),
      ...(kind === 'AVATAR_FRAME' ? { equip_slot: 'AVATAR_FRAME' as const } : {}),
      ...(kind === 'NAME_COLOR' ? { equip_slot: 'NAME_COLOR' as const } : {}),
      ...(kind === 'PROFILE_BANNER' || kind === 'COMMENT_BANNER'
        ? { equip_slot: kind === 'COMMENT_BANNER' ? ('COMMENT_BANNER' as const) : ('PROFILE_BANNER' as const) }
        : {})
    });
  }

  // 2. Eligible free / default / level-unlocked shop_items (e.g. iniciado-nox, nox-reader, aficionado..virtuoso)
  for (const row of freeShopTitlesRes.rows || []) {
    const id = String(row.id);
    const minLevel = Number(row.min_level ?? 1);
    const isEquippedDefault = memberRow.equipped_title_id === id;
    if (userLevel < minLevel && !isEquippedDefault && !itemsMap.has(id)) continue;

    if (!itemsMap.has(id)) {
      const origin = id === 'iniciado-nox' ? 'DEFAULT' : minLevel > 1 ? 'RANKING' : 'FREE';
      itemsMap.set(id, {
        id,
        name: String(row.name || id),
        description: String(row.description || 'Título desbloqueado pela sua jornada no Project Nox.'),
        kind: 'TITLE',
        rarity: String(row.rarity || 'COMUM'),
        price_xp: 0,
        min_level: minLevel,
        is_animated: Boolean(row.is_animated),
        order_index: Number(row.order_index ?? 100),
        asset_url: String(row.asset_url || ''),
        style_data: parseStyleData(row.style_data),
        origin,
        origin_label: getOriginBadgeLabel(origin),
        acquired_at: memberRow.created_at || null,
        title_category: 'LOJA_RANKING',
        equip_slot: 'TITLE'
      });
    }
  }

  // Fallback for starter title if shop_items query returned empty in tests/isolated envs
  if (!itemsMap.has('iniciado-nox')) {
    itemsMap.set('iniciado-nox', {
      id: 'iniciado-nox',
      name: 'Iniciado da Nox',
      description: 'Título inicial concedido a todos os leitores do Project Nox.',
      kind: 'TITLE',
      rarity: 'COMUM',
      price_xp: 0,
      min_level: 1,
      is_animated: false,
      order_index: 1,
      asset_url: '',
      style_data: {},
      origin: 'DEFAULT',
      origin_label: getOriginBadgeLabel('DEFAULT'),
      acquired_at: memberRow.created_at || null,
      title_category: 'LOJA_RANKING',
      equip_slot: 'TITLE'
    });
  }

  // 3. Seasonal progression titles unlocked by user's current level
  for (const milestone of SEASON_TITLES) {
    if (userLevel >= milestone.minLevel && !itemsMap.has(milestone.id)) {
      itemsMap.set(milestone.id, {
        id: milestone.id,
        name: milestone.name,
        description: milestone.description,
        kind: 'TITLE',
        rarity: mapTitleRarity(milestone.tier),
        price_xp: 0,
        min_level: milestone.minLevel,
        is_animated: false,
        order_index: 500 + milestone.minLevel,
        asset_url: '',
        style_data: milestone.color ? { color: milestone.color } : {},
        origin: 'RANKING',
        origin_label: getOriginBadgeLabel('RANKING'),
        acquired_at: null,
        title_category: 'LOJA_RANKING',
        equip_slot: 'TITLE'
      });
    }
  }

  // 4. Hall of Fame titles if awarded in hall_of_fame or legacy equipped
  const hofRanks = new Set((hofRes.rows || []).map((r: any) => Number(r.rank)));
  for (const hofTitle of HOF_TITLES) {
    const rankNum = hofTitle.id.endsWith('campeao') ? 1 : hofTitle.id.endsWith('vice') ? 2 : 3;
    if ((hofRanks.has(rankNum) || memberRow.equipped_title_id === hofTitle.id) && !itemsMap.has(hofTitle.id)) {
      itemsMap.set(hofTitle.id, {
        id: hofTitle.id,
        name: hofTitle.name,
        description: hofTitle.description,
        kind: 'TITLE',
        rarity: mapTitleRarity(hofTitle.tier),
        price_xp: 0,
        min_level: 0,
        is_animated: false,
        order_index: 700 + rankNum,
        asset_url: '',
        style_data: hofTitle.color ? { color: hofTitle.color } : {},
        origin: 'HALL_OF_FAME',
        origin_label: getOriginBadgeLabel('HALL_OF_FAME'),
        acquired_at: null,
        title_category: 'LOJA_RANKING',
        equip_slot: 'TITLE'
      });
    }
  }

  // 5. Site Title (strictly tied to active access_roles row)
  const accessRow = accessRes.rows?.[0];
  const canonicalRole = accessRow && !accessRow.suspended ? normalizeSiteRole(accessRow.role) : 'USER';
  const staffRole = canonicalRole === 'USER' ? null : canonicalRole;
  const eligibleSiteTitle = getDefaultSiteTitleForRole(accessRow?.role, Boolean(accessRow?.suspended));

  if (eligibleSiteTitle) {
    itemsMap.set(eligibleSiteTitle.id, {
      id: eligibleSiteTitle.id,
      name: eligibleSiteTitle.name,
      description: eligibleSiteTitle.description,
      kind: 'TITLE',
      rarity: mapTitleRarity(eligibleSiteTitle.tier),
      price_xp: 0,
      min_level: 1,
      is_animated: false,
      order_index: 800,
      asset_url: '',
      style_data: { siteRole: eligibleSiteTitle.role },
      origin: 'SITE',
      origin_label: getOriginBadgeLabel('SITE'),
      acquired_at: null,
      title_category: 'SITE',
      equip_slot: 'SITE_TITLE',
      role_label: eligibleSiteTitle.name
    });
  }

  // 6. Scans Titles (strictly tied to active scan_members)
  const allScanPositions = scanPosRes.rows || [];
  const scanMemberships: ScanMembershipSnapshot[] = [];

  for (const row of scanRowsRes.rows || []) {
    const scanId = String(row.scan_id || row.s_id);
    const scanObj = { name: row.s_name, slug: row.s_slug, logo_id: row.s_logo_id };
    const prep = getScanPreposition(scanObj);
    const userPositions = allScanPositions.filter(
      (p: any) =>
        String(p.scan_id) === scanId &&
        (isSelf || viewerIsAdmin || (!p.hidden_by_admin && p.is_public))
    );
    const primaryPos = userPositions.find((p: any) => p.is_primary) || userPositions[0] || null;
    const badgeText = formatScanBadgeText(row.role, primaryPos?.position_name, row.s_name);
    const fullTitle = formatScanRoleTitle(row.role, primaryPos?.position_name, row.s_name, prep);

    const snapshot: ScanMembershipSnapshot = {
      scanId,
      scanName: String(row.s_name),
      scanSlug: String(row.s_slug),
      scanLogoId: row.s_logo_id || null,
      displayPreposition: prep,
      role: String(row.role),
      isPublic: Boolean(row.is_public),
      hiddenByAdmin: Boolean(row.hidden_by_admin),
      primaryPositionName: primaryPos?.position_name || null,
      badgeText,
      fullTitle,
      createdAt: row.created_at || null
    };
    scanMemberships.push(snapshot);

    // Add to owner's inventory only if not hidden by moderation
    if (!snapshot.hiddenByAdmin) {
      // 1) Administrative title for OWNER / ADMIN
      if (row.role === 'OWNER' || row.role === 'ADMIN') {
        const adminRoleLabel = row.role === 'OWNER' ? 'Dono' : 'Gerente';
        const adminItemId = `scan:${scanId}`;
        const adminBadge = formatScanBadgeText(row.role, null, row.s_name);
        const adminFullTitle = formatScanRoleTitle(row.role, null, row.s_name, prep);
        itemsMap.set(adminItemId, {
          id: adminItemId,
          name: adminBadge,
          description: adminFullTitle,
          kind: 'TITLE',
          rarity: row.role === 'OWNER' ? 'LENDARIA' : 'EPICA',
          price_xp: 0,
          min_level: 1,
          is_animated: false,
          order_index: 900,
          asset_url: '',
          style_data: { scanRole: row.role },
          origin: 'SCAN',
          origin_label: getOriginBadgeLabel('SCAN'),
          acquired_at: row.created_at || null,
          title_category: 'SCAN',
          equip_slot: 'SCAN_TITLE',
          scan_id: scanId,
          scan_slug: String(row.s_slug),
          scan_name: String(row.s_name),
          role_label: adminRoleLabel
        });
      }

      // 2) One title per active editorial position held in this Scan
      for (const pos of userPositions) {
        if (pos.hidden_by_admin) continue;
        const posItemId = `scan:${scanId}:pos:${pos.position_id}`;
        const posBadge = `${pos.position_name} · ${row.s_name}`;
        itemsMap.set(posItemId, {
          id: posItemId,
          name: posBadge,
          description: `${pos.position_name} ${prep} ${row.s_name}`,
          kind: 'TITLE',
          rarity: 'RARA',
          price_xp: 0,
          min_level: 1,
          is_animated: false,
          order_index: pos.is_primary ? 901 : 902,
          asset_url: '',
          style_data: { scanRole: row.role, positionId: pos.position_id, isPrimary: Boolean(pos.is_primary) },
          origin: 'SCAN',
          origin_label: getOriginBadgeLabel('SCAN'),
          acquired_at: row.created_at || null,
          title_category: 'SCAN',
          equip_slot: 'SCAN_TITLE',
          scan_id: scanId,
          scan_slug: String(row.s_slug),
          scan_name: String(row.s_name),
          role_label: String(pos.position_name)
        });
      }
    }
  }

  // 7. Fail-closed backfill in display list ONLY if legacy equipped item exists outside free/inventory
  // Wait: if user legitimately has an equipped frame/banner/color in member_inventory or shop_items, ensure metadata resolves.
  const items = Array.from(itemsMap.values()).sort((a, b) => a.order_index - b.order_index);

  // Resolve up to 3 active titles (max 1 per category, fail-closed!)
  const activeTitles: EquippedTitlePill[] = [];

  const equippedTitleName = await resolveTitleDisplayName(
    memberRow.equipped_title_id,
    items,
    platformEnv
  );
  if (memberRow.equipped_title_id && equippedTitleName) {
    const matched = items.find(
      (i) =>
        i.kind === 'TITLE' &&
        (i.title_category || 'LOJA_RANKING') === 'LOJA_RANKING' &&
        (i.id === memberRow.equipped_title_id || i.name === memberRow.equipped_title_id)
    );
    activeTitles.push({
      category: 'LOJA_RANKING',
      categoryLabel: 'Loja / Ranking',
      id: matched?.id || memberRow.equipped_title_id,
      name: equippedTitleName,
      tier: matched?.rarity || null
    });
  }

  const activeSiteTitle = resolveActiveSiteTitle(
    accessRow?.role,
    Boolean(accessRow?.suspended),
    memberRow.equipped_site_title_id
  );
  if (activeSiteTitle) {
    activeTitles.push({
      category: 'SITE',
      categoryLabel: 'Site',
      id: activeSiteTitle.id,
      name: activeSiteTitle.name,
      tier: activeSiteTitle.tier
    });
  }

  // Validate scan title against REAL active scan_members (and privacy if public profile)
  const respectPrivacy = Boolean(options.respectScanPrivacy) && !isSelf && !viewerIsAdmin;
  const allowPublicScanBadge =
    !respectPrivacy ||
    (!memberRow.admin_hide_scan_badges &&
      (memberRow.privacy_show_scans ?? true) &&
      (memberRow.privacy_scan_mode ?? 'PRIMARY') !== 'NONE');

  if (memberRow.equipped_scan_title_id && allowPublicScanBadge) {
    const rawEquipped = String(memberRow.equipped_scan_title_id);
    const posMarkerIdx = rawEquipped.indexOf(':pos:');
    const equippedScanId = rawEquipped.startsWith('scan:')
      ? (posMarkerIdx > 5 ? rawEquipped.slice(5, posMarkerIdx) : rawEquipped.slice(5))
      : rawEquipped;
    const equippedPosId = posMarkerIdx > 5 ? rawEquipped.slice(posMarkerIdx + 5) : null;

    const validScan = scanMemberships.find(
      (sm) =>
        sm.scanId === equippedScanId &&
        !sm.hiddenByAdmin &&
        (!respectPrivacy || sm.isPublic)
    );

    if (validScan) {
      let resolvedId = `scan:${validScan.scanId}`;
      let resolvedName = validScan.badgeText;

      if (equippedPosId) {
        const matchedPos = allScanPositions.find(
          (p: any) =>
            String(p.scan_id) === validScan.scanId &&
            String(p.position_id) === equippedPosId &&
            !p.hidden_by_admin &&
            (!respectPrivacy || p.is_public)
        );
        if (matchedPos) {
          resolvedId = `scan:${validScan.scanId}:pos:${matchedPos.position_id}`;
          resolvedName = `${matchedPos.position_name} · ${validScan.scanName}`;
        } else {
          // Position revoked or hidden: fall back only if user holds OWNER/ADMIN, else don't expose revoked position
          if (!['OWNER', 'ADMIN'].includes(validScan.role)) {
            resolvedName = '';
          } else {
            resolvedName = formatScanBadgeText(validScan.role, null, validScan.scanName);
          }
        }
      } else if (['OWNER', 'ADMIN'].includes(validScan.role)) {
        resolvedName = formatScanBadgeText(validScan.role, null, validScan.scanName);
      }

      if (resolvedName) {
        activeTitles.push({
          category: 'SCAN',
          categoryLabel: 'Scan',
          id: resolvedId,
          name: resolvedName,
          slug: validScan.scanSlug,
          href: `/scans/${validScan.scanSlug}`,
          tier: validScan.role
        });
      }
    }
  }

  return {
    items,
    activeTitles,
    equippedTitleName,
    staffRole,
    scanMemberships
  };
}
