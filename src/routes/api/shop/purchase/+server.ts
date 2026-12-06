import { json, error } from '@sveltejs/kit';
import { member } from '$lib/server/db';
import { invalidateUserSession } from '$lib/server/session-cache';
import { executeYugabyteSql, withYugabyteTransaction } from '$lib/server/yugabyte';
import { CURATED_COSMETIC_ITEMS, LEGACY_UNREFURBISHED_IDS } from '$lib/cosmetics-catalog';

export const POST = async ({ request, locals, platform }: any) => {
  member(locals);
  if (!locals.user?.id) {
    error(401, 'Entre em sua conta para realizar compras.');
  }

  const body = await request.json().catch(() => ({}));
  const itemId = String(body.itemId || '').trim();

  if (!itemId) {
    error(400, 'Identificador do item não fornecido.');
  }

  const userId = locals.user.id;

  // 1. Fetch item definition from YugabyteDB
  const itemRes = await executeYugabyteSql<{
    id: string;
    name: string;
    price_xp: number;
    min_level: number;
    is_active: boolean;
    status?: string;
  }>(
    `SELECT id, name, price_xp, min_level, is_active, status FROM shop_items WHERE id = $1 LIMIT 1;`,
    [itemId],
    platform?.env
  );

  let item: { id: string; name: string; price_xp: number; min_level: number; is_active: boolean; status?: string } | undefined =
    itemRes.rows[0];
  if (!item) {
    // Store shows curated catalog items that have no shop_items row yet; sell them at catalog price.
    const curated = CURATED_COSMETIC_ITEMS.find((entry) => entry.id === itemId);
    if (curated && !LEGACY_UNREFURBISHED_IDS.has(curated.id)) {
      item = {
        id: curated.id,
        name: curated.name,
        price_xp: curated.price_xp ?? 500,
        min_level: curated.min_level ?? 1,
        is_active: true
      };
    }
  }

  if (!item) {
    error(404, 'Item não encontrado no catálogo.');
  }

  // A DRAFT or ARCHIVED item is not on sale even if is_active was left true (B24-006).
  if (item.is_active === false || (item.status && item.status !== 'ACTIVE')) {
    error(400, 'Este item não está disponível no momento.');
  }

  // 2. Check user balance and permanent level (spending XP or seasonal resets never de-level)
  const memberRes = await executeYugabyteSql<{ id: string; xp: number; lifetime_xp: number }>(
    `SELECT id, COALESCE(xp, 0) AS xp, COALESCE(lifetime_xp, xp, 0) AS lifetime_xp FROM members WHERE id = $1 LIMIT 1;`,
    [userId],
    platform?.env
  );

  const memberRow = memberRes.rows[0];
  if (!memberRow) {
    error(404, 'Perfil de usuário não encontrado.');
  }

  const currentXp = Number(memberRow.xp) || 0;
  const lifetimeXp = Number(memberRow.lifetime_xp) || 0;
  const priceXp = Number(item.price_xp) || 0;
  const minLevel = Number(item.min_level) || 1;
  const userLevel = Math.floor(Math.sqrt(1 + Math.max(lifetimeXp, currentXp) / 50));

  if (userLevel < minLevel) {
    error(400, `Nível insuficiente. Você precisa do Nível ${minLevel} para desbloquear este item.`);
  }

  if (priceXp > 0 && currentXp < priceXp) {
    error(400, 'XP insuficiente para adquirir este cosmético.');
  }

  // 3. Insert first so duplicate clicks never deduct XP twice.
  let purchase: { alreadyOwned: true; remainingXp: number } | { alreadyOwned: false; remainingXp: number };
  try {
    purchase = await withYugabyteTransaction(platform?.env, async (client) => {
      const inventoryRes = await client.query(
        `INSERT INTO member_inventory (user_id, item_id, acquired_at, origin)
         VALUES ($1, $2, NOW(), 'SHOP')
         ON CONFLICT (user_id, item_id) DO NOTHING
         RETURNING item_id;`,
        [userId, itemId]
      );

      if (inventoryRes.rows.length === 0) {
        const xpRes = await client.query(
          `SELECT COALESCE(xp, 0) AS xp FROM members WHERE id = $1 LIMIT 1;`,
          [userId]
        );
        return { alreadyOwned: true, remainingXp: Number(xpRes.rows[0]?.xp) || 0 };
      }

      if (priceXp <= 0) {
        return { alreadyOwned: false, remainingXp: currentXp };
      }

      const xpRes = await client.query(
        `UPDATE members SET xp = xp - $1 WHERE id = $2 AND xp >= $1 RETURNING xp;`,
        [priceXp, userId]
      );
      if (xpRes.rows.length === 0) {
        throw new Error('SHOP_INSUFFICIENT_XP');
      }
      return { alreadyOwned: false, remainingXp: Number(xpRes.rows[0].xp) || 0 };
    });
  } catch (caught) {
    if (caught instanceof Error && caught.message === 'SHOP_INSUFFICIENT_XP') {
      error(400, 'Saldo de XP insuficiente.');
    }
    throw caught;
  }

  if (purchase.alreadyOwned) {
    return json({ ok: true, item_id: itemId, message: 'Item já adquirido.', already_owned: true });
  }

  invalidateUserSession(userId);

  return json({
    ok: true,
    item_id: itemId,
    price_xp: priceXp,
    remaining_xp: purchase.remainingXp
  });
};
