import { json } from '@sveltejs/kit';
import { executePostgresSql, withPostgresReadSession } from '$lib/server/postgres';
import {
  canUserAccessChannel,
  canUserPostInChannel,
  isScanLeaderRole,
  resolveEffectiveChannelPermissions
} from '$lib/server/scan-chat-admin';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function logChatFailure(operation: string, error: unknown) {
  const value = error as { code?: unknown; message?: unknown };
  console.error('scan_chat_snapshot_ysql_failed', {
    operation,
    code: typeof value?.code === 'string' ? value.code : null,
    message: String(value?.message || 'unknown').slice(0, 240)
  });
}

function sanitizeChatMessage(m: any) {
  if (!m) return m;
  const deleted = Boolean(m.deleted_at);
  const replyDeleted = Boolean(m.reply_to?.deleted_at);
  return {
    ...m,
    is_edited: Boolean(m.edited_at),
    content: deleted ? '' : m.content,
    reply_to: m.reply_to
      ? {
          ...m.reply_to,
          content: replyDeleted ? null : m.reply_to.content
        }
      : null
  };
}

export const GET = async ({ locals, url, platform }) => {
  if (!locals.user) return json({ error: 'Não autenticado' }, { status: 401 });
  const scanId = url.searchParams.get('scan_id') || '';
  const aroundMessageId = url.searchParams.get('around_message_id') || '';
  if (!UUID.test(scanId)) return json({ error: 'Scan inválida' }, { status: 400 });

  try {
    return await withPostgresReadSession(platform?.env, async (sessionEnv) => {
      const membership = await executePostgresSql<{ role: string | null }>(
        'SELECT role FROM public.scan_members WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false LIMIT 1',
        [scanId, locals.user!.id],
        sessionEnv
      );
      if (!membership.rows[0] && locals.role !== 'ADMIN') {
        return json({ error: 'Acesso não autorizado' }, { status: 403 });
      }
      const callerRole = membership.rows[0]?.role ? String(membership.rows[0].role) : (locals.role === 'ADMIN' ? 'ADMIN' : null);

      const posRes = await executePostgresSql<{ position_id: string }>(
        `SELECT position_id FROM public.scan_member_positions
         WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false`,
        [scanId, locals.user!.id],
        sessionEnv
      ).catch(() => ({ rows: [] as Array<{ position_id: string }> }));
      const callerPositionIds = new Set(posRes.rows.map((r) => String(r.position_id)));

      const [categoriesResult, channelsResult, messagesResult, readStatesResult] = await Promise.all([
        executePostgresSql<any>(`
          SELECT cat.* FROM public.scan_chat_categories cat
          WHERE cat.scan_id = $1 ORDER BY cat.display_order ASC, cat.created_at ASC
        `, [scanId], sessionEnv).catch(() => ({ rows: [] as any[] })),
        executePostgresSql<any>(`
          SELECT channel.*, cat.name AS category_name, cat.display_order AS category_order
          FROM public.scan_channels channel
          LEFT JOIN public.scan_chat_categories cat ON cat.id = channel.category_id
          WHERE channel.scan_id = $1
            AND COALESCE(channel.is_archived, false) = false
          ORDER BY COALESCE(cat.display_order, 999999) ASC, channel.display_order ASC, channel.created_at ASC
        `, [scanId], sessionEnv).catch(() =>
          executePostgresSql<any>(`
            SELECT channel.*, NULL::text AS category_name, 999999::int AS category_order
            FROM public.scan_channels channel
            WHERE channel.scan_id = $1
              AND COALESCE(channel.is_archived, false) = false
            ORDER BY channel.display_order ASC, channel.created_at ASC
          `, [scanId], sessionEnv)
        ),
        executePostgresSql<any>(`
          WITH recent_messages AS (
            SELECT message.* FROM public.scan_messages message
            WHERE message.scan_id = $1
            ORDER BY message.created_at DESC LIMIT 150
          )
          SELECT message.*,
            CASE WHEN author.id IS NULL THEN NULL ELSE jsonb_build_object(
              'id', author.id, 'username', author.username,
              'display_name', author.display_name, 'avatar_id', author.avatar_id,
              'avatar_crop', author.avatar_crop, 'avatar_frame_id', author.avatar_frame_id,
              'equipped_comment_banner_id', COALESCE(NULLIF(author.equipped_comment_banner_id, ''), NULLIF(author.equipped_banner_id, '')),
              'equipped_banner_id', author.equipped_banner_id,
              'name_color', author.name_color,
              'privacy_show_cosmetics', author.privacy_show_cosmetics
            ) END AS user,
            CASE WHEN reply.id IS NULL THEN NULL ELSE jsonb_build_object(
              'id', reply.id,
              'content', CASE WHEN reply.deleted_at IS NOT NULL THEN NULL ELSE reply.content END,
              'deleted_at', reply.deleted_at,
              'user', CASE WHEN reply_author.id IS NULL THEN NULL ELSE jsonb_build_object(
                'id', reply_author.id, 'username', reply_author.username,
                'display_name', reply_author.display_name
              ) END
            ) END AS reply_to,
            COALESCE((SELECT jsonb_agg(jsonb_build_object(
              'id', reaction.id, 'emoji', reaction.emoji, 'user_id', reaction.user_id
            ) ORDER BY reaction.created_at ASC)
            FROM public.scan_message_reactions reaction
            WHERE reaction.message_id = message.id), '[]'::jsonb) AS reactions
          FROM recent_messages message
          LEFT JOIN public.members author ON author.id = message.user_id
          LEFT JOIN public.scan_messages reply ON reply.id = message.reply_to_id
          LEFT JOIN public.members reply_author ON reply_author.id = reply.user_id
          ORDER BY message.created_at ASC
        `, [scanId], sessionEnv),
        executePostgresSql<any>(`
          SELECT read_state.* FROM public.scan_channel_read_states_ysql read_state
          WHERE read_state.scan_id = $1 AND read_state.user_id = $2
        `, [scanId, locals.user!.id], sessionEnv).catch(() =>
          executePostgresSql<any>(`
            SELECT read_state.* FROM public.scan_channel_read_states read_state
            WHERE read_state.scan_id = $1 AND read_state.user_id = $2
          `, [scanId, locals.user!.id], sessionEnv).catch(() => ({ rows: [] as any[] }))
        )
      ]);

      const catById = new Map<string, any>();
      for (const cat of categoriesResult.rows || []) {
        if (cat?.id) catById.set(String(cat.id), cat);
      }

      const visibleChannels = channelsResult.rows
        .map((ch: any) => {
          const cat = ch.category_id ? catById.get(String(ch.category_id)) : null;
          const effective = resolveEffectiveChannelPermissions(ch, cat);
          if (!canUserAccessChannel(effective, callerRole, callerPositionIds, locals.user!.id)) {
            return null;
          }
          return {
            ...ch,
            can_post: canUserPostInChannel(effective, callerRole, callerPositionIds, locals.user!.id),
            effective_is_private: Boolean(effective.is_private),
            effective_write_mode: effective.write_mode
          };
        })
        .filter(Boolean);
      const allowedChannelIds = new Set(visibleChannels.map((c: any) => String(c.id)));
      const visibleCategoryIds = new Set(
        visibleChannels.map((c: any) => (c.category_id ? String(c.category_id) : '')).filter(Boolean)
      );
      const isLeader = isScanLeaderRole(callerRole);
      const visibleCategories = (categoriesResult.rows || []).filter(
        (cat: any) => isLeader || visibleCategoryIds.has(String(cat.id))
      );

      let mergedMessages = messagesResult.rows.filter((m: any) => allowedChannelIds.has(String(m.channel_id)));

      if (aroundMessageId && UUID.test(aroundMessageId)) {
        const targetMeta = await executePostgresSql<{ id: string; channel_id: string; created_at: string }>(
          `SELECT id, channel_id, created_at FROM public.scan_messages WHERE id = $1 AND scan_id = $2 LIMIT 1`,
          [aroundMessageId, scanId],
          sessionEnv
        );
        const target = targetMeta.rows[0];
        if (target && allowedChannelIds.has(String(target.channel_id))) {
          const contextRes = await executePostgresSql<any>(`
            (SELECT message.*,
              CASE WHEN author.id IS NULL THEN NULL ELSE jsonb_build_object(
                'id', author.id, 'username', author.username,
                'display_name', author.display_name, 'avatar_id', author.avatar_id,
                'avatar_crop', author.avatar_crop, 'avatar_frame_id', author.avatar_frame_id,
                'equipped_comment_banner_id', COALESCE(NULLIF(author.equipped_comment_banner_id, ''), NULLIF(author.equipped_banner_id, '')),
                'equipped_banner_id', author.equipped_banner_id,
                'name_color', author.name_color,
                'privacy_show_cosmetics', author.privacy_show_cosmetics
              ) END AS user,
              CASE WHEN reply.id IS NULL THEN NULL ELSE jsonb_build_object(
                'id', reply.id,
                'content', CASE WHEN reply.deleted_at IS NOT NULL THEN NULL ELSE reply.content END,
                'deleted_at', reply.deleted_at,
                'user', CASE WHEN reply_author.id IS NULL THEN NULL ELSE jsonb_build_object(
                  'id', reply_author.id, 'username', reply_author.username,
                  'display_name', reply_author.display_name
                ) END
              ) END AS reply_to,
              COALESCE((SELECT jsonb_agg(jsonb_build_object(
                'id', reaction.id, 'emoji', reaction.emoji, 'user_id', reaction.user_id
              ) ORDER BY reaction.created_at ASC)
              FROM public.scan_message_reactions reaction
              WHERE reaction.message_id = message.id), '[]'::jsonb) AS reactions
             FROM public.scan_messages message
             LEFT JOIN public.members author ON author.id = message.user_id
             LEFT JOIN public.scan_messages reply ON reply.id = message.reply_to_id
             LEFT JOIN public.members reply_author ON reply_author.id = reply.user_id
             WHERE message.scan_id = $1 AND message.channel_id = $2 AND message.created_at <= $3
             ORDER BY message.created_at DESC LIMIT 25)
            UNION ALL
            (SELECT message.*,
              CASE WHEN author.id IS NULL THEN NULL ELSE jsonb_build_object(
                'id', author.id, 'username', author.username,
                'display_name', author.display_name, 'avatar_id', author.avatar_id,
                'avatar_crop', author.avatar_crop, 'avatar_frame_id', author.avatar_frame_id,
                'equipped_comment_banner_id', COALESCE(NULLIF(author.equipped_comment_banner_id, ''), NULLIF(author.equipped_banner_id, '')),
                'equipped_banner_id', author.equipped_banner_id,
                'name_color', author.name_color,
                'privacy_show_cosmetics', author.privacy_show_cosmetics
              ) END AS user,
              CASE WHEN reply.id IS NULL THEN NULL ELSE jsonb_build_object(
                'id', reply.id,
                'content', CASE WHEN reply.deleted_at IS NOT NULL THEN NULL ELSE reply.content END,
                'deleted_at', reply.deleted_at,
                'user', CASE WHEN reply_author.id IS NULL THEN NULL ELSE jsonb_build_object(
                  'id', reply_author.id, 'username', reply_author.username,
                  'display_name', reply_author.display_name
                ) END
              ) END AS reply_to,
              COALESCE((SELECT jsonb_agg(jsonb_build_object(
                'id', reaction.id, 'emoji', reaction.emoji, 'user_id', reaction.user_id
              ) ORDER BY reaction.created_at ASC)
              FROM public.scan_message_reactions reaction
              WHERE reaction.message_id = message.id), '[]'::jsonb) AS reactions
             FROM public.scan_messages message
             LEFT JOIN public.members author ON author.id = message.user_id
             LEFT JOIN public.scan_messages reply ON reply.id = message.reply_to_id
             LEFT JOIN public.members reply_author ON reply_author.id = reply.user_id
             WHERE message.scan_id = $1 AND message.channel_id = $2 AND message.created_at > $3
             ORDER BY message.created_at ASC LIMIT 25)
          `, [scanId, target.channel_id, target.created_at], sessionEnv);
          const byId = new Map<string, any>();
          for (const row of [...contextRes.rows, ...mergedMessages]) {
            byId.set(String(row.id), row);
          }
          mergedMessages = Array.from(byId.values()).sort(
            (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
          );
        }
      }

      const visibleMessages = mergedMessages.map(sanitizeChatMessage);

      return json(
        {
          categories: visibleCategories,
          channels: visibleChannels,
          messages: visibleMessages,
          channelReadStates: readStatesResult.rows
        },
        { headers: { 'Cache-Control': 'private, no-store' } }
      );
    }, 3);
  } catch (error) {
    logChatFailure('snapshot', error);
    return json({ error: 'O chat está temporariamente indisponível. Tente novamente.' }, { status: 503 });
  }
};
