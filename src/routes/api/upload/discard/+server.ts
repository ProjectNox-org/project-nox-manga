import { json, error as kitError } from '@sveltejs/kit';
import { editor } from '$lib/server/db';
import { executeYugabyteSql } from '$lib/server/yugabyte';
import { deleteTelegramObject } from '$lib/server/storage-router';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// B-084: chapter pages uploaded in an editor visit that the staff member gave up on (removed before saving or left
// without saving). Only the caller's own staff_chapter media from the last 24 h that nothing references is deleted:
// production has no FKs to media, so every referencing column is checked in the same statement as the DELETE.
const DISCARD_SQL = `
WITH target AS (
  SELECT m.id, COALESCE(ml.bot_reference, m.bot_reference) AS bot_reference, COALESCE(ml.channel_id, ss.channel_id) AS channel_id,
         ml.message_id AS telegram_message_id
  FROM public.media m
  LEFT JOIN public.media_locations ml ON ml.media_id = m.id
  LEFT JOIN public.storage_shards ss ON ss.id = COALESCE(ml.storage_shard_id, m.storage_shard_id)
  WHERE m.id = $1 AND m.created_by = $2 AND m.purpose = 'staff_chapter'
    AND m.created_at > now() - interval '24 hours'
    AND NOT EXISTS (SELECT 1 FROM public.pages p WHERE p.media_id = m.id)
    AND NOT EXISTS (SELECT 1 FROM public.works w WHERE w.cover_id = m.id)
    AND NOT EXISTS (SELECT 1 FROM public.members x WHERE x.avatar_id = m.id OR x.banner_id = m.id)
    AND NOT EXISTS (SELECT 1 FROM public.scans s WHERE s.logo_id = m.id OR s.banner_id = m.id)
    AND NOT EXISTS (SELECT 1 FROM public.season_winners sw WHERE sw.avatar_id = m.id::text)
    AND NOT EXISTS (SELECT 1 FROM public.importer_lite_uploads u WHERE u.media_id::text = m.id::text)
    AND NOT EXISTS (SELECT 1 FROM public.shop_items si WHERE si.asset_url LIKE '%' || m.id::text || '%')
  LIMIT 1
), del AS (
  DELETE FROM public.media m USING target t WHERE m.id = t.id RETURNING m.id
)
SELECT t.bot_reference, t.channel_id, t.telegram_message_id FROM target t JOIN del d ON d.id = t.id;`;

export const POST = async ({ request, locals }: any) => {
  if (!locals.user) throw kitError(401, 'Entre em uma conta confirmada para continuar.');
  editor(locals);
  let ids: unknown;
  try {
    ids = JSON.parse(await request.text()).ids; // text body so navigator.sendBeacon works on page close
  } catch {
    throw kitError(400, 'Corpo inválido.');
  }
  if (!Array.isArray(ids) || ids.length > 300 || !ids.every((id) => typeof id === 'string' && UUID.test(id))) {
    throw kitError(400, 'Lista de mídias inválida.');
  }
  let discarded = 0;
  for (const id of new Set(ids as string[])) {
    const res = await executeYugabyteSql<{ bot_reference: string | null; channel_id: string | null; telegram_message_id: string | null }>(
      DISCARD_SQL,
      [id, locals.user.id]
    );
    const loc = res.rows[0];
    if (!loc) continue; // not ours, too old, already gone or referenced somewhere: keep it
    discarded++;
    if (loc.bot_reference && loc.channel_id && loc.telegram_message_id) {
      await deleteTelegramObject(loc.bot_reference, loc.channel_id, loc.telegram_message_id).catch((err) =>
        console.warn('discard_telegram_delete_failed', { mediaId: id, error: String(err?.message || err).slice(0, 160) })
      );
    }
    await executeYugabyteSql(`DELETE FROM public.media_locations WHERE media_id = $1`, [id]).catch(() => {});
    await executeYugabyteSql(`DELETE FROM public.media_records WHERE id = $1`, [id]).catch(() => {});
  }
  return json({ discarded });
};
