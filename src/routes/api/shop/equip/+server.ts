import { json, error } from '@sveltejs/kit';
import { member } from '$lib/server/db';
import { invalidateUserSession } from '$lib/server/session-cache';
import { executePostgresSql } from '$lib/server/postgres';
import { CURATED_COSMETIC_ITEMS } from '$lib/cosmetics-catalog';
import {
  getLevelFromXp,
  parseHallOfFameTitleId,
  NOX_SEASON_ACHIEVEMENT_TITLES,
  NOX_TITLES
} from '$lib/levels';
import { isSiteTitleEligible, SITE_TITLE_DEFINITIONS } from '$lib/role-labels';
import { resolveTitleDisplayName } from '$lib/server/cosmetics-inventory';

const SLOT_TO_COLUMN: Record<string, string> = {
  AVATAR_FRAME: 'avatar_frame_id',
  FRAME: 'avatar_frame_id',
  TITLE: 'equipped_title_id',
  SITE_TITLE: 'equipped_site_title_id',
  SCAN_TITLE: 'equipped_scan_title_id',
  BADGE: 'equipped_badge_id',
  PROFILE_BANNER: 'equipped_banner_id',
  BANNER: 'equipped_banner_id',
  COMMENT_BANNER: 'equipped_comment_banner_id',
  NAME_COLOR: 'name_color',
  COLOR: 'name_color',
  MEDAL: 'equipped_medal_id'
};

export const POST = async ({ request, locals, platform }: any) => {
  member(locals);
  if (!locals.user?.id) {
    error(401, 'Entre em sua conta para equipar cosméticos.');
  }

  const body = await request.json().catch(() => ({}));
  let kind = String(body.kind || '').trim().toUpperCase();
  const requestedSlot = String(body.slot || '').trim().toUpperCase();
  const itemId = String(body.itemId || '').trim();
  const userId = locals.user.id;

  // Determine exact target slot (SITE_TITLE, SCAN_TITLE, or primary kind)
  let effectiveSlot = requestedSlot || kind;
  if ((!effectiveSlot || effectiveSlot === 'TITLE') && itemId.startsWith('site_')) {
    effectiveSlot = 'SITE_TITLE';
  } else if ((!effectiveSlot || effectiveSlot === 'TITLE') && itemId.startsWith('scan:')) {
    effectiveSlot = 'SCAN_TITLE';
  }

  // Infer kind/slot from item when omitted
  if (!effectiveSlot && itemId) {
    const baseItemId = itemId.includes(':') ? itemId.split(':')[0] : itemId;
    const curated = CURATED_COSMETIC_ITEMS.find((entry) => entry.id === baseItemId);
    if (curated) {
      effectiveSlot = curated.kind.toUpperCase();
      kind = curated.kind.toUpperCase();
    } else {
      const itemRes = await executePostgresSql<{ kind: string }>(
        `SELECT kind FROM public.shop_items WHERE id = $1 LIMIT 1;`,
        [baseItemId],
        platform?.env
      );
      if (itemRes.rows[0]?.kind) {
        effectiveSlot = itemRes.rows[0].kind.toUpperCase();
        kind = effectiveSlot;
      }
    }
  }

  if (!effectiveSlot || !SLOT_TO_COLUMN[effectiveSlot]) {
    error(400, 'Tipo de cosmético inválido ou não suportado.');
  }

  const targetColumn = SLOT_TO_COLUMN[effectiveSlot];
  const isUnequip = !itemId || itemId === 'default' || itemId === 'none';
  const finalValue = isUnequip ? null : itemId;

  if (!isUnequip) {
    if (effectiveSlot === 'SITE_TITLE') {
      const roleRes = await executePostgresSql<{ role: string; suspended: boolean }>(
        `SELECT role, suspended FROM public.access_roles WHERE user_id = $1 LIMIT 1;`,
        [userId],
        platform?.env
      );
      const roleRow = roleRes.rows?.[0];
      if (!isSiteTitleEligible(roleRow?.role, Boolean(roleRow?.suspended), itemId)) {
        error(403, 'Você não possui permissão ativa para equipar este título institucional.');
      }
    } else if (effectiveSlot === 'SCAN_TITLE') {
      const posMarkerIdx = itemId.indexOf(':pos:');
      const scanId = itemId.startsWith('scan:')
        ? (posMarkerIdx > 5 ? itemId.slice(5, posMarkerIdx) : itemId.slice(5))
        : itemId;
      const positionId = posMarkerIdx > 5 ? itemId.slice(posMarkerIdx + 5) : null;

      const scanRes = await executePostgresSql<{ scan_id: string; role: string }>(
        `SELECT sm.scan_id, sm.role
         FROM public.scan_members sm
         JOIN public.scans s ON s.id = sm.scan_id
         WHERE sm.user_id = $1::uuid
           AND sm.scan_id::text = $2::text
           AND s.status = 'ACTIVE'
           AND COALESCE(sm.hidden_by_admin, false) = false
         LIMIT 1;`,
        [userId, scanId],
        platform?.env
      );
      const membership = scanRes.rows?.[0];
      if (!membership?.scan_id) {
        error(403, 'Você não faz parte desta scan ativa para equipar este título.');
      }

      if (positionId) {
        const posRes = await executePostgresSql<{ position_id: string }>(
          `SELECT smp.position_id
           FROM public.scan_member_positions smp
           JOIN public.scan_positions sp ON sp.id = smp.position_id
           WHERE smp.user_id = $1::uuid
             AND smp.scan_id::text = $2::text
             AND smp.position_id::text = $3::text
             AND sp.is_active = true
             AND COALESCE(smp.hidden_by_admin, false) = false
           LIMIT 1;`,
          [userId, scanId, positionId],
          platform?.env
        );
        if (!posRes.rows?.[0]?.position_id) {
          error(403, 'Você não possui este cargo editorial ativo nesta Scan para equipar este título.');
        }
      } else if (!['OWNER', 'ADMIN'].includes(membership.role)) {
        error(403, 'Apenas Donos ou Gerentes podem equipar o título administrativo desta Scan.');
      }
    } else {
      const baseItemId = itemId.includes(':') ? itemId.split(':')[0] : itemId;
      const invRes = await executePostgresSql(
        `SELECT item_id FROM public.member_inventory WHERE user_id = $1 AND item_id = $2 LIMIT 1;`,
        [userId, baseItemId],
        platform?.env
      );

      let allowed = invRes.rows.length > 0;

      if (!allowed) {
        // Check free / progression shop_items (price_xp = 0) respecting min_level
        const [freeRes, memberXpRes] = await Promise.all([
          executePostgresSql<{ price_xp: number; min_level: number }>(
            `SELECT price_xp, COALESCE(min_level, 1) AS min_level FROM public.shop_items WHERE id = $1 LIMIT 1;`,
            [baseItemId],
            platform?.env
          ),
          executePostgresSql<{ xp: number; season_xp: number; lifetime_xp: number }>(
            `SELECT COALESCE(xp, 0)::int AS xp, COALESCE(season_xp, 0)::int AS season_xp, COALESCE(lifetime_xp, xp, 0)::int AS lifetime_xp
             FROM public.members WHERE id = $1 LIMIT 1;`,
            [userId],
            platform?.env
          )
        ]);

        const xpRow = memberXpRes.rows?.[0];
        const seasonLevel = getLevelFromXp(Number(xpRow?.season_xp || 0));
        const permLevel = getLevelFromXp(Math.max(Number(xpRow?.lifetime_xp || 0), Number(xpRow?.xp || 0)));

        const freeItem = freeRes.rows?.[0];
        if (freeItem && Number(freeItem.price_xp) === 0 && permLevel >= Number(freeItem.min_level || 1)) {
          allowed = true;
        }

        // Check level-unlocked seasonal ranking titles
        if (!allowed && effectiveSlot === 'TITLE') {
          const seasonTitle = NOX_SEASON_ACHIEVEMENT_TITLES.find((t) => t.id === baseItemId);
          if (seasonTitle && seasonLevel >= seasonTitle.minLevel) {
            allowed = true;
          }
        }

        // Check Hall of Fame winner titles
        if (!allowed && effectiveSlot === 'TITLE') {
          const hof = parseHallOfFameTitleId(baseItemId);
          if (hof) {
            const hofRes = await executePostgresSql(
              `SELECT 1 FROM public.season_winners w JOIN public.seasons s ON s.id = w.season_id
               WHERE w.user_id = $1 AND w.place = $2 AND s.number = $3 LIMIT 1;`,
              [userId, hof.place, hof.season],
              platform?.env
            );
            allowed = hofRes.rows.length > 0;
          }
        }
      }

      if (!allowed) {
        error(403, 'Você não possui este cosmético no seu inventário.');
      }
    }
  }

  const COSMETIC_PROFILE_KEYS = [
    'avatar_frame_id',
    'name_color',
    'equipped_title_id',
    'equipped_site_title_id',
    'equipped_scan_title_id',
    'equipped_badge_id',
    'equipped_medal_id',
    'equipped_banner_id',
    'equipped_comment_banner_id'
  ] as const;

  const pickCosmeticFields = (row: Record<string, any> | null | undefined) => {
    if (!row) return null;
    const picked: Record<string, any> = {};
    for (const key of COSMETIC_PROFILE_KEYS) {
      if (key in row) picked[key] = row[key];
    }
    return picked;
  };

  const primaryUpdateRes = await executePostgresSql<Record<string, any>>(
    `UPDATE public.members SET ${targetColumn} = $1 WHERE id = $2 RETURNING *;`,
    [finalValue, userId],
    platform?.env
  );

  let updatedRow: Record<string, any> | null = pickCosmeticFields(primaryUpdateRes?.rows?.[0]);

  // Synchronize comment banner if equipping profile banner or comment banner
  if (effectiveSlot === 'PROFILE_BANNER' || effectiveSlot === 'COMMENT_BANNER') {
    const bannerSyncRes = await executePostgresSql<Record<string, any>>(
      `UPDATE public.members SET equipped_comment_banner_id = $1, equipped_banner_id = $1 WHERE id = $2 RETURNING *;`,
      [finalValue, userId],
      platform?.env
    );
    if (bannerSyncRes?.rows?.[0]) {
      updatedRow = pickCosmeticFields(bannerSyncRes.rows[0]);
    }
  }

  let equippedTitleName: string | null | undefined;
  let equippedTitleRarity: string | null | undefined;
  const activeTitleId = updatedRow ? updatedRow.equipped_title_id : (effectiveSlot === 'TITLE' ? finalValue : undefined);
  if (effectiveSlot === 'TITLE') {
    if (isUnequip) {
      equippedTitleName = null;
      equippedTitleRarity = null;
    } else {
      try {
        equippedTitleName = await resolveTitleDisplayName(finalValue, [], platform?.env);
      } catch {
        equippedTitleName = finalValue;
      }
      const lower = String(finalValue || '').toLowerCase();
      const curated = CURATED_COSMETIC_ITEMS.find((entry) => entry.id === finalValue || entry.name.toLowerCase() === lower);
      const noxTitle = NOX_TITLES.find((t) => t.id.toLowerCase() === lower || t.name.toLowerCase() === lower);
      equippedTitleRarity = curated?.rarity || (noxTitle?.tier ? noxTitle.tier.toUpperCase() : null);
    }
  } else if (typeof activeTitleId === 'string' && activeTitleId.trim()) {
    const lower = activeTitleId.trim().toLowerCase();
    const curated = CURATED_COSMETIC_ITEMS.find((entry) => entry.id === activeTitleId || entry.name.toLowerCase() === lower);
    const noxTitle = NOX_TITLES.find((t) => t.id.toLowerCase() === lower || t.name.toLowerCase() === lower);
    if (curated) {
      equippedTitleName = curated.name;
      equippedTitleRarity = curated.rarity || null;
    } else if (noxTitle) {
      equippedTitleName = noxTitle.name;
      equippedTitleRarity = noxTitle.tier ? noxTitle.tier.toUpperCase() : null;
    }
  } else if (activeTitleId === null) {
    equippedTitleName = null;
    equippedTitleRarity = null;
  }

  const activeSiteTitleId = updatedRow
    ? updatedRow.equipped_site_title_id
    : (effectiveSlot === 'SITE_TITLE' ? finalValue : undefined);
  const siteTitleDef = activeSiteTitleId
    ? SITE_TITLE_DEFINITIONS.find((d) => d.id === activeSiteTitleId) || null
    : null;

  const fallbackFields: Record<string, any> = {
    [targetColumn]: finalValue,
    ...(effectiveSlot === 'PROFILE_BANNER' || effectiveSlot === 'COMMENT_BANNER'
      ? { equipped_banner_id: finalValue, equipped_comment_banner_id: finalValue }
      : {})
  };
  const canonicalCosmetics: Record<string, any> = {
    ...(updatedRow || fallbackFields),
    ...(equippedTitleName !== undefined ? { equipped_title_name: equippedTitleName } : {}),
    ...(equippedTitleRarity !== undefined ? { equipped_title_rarity: equippedTitleRarity } : {}),
    ...(activeSiteTitleId !== undefined
      ? {
          equipped_site_title_name: siteTitleDef?.name || null,
          equipped_site_title_tier: siteTitleDef?.tier || null
        }
      : {})
  };

  invalidateUserSession(userId);

  return json({
    ok: true,
    kind: kind || effectiveSlot,
    slot: effectiveSlot,
    equipped: !isUnequip,
    item_id: finalValue,
    ...canonicalCosmetics,
    profile: {
      id: userId,
      ...canonicalCosmetics
    }
  });
};
