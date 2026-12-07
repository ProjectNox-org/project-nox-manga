import { executePostgresSql } from '$lib/server/postgres';
import { createScanNotification, syncScanMessageNotificationPreviews } from './scan-notifications';
import { isScanLeaderRole, resolveEffectiveChannelPermissions } from './scan-chat-admin';

export interface StructuredScanMention {
  type: 'user' | 'position' | 'all' | 'USER' | 'ROLE' | 'ALL';
  id?: string;
  target_user_id?: string;
  target_role_id?: string;
  label: string;
}

export interface DispatchScanMentionsParams {
  locals?: any;
  text: string;
  messageId?: string | null;
  scanId: string;
  scanName?: string | null;
  channelId?: string | null;
  channelName?: string | null;
  authorId: string;
  title?: string;
  deepLink: string;
  contextType: 'CHAT' | 'CHAPTER_CHAT' | 'MURAL' | 'COMMENT';
  mentionsData?: StructuredScanMention[] | null;
  excludeUserIds?: string[];
  dedupeId?: string;
  isEdit?: boolean;
  skipEmail?: boolean;
  platform?: any;
}

function extractMentions(text: string): string[] {
  const matches = text.match(/(^|[^a-zA-Z0-9_])@([a-zA-Z0-9_À-ÿ-]+)/g) || [];
  return Array.from(new Set(matches.map((m: string) => m.slice(m.indexOf('@') + 1).trim().toLowerCase()).filter(Boolean)));
}

export async function dispatchScanMentions(params: DispatchScanMentionsParams) {
  const platformEnv = params.platform?.env;
  const targets = new Map<string, { username: string; mentionType: 'USER' | 'ROLE' | 'ALL'; roleId?: string | null }>();
  const persisted: Array<Record<string, string | null>> = [];

  const author = await executePostgresSql<{ display_name: string | null; username: string | null }>(
    'SELECT display_name, username FROM public.members WHERE id = $1 LIMIT 1',
    [params.authorId],
    platformEnv
  );
  const authorName = author.rows[0]?.display_name || author.rows[0]?.username || 'Alguém';

  for (const item of params.mentionsData || []) {
    const type = String(item.type).toUpperCase();
    const id = item.target_user_id || item.target_role_id || item.id;
    if (!id) continue;
    if (type === 'USER') {
      targets.set(id, { username: item.label.replace(/^@/, ''), mentionType: 'USER' });
      if (params.messageId) persisted.push({ message_id: params.messageId, mention_type: 'USER', target_user_id: id, target_role_id: null, mention_text: item.label });
    } else if (type === 'POSITION' || type === 'ROLE') {
      const members = await executePostgresSql<{ user_id: string }>(
        `SELECT user_id FROM public.scan_member_positions WHERE scan_id=$1 AND position_id=$2`,
        [params.scanId, id],
        platformEnv
      );
      for (const member of members.rows) {
        const previous = targets.get(member.user_id);
        if (!previous || previous.mentionType !== 'USER') targets.set(member.user_id, { username: item.label.replace(/^@/, ''), mentionType: 'ROLE', roleId: id });
      }
      if (params.messageId) persisted.push({ message_id: params.messageId, mention_type: 'ROLE', target_user_id: null, target_role_id: id, mention_text: item.label });
    } else if (type === 'ALL') {
      const members = await executePostgresSql<{ user_id: string }>(
        'SELECT user_id FROM public.scan_members WHERE scan_id=$1 AND COALESCE(hidden_by_admin,false)=false',
        [params.scanId],
        platformEnv
      );
      for (const member of members.rows) if (!targets.has(member.user_id)) targets.set(member.user_id, { username: 'todos', mentionType: 'ALL' });
      if (params.messageId) persisted.push({ message_id: params.messageId, mention_type: 'ALL', target_user_id: null, target_role_id: null, mention_text: '@todos' });
    }
  }

  const rawTags = extractMentions(params.text);
  if (rawTags.length) {
    const resolved = await executePostgresSql<{ user_id: string; username: string; role_id: string | null; mention_type: string; label: string }>(
      `SELECT DISTINCT m.id AS user_id, m.username,
         smp.position_id AS role_id,
         CASE WHEN lower(COALESCE(sp.name,'')) = ANY($2::text[]) THEN 'ROLE' ELSE 'USER' END AS mention_type,
         CASE WHEN lower(COALESCE(sp.name,'')) = ANY($2::text[]) THEN sp.name ELSE m.username END AS label
       FROM public.scan_members sm
       JOIN public.members m ON m.id = sm.user_id
       LEFT JOIN public.scan_member_positions smp ON smp.scan_id=sm.scan_id AND smp.user_id=sm.user_id
       LEFT JOIN public.scan_positions sp ON sp.id=smp.position_id
       WHERE sm.scan_id=$1 AND COALESCE(sm.hidden_by_admin,false)=false
         AND (lower(m.username)=ANY($2::text[]) OR lower(COALESCE(m.display_name,''))=ANY($2::text[]) OR lower(COALESCE(sp.name,''))=ANY($2::text[]))`,
      [params.scanId, rawTags],
      platformEnv
    );
    for (const row of resolved.rows) {
      const existing = targets.get(row.user_id);
      const kind = row.mention_type === 'ROLE' ? 'ROLE' : 'USER';
      if (!existing || (kind === 'USER' && existing.mentionType !== 'USER')) targets.set(row.user_id, { username: row.label, mentionType: kind, roleId: row.role_id });
      if (params.messageId && !persisted.some((entry) => entry.target_user_id === row.user_id && entry.mention_type === kind)) {
        persisted.push({ message_id: params.messageId, mention_type: kind, target_user_id: kind === 'USER' ? row.user_id : null, target_role_id: kind === 'ROLE' ? row.role_id : null, mention_text: `@${row.label}` });
      }
    }
  }

  if (targets.size) {
    // Segurança: apenas membros ativos e não ocultos da Scan podem receber menções ou conteúdo do chat privado.
    const activeMembers = await executePostgresSql<{ user_id: string }>(
      `SELECT user_id FROM public.scan_members
       WHERE scan_id = $1 AND user_id = ANY($2::uuid[]) AND COALESCE(hidden_by_admin, false) = false`,
      [params.scanId, Array.from(targets.keys())],
      platformEnv
    );
    const activeIds = new Set(activeMembers.rows.map((row: { user_id: string }) => row.user_id));
    for (const userId of targets.keys()) {
      if (!activeIds.has(userId)) targets.delete(userId);
    }
  }

  let resolvedChannelName = params.channelName?.trim() || null;
  if (params.channelId && targets.size) {
    const channel = await executePostgresSql<{
      is_private: boolean;
      allowed_roles?: string[] | null;
      allowed_position_ids?: string[] | null;
      allowed_user_ids?: string[] | null;
      denied_user_ids?: string[] | null;
      inherit_category_permissions?: boolean | null;
      category_id?: string | null;
      name?: string | null;
    }>(
      'SELECT is_private, allowed_roles, allowed_position_ids, allowed_user_ids, denied_user_ids, inherit_category_permissions, category_id, name FROM public.scan_channels WHERE id=$1 AND scan_id=$2 LIMIT 1',
      [params.channelId, params.scanId],
      platformEnv
    );
    const chRow = channel.rows[0] || null;
    if (!resolvedChannelName && chRow?.name) {
      resolvedChannelName = String(chRow.name).trim() || null;
    }
    let catRow: any = null;
    if (chRow && chRow.inherit_category_permissions !== false && chRow.category_id) {
      const catRes = await executePostgresSql<any>(
        'SELECT * FROM public.scan_chat_categories WHERE id=$1 AND scan_id=$2 LIMIT 1',
        [chRow.category_id, params.scanId],
        platformEnv
      ).catch(() => ({ rows: [] as any[] }));
      catRow = catRes.rows[0] || null;
    }
    const effective = chRow ? resolveEffectiveChannelPermissions(chRow, catRow) : null;
    if (effective?.is_private) {
      const rawRoles = effective.allowed_roles;
      const allowedRoles = Array.isArray(rawRoles) && rawRoles.length > 0
        ? Array.from(new Set([...rawRoles.map((r: unknown) => String(r).toUpperCase()), 'OWNER', 'ADMIN', 'MANAGER']))
        : ['OWNER', 'ADMIN', 'MANAGER'];
      const allowedPositionIds = (effective.allowed_position_ids || []).filter((id) => /^[0-9a-f-]{36}$/i.test(id));
      const allowedUserIds = (effective.allowed_user_ids || []).filter((id) => /^[0-9a-f-]{36}$/i.test(id));
      const deniedUserIds = (effective.denied_user_ids || []).filter((id) => /^[0-9a-f-]{36}$/i.test(id));
      const allowed = await executePostgresSql<{ user_id: string }>(
        `SELECT DISTINCT sm.user_id
         FROM public.scan_members sm
         LEFT JOIN public.scan_member_positions smp
           ON smp.scan_id = sm.scan_id AND smp.user_id = sm.user_id AND COALESCE(smp.hidden_by_admin, false) = false
         WHERE sm.scan_id = $1
           AND sm.user_id = ANY($2::uuid[])
           AND COALESCE(sm.hidden_by_admin, false) = false
           AND (
             sm.role IN ('OWNER', 'ADMIN', 'MANAGER')
             OR (
               NOT (sm.user_id = ANY($6::uuid[]))
               AND (
                 sm.role = ANY($3::text[])
                 OR (cardinality($4::uuid[]) > 0 AND smp.position_id = ANY($4::uuid[]))
                 OR (cardinality($5::uuid[]) > 0 AND sm.user_id = ANY($5::uuid[]))
               )
             )
           )`,
        [params.scanId, Array.from(targets.keys()), allowedRoles, allowedPositionIds, allowedUserIds, deniedUserIds],
        platformEnv
      );
      const allowedIds = new Set(allowed.rows.map((row: { user_id: string }) => row.user_id));
      for (const userId of targets.keys()) if (!allowedIds.has(userId)) targets.delete(userId);
    } else if (effective && (effective.denied_user_ids?.length || 0) > 0) {
      const deniedSet = new Set(effective.denied_user_ids);
      const candidateDenied = Array.from(targets.keys()).filter((uid) => deniedSet.has(uid));
      if (candidateDenied.length > 0) {
        const deniedRoles = await executePostgresSql<{ user_id: string; role: string }>(
          `SELECT user_id, role FROM public.scan_members WHERE scan_id = $1 AND user_id = ANY($2::uuid[])`,
          [params.scanId, candidateDenied],
          platformEnv
        ).catch(() => ({ rows: [] as Array<{ user_id: string; role: string }> }));
        const roleById = new Map(deniedRoles.rows.map((r) => [String(r.user_id), String(r.role)]));
        for (const uid of candidateDenied) {
          if (!isScanLeaderRole(roleById.get(uid))) targets.delete(uid);
        }
      }
    }
  }

  let resolvedScanName = params.scanName?.trim() || null;
  if (!resolvedScanName && targets.size && (params.contextType === 'CHAT' || params.contextType === 'CHAPTER_CHAT' || params.contextType === 'MURAL')) {
    try {
      const scanRes = await executePostgresSql<{ name: string | null }>(
        'SELECT name FROM public.scans WHERE id=$1 LIMIT 1',
        [params.scanId],
        platformEnv
      );
      resolvedScanName = scanRes.rows[0]?.name?.trim() || null;
    } catch {
      resolvedScanName = null;
    }
  }

  if (params.messageId && params.isEdit) {
    await executePostgresSql(
      'DELETE FROM public.scan_message_mentions_ysql WHERE message_id = $1',
      [params.messageId],
      platformEnv
    ).catch(() => {});
  }

  if (params.messageId && persisted.length) {
    await executePostgresSql(
      `INSERT INTO public.scan_message_mentions_ysql(message_id, mention_type, target_user_id, target_role_id, mention_text)
       SELECT message_id::uuid, mention_type, target_user_id::uuid, target_role_id::uuid, mention_text
       FROM jsonb_to_recordset($1::jsonb) AS row(message_id text, mention_type text, target_user_id text, target_role_id text, mention_text text)`,
      [JSON.stringify(persisted)],
      platformEnv
    );
    const mentions = Array.from(targets.entries()).map(([userId, target]) => ({ type: target.mentionType, user_id: userId, role_id: target.roleId || null, label: `@${target.username}` }));
    await executePostgresSql('UPDATE public.scan_messages SET mentions=$2::jsonb, updated_at=now() WHERE id=$1 AND scan_id=$3', [params.messageId, JSON.stringify(mentions), params.scanId], platformEnv);
  } else if (params.messageId && params.isEdit) {
    await executePostgresSql(
      "UPDATE public.scan_messages SET mentions='[]'::jsonb, updated_at=now() WHERE id=$1 AND scan_id=$2",
      [params.messageId, params.scanId],
      platformEnv
    ).catch(() => {});
  }

  const excluded = new Set(params.excludeUserIds || []);
  const snippet = params.text.length > 200 ? `${params.text.slice(0, 200)}...` : params.text;

  if (params.isEdit && params.messageId) {
    await syncScanMessageNotificationPreviews({
      scanId: params.scanId,
      messageId: params.messageId,
      channelId: params.channelId,
      body: snippet,
      platform: params.platform
    }).catch((err) => {
      console.error('Error syncing edited chat notification previews:', err);
    });
  }

  const chatContext = [resolvedScanName || 'Scan', resolvedChannelName ? `#${resolvedChannelName}` : null].filter(Boolean).join(' • ');
  const notifiedUserIds: string[] = [];
  for (const [userId, target] of targets) {
    // Não notificar o autor nem duplicar para quem já recebeu resposta direta na mesma mensagem.
    if (userId === params.authorId || excluded.has(userId)) continue;

    const type = target.mentionType === 'ROLE' ? 'ROLE_MENTION' : 'MENTION';
    const isInternalChat = params.contextType === 'CHAT' || params.contextType === 'CHAPTER_CHAT';
    const isInternalMural = params.contextType === 'MURAL';
    const title = target.mentionType === 'ROLE'
      ? `Você foi mencionado pelo cargo @${target.username}`
      : (params.title || `${authorName} mencionou você no ${isInternalMural ? 'Mural da Scan' : params.contextType === 'CHAPTER_CHAT' ? 'chat do capítulo' : params.contextType === 'COMMENT' ? 'comentário' : 'Chat'}`);
    // E-mail habilitado para menções (@usuário ou @cargo) nos chats INTERNOS e mural INTERNO da Scan (nunca em edições).
    const shouldSendEmail =
      !params.isEdit &&
      !params.skipEmail &&
      (isInternalChat || isInternalMural) &&
      (target.mentionType === 'USER' || target.mentionType === 'ROLE');
    const result = await createScanNotification({
      recipientUserId: userId,
      actorUserId: params.authorId,
      type,
      title,
      body: snippet,
      deepLink: params.deepLink,
      scanId: params.scanId,
      context: isInternalChat || isInternalMural ? chatContext : undefined,
      meta: isInternalChat || isInternalMural
        ? {
            Scan: resolvedScanName || 'Equipe da Scan',
            Canal: isInternalMural
              ? 'Mural Interno da Scan'
              : params.contextType === 'CHAPTER_CHAT'
                ? 'Chat do Capítulo'
                : (resolvedChannelName ? `#${resolvedChannelName}` : 'Chat interno'),
            'Mencionado por': authorName
          }
        : undefined,
      entityType: params.channelId ? 'CHANNEL' : isInternalMural ? 'SCAN_MURAL' : undefined,
      entityId: params.channelId || undefined,
      metadata: params.channelId ? { channelId: params.channelId } : null,
      priority: 'NORMAL',
      dedupeKey: `mention:${userId}:${params.dedupeId || params.messageId || params.deepLink}`,
      eventCategory: isInternalMural ? 'MURAL' : isInternalChat ? 'CHAT' : 'OPERATIONAL',
      skipEmail: !shouldSendEmail,
      platform: params.platform
    });
    if (result.notificationId) notifiedUserIds.push(userId);
  }
  return { count: notifiedUserIds.length, notifiedUserIds };
}
