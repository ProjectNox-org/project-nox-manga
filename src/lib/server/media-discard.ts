import { executePostgresSql } from '$lib/server/postgres';
import { deleteTelegramObject } from '$lib/server/storage-router';

// B-084: deletes one media (row + Telegram object) only when it matches the scope and nothing references it.
// Production has no FKs to media, so every referencing column is checked in the same statement as the DELETE.
const DISCARD_SQL = `
WITH target AS (
  SELECT m.id, COALESCE(ml.bot_reference, m.bot_reference) AS bot_reference, COALESCE(ml.channel_id, ss.channel_id) AS channel_id,
         ml.message_id AS telegram_message_id
  FROM public.media m
  LEFT JOIN public.media_locations ml ON ml.media_id = m.id
  LEFT JOIN public.storage_shards ss ON ss.id = COALESCE(ml.storage_shard_id, m.storage_shard_id)
  WHERE m.id = $1 AND m.purpose = $2
    AND ($3::uuid IS NULL OR m.created_by = $3::uuid)
    AND ($4::int IS NULL OR m.created_at > now() - make_interval(hours => $4::int))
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

export async function discardUnreferencedMedia(
  id: string,
  scope: { purpose: string; createdBy?: string; maxAgeHours?: number },
  platformEnv?: any
): Promise<boolean> {
  const res = await executePostgresSql<{ bot_reference: string | null; channel_id: string | null; telegram_message_id: string | null }>(
    DISCARD_SQL,
    [id, scope.purpose, scope.createdBy ?? null, scope.maxAgeHours ?? null],
    platformEnv
  );
  const loc = res.rows[0];
  if (!loc) return false; // out of scope, already gone or still referenced: keep it
  if (loc.bot_reference && loc.channel_id && loc.telegram_message_id) {
    await deleteTelegramObject(loc.bot_reference, loc.channel_id, loc.telegram_message_id).catch((err) =>
      console.warn('discard_telegram_delete_failed', { mediaId: id, error: String(err?.message || err).slice(0, 160) })
    );
  }
  await executePostgresSql(`DELETE FROM public.media_locations WHERE media_id = $1`, [id], platformEnv).catch(() => {});
  await executePostgresSql(`DELETE FROM public.media_records WHERE id = $1`, [id], platformEnv).catch(() => {});
  return true;
}
