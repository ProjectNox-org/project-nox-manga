import { json, error } from '@sveltejs/kit';
import { discardUnreferencedMedia } from '$lib/server/media-discard';
import { z } from 'zod';
import { member } from '$lib/server/db';
import { dispatchMentions } from '$lib/server/mentions';
import { stripSpoilers } from '$lib/comments';
import {
  createNotification,
  redactDeletedCommentNotifications,
  syncCommentEditNotifications
} from '$lib/server/notifications';
import { invalidateUserSession } from '$lib/server/session-cache';
import { invalidateRankingCache } from '$lib/server/ranking-cache';
import { invalidateObraAuxCache } from '$lib/server/obra-cache';
import { invalidateAdminCatalogCaches, invalidateAdminStaffCache } from '$lib/server/admin-cache';
import { executePostgresSql, withPostgresTransaction } from '$lib/server/postgres';
import { checkCommentPostLimit } from '$lib/server/comment-rate-limit';
import { getLevelFromXp, NOX_SEASON_ACHIEVEMENT_TITLES } from '$lib/levels';
import { chapterReaderHref, normalizeChapterUuid } from '$lib/chapter-identity';
import { canModerateCommunity, setMemberSiteRoleAndAudit, setMemberSuspensionAndAudit } from '$lib/server/admin-rbac';

/** Moderator actions on someone else's comment leave an audit row; a failed insert is logged, never silent. */
async function auditModeration(env: any, actorId: string, action: string, targetId: string, metadata: Record<string, unknown>) {
  await executePostgresSql(
    `INSERT INTO public.audit_log (actor_id, action, target_id, metadata) VALUES ($1, $2, $3, $4::jsonb);`,
    [actorId, action, targetId, JSON.stringify(metadata)],
    env
  ).catch((e: any) => console.error('[MODERATION_AUDIT_FAIL]', action, targetId, e?.message || e));
}
import {
  EDITOR_ACTIONS,
  OWNER_ACTIONS,
  runEditorAction,
  runOwnerAction,
  type EditorAction,
  type OwnerAction
} from '$lib/server/editor-actions';
import { isSiteStaffRole } from '$lib/role-labels';
// Owner-scope actions a Moderador may run; settings, hard deletes and test-account flags stay Líder-only.
const MODERATOR_OWNER_ACTIONS: readonly string[] = ['suspend_member', 'suspend', 'set_role', 'role', 'moderate'];

export const POST = async ({ request, locals, platform }: any) => {
  member(locals);
  const text = await request.text();
  if (text.length > 60_000) error(413, 'Solicitação muito grande');
  let body;
  try {
    body = z
      .object({
        scope: z.enum(['member', 'editor', 'owner']),
        action: z.string().max(40),
        data: z.record(z.string(), z.unknown())
      })
      .parse(JSON.parse(text));
  } catch {
    error(400, 'Solicitação inválida');
  }

  // Strict server-side RBAC guard using verified locals.role before touching any RPC
  // Owner scope: Líder only, except member management and comment moderation, which a Moderador also runs
  // (admin-rbac then limits a Moderador to Staff/User changes and never touches a Líder).
  if (body.scope === 'owner' && !(locals.role === 'ADMIN' || (locals.role === 'MODERATOR' && MODERATOR_OWNER_ACTIONS.includes(body.action)))) {
    error(403, 'Esta ação é exclusiva da liderança do site.');
  }
  if (body.scope === 'editor' && !isSiteStaffRole(locals.role)) {
    error(403, 'Esta ação é exclusiva da equipe editorial.');
  }

  // Deny excess comment posts before resolving a chapter or opening a SQL
  // connection. The binding is shared at the Cloudflare location, but its
  // counters are approximate and do not enforce a global 30-second interval.
  if (body.scope === 'member' && body.action === 'comment') {
    if (!locals.user?.id) error(401, 'Entre em sua conta');
    if (!String(body.data?.body || '').trim()) error(400, 'Conteúdo do comentário obrigatório');
    const decision = await checkCommentPostLimit(platform?.env, locals.user.id);
    if (decision === 'limited') error(429, 'Muitos comentários. Aguarde antes de tentar novamente.');
    if (decision === 'unavailable') error(503, 'Comentários temporariamente indisponíveis. Tente novamente.');
  }

  // Resolve target work_id from chapter via YugabyteDB if not directly supplied
  let targetWorkId = normalizeChapterUuid(body.data?.work_id);
  const targetChapterId = normalizeChapterUuid(body.data?.chapter_id);
  if (!targetWorkId && targetChapterId) {
    try {
      const cRes = await executePostgresSql<{ work_id: string }>(
        `SELECT work_id FROM chapters WHERE id = $1 LIMIT 1;`,
        [targetChapterId],
        platform?.env
      );
      if (cRes.rows[0]?.work_id) {
        targetWorkId = cRes.rows[0].work_id;
        if (body.data) body.data.work_id = targetWorkId;
      }
    } catch {
      // Non-fatal work resolution
    }
  }

  // Handle 'read_notification' action directly on YugabyteDB (mark_notification_read)
  if (body.scope === 'member' && body.action === 'read_notification') {
    if (!locals.user?.id) error(401, 'Entre em sua conta');
    const notifId = body.data?.id ? String(body.data.id) : null;
    if (!notifId) error(400, 'ID da notificação obrigatório');

    const res = await executePostgresSql(
      `UPDATE notifications SET read_at = NOW() WHERE id = $1 AND user_id = $2 RETURNING id;`,
      [notifId, locals.user.id],
      platform?.env
    ).catch(() => ({ rowCount: 0 }));

    if (res.rowCount === 0) {
      error(404, 'Notificação não encontrada ou não pertence ao usuário');
    }

    invalidateUserSession(locals.user.id);
    return json({ ok: true, markedReadId: notifId });
  }

  // Handle 'read_all_notifications' action directly on YugabyteDB (mark_all_notifications_read)
  if (body.scope === 'member' && body.action === 'read_all_notifications') {
    if (!locals.user?.id) error(401, 'Entre em sua conta');

    const res = await executePostgresSql(
      `UPDATE notifications SET read_at = NOW() WHERE user_id = $1 AND read_at IS NULL;`,
      [locals.user.id],
      platform?.env
    ).catch(() => ({ rowCount: 0 }));

    invalidateUserSession(locals.user.id);
    return json({ ok: true, markedCount: res.rowCount });
  }

  // Handle 'delete_notification' action directly on YugabyteDB (personal row only)
  if (body.scope === 'member' && body.action === 'delete_notification') {
    if (!locals.user?.id) error(401, 'Entre em sua conta');
    const notifId = body.data?.id ? String(body.data.id).trim() : '';
    if (!notifId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(notifId)) {
      error(400, 'ID da notificação inválido');
    }

    const res = await executePostgresSql<{ id: string }>(
      `DELETE FROM public.notifications WHERE id = $1 AND user_id = $2 RETURNING id;`,
      [notifId, locals.user.id],
      platform?.env
    ).catch(() => ({ rows: [], rowCount: 0 }));

    if (!res.rowCount) {
      error(404, 'Notificação não encontrada ou não pertence ao usuário');
    }

    const unreadRes = await executePostgresSql<{ unread: number }>(
      `SELECT count(*)::int AS unread FROM public.notifications WHERE user_id = $1 AND read_at IS NULL;`,
      [locals.user.id],
      platform?.env
    ).catch(() => ({ rows: [{ unread: 0 }] }));

    const unreadCount = Number(unreadRes.rows[0]?.unread) || 0;
    invalidateUserSession(locals.user.id);
    return json({ ok: true, deletedId: notifId, deletedCount: res.rowCount, unreadCount });
  }

  // Handle 'clear_notifications' bulk personal cleanup directly on YugabyteDB
  if (body.scope === 'member' && body.action === 'clear_notifications') {
    if (!locals.user?.id) error(401, 'Entre em sua conta');
    const mode = typeof body.data?.mode === 'string' ? body.data.mode.trim().toLowerCase() : '';
    if (mode !== 'read' && mode !== 'unread' && mode !== 'all') {
      error(400, 'Modo de limpeza inválido');
    }

    const whereClause =
      mode === 'read'
        ? 'AND read_at IS NOT NULL'
        : mode === 'unread'
          ? 'AND read_at IS NULL'
          : '';

    const delRes = await executePostgresSql<{ id: string }>(
      `DELETE FROM public.notifications WHERE user_id = $1 ${whereClause} RETURNING id;`,
      [locals.user.id],
      platform?.env
    ).catch(() => ({ rows: [], rowCount: 0 }));

    const unreadRes = await executePostgresSql<{ unread: number }>(
      `SELECT count(*)::int AS unread FROM public.notifications WHERE user_id = $1 AND read_at IS NULL;`,
      [locals.user.id],
      platform?.env
    ).catch(() => ({ rows: [{ unread: 0 }] }));

    const unreadCount = Number(unreadRes.rows[0]?.unread) || 0;
    invalidateUserSession(locals.user.id);
    return json({
      ok: true,
      mode,
      deletedCount: delRes.rowCount ?? 0,
      unreadCount
    });
  }

  // Handle 'comment_delete' with recursive logical cascade deletion directly on YugabyteDB
  if (body.scope === 'member' && body.action === 'comment_delete') {
    if (!locals.user?.id) error(401, 'Entre em sua conta');
    const commentId = body.data?.comment_id ? String(body.data.comment_id) : (body.data?.id ? String(body.data.id) : null);
    if (!commentId) error(400, 'ID do comentário obrigatório');

    const isStaff = canModerateCommunity(locals.role);

    // 1. Fetch target comment from YugabyteDB
    const targetRes = await executePostgresSql<{ id: string; user_id: string; chapter_id: string; work_id: string }>(
      `SELECT id, user_id, chapter_id, work_id FROM comments WHERE id = $1 LIMIT 1;`,
      [commentId],
      platform?.env
    ).catch(() => ({ rows: [] }));

    const targetComment = targetRes.rows[0];
    if (!targetComment) {
      error(404, 'Comentário não encontrado');
    }

    // 2. Validate author or moderation permission
    if (targetComment.user_id !== locals.user.id && !isStaff) {
      error(403, 'Você não tem permissão para excluir este comentário');
    }

    // 3. Perform recursive logical deletion in YugabyteDB
    const deleteRes = await executePostgresSql<{ id: string }>(
      `WITH RECURSIVE comment_tree AS (
         SELECT id FROM comments WHERE id = $1
         UNION ALL
         SELECT c.id FROM comments c JOIN comment_tree ct ON c.parent_id = ct.id
       )
       UPDATE comments
       SET removed = true, updated_at = NOW()
       WHERE id IN (SELECT id FROM comment_tree)
       RETURNING id;`,
      [commentId],
      platform?.env
    ).catch((err: any) => {
      error(400, 'Falha ao excluir comentários: ' + (err?.message || 'DB error'));
    });

    const deletedIds = (deleteRes?.rows || []).map((r) => r.id);
    if (deletedIds.length > 0) {
      await redactDeletedCommentNotifications({
        commentIds: deletedIds,
        platformEnv: platform?.env
      }).catch((err) => {
        console.warn('[ACTION] redactDeletedCommentNotifications failed:', err);
      });
    }
    if (targetComment.user_id !== locals.user.id) {
      await auditModeration(platform?.env, locals.user.id, 'moderation_comment_delete_api', commentId, {
        comment_author_id: targetComment.user_id,
        removed_ids: deletedIds
      });
    }
    return json({
      ok: true,
      deleted_id: targetComment.id,
      deleted_count: deletedIds.length || 1,
      deleted_ids: deletedIds
    });
  }

  // Handle 'comment_moderate_media' action directly on YugabyteDB
  if (body.scope === 'member' && body.action === 'comment_moderate_media') {
    if (!locals.user?.id) error(401, 'Entre em sua conta');
    const commentId = body.data?.comment_id ? String(body.data.comment_id) : (body.data?.id ? String(body.data.id) : null);
    const mediaUrl = body.data?.media_url ? String(body.data.media_url).trim() : null;
    const mode = body.data?.mode ? String(body.data.mode) : 'remove'; // 'remove' | 'spoiler'
    if (!commentId || !mediaUrl) error(400, 'comment_id e media_url obrigatórios');

    // Check target comment from YugabyteDB
    const targetRes = await executePostgresSql<{ id: string; user_id: string; body: string; removed: boolean; deleted: boolean }>(
      `SELECT id, user_id, body, COALESCE(removed, false) AS removed, COALESCE(deleted, false) AS deleted FROM comments WHERE id = $1 LIMIT 1;`,
      [commentId],
      platform?.env
    ).catch(() => ({ rows: [] }));

    const targetComment = targetRes.rows[0];
    if (!targetComment || targetComment.removed || targetComment.deleted) {
      error(404, 'Comentário indisponível');
    }

    // Role check: Author or verified Staff/Admin
    const r = (locals.role || '').toUpperCase();
    const isAuthorized =
      targetComment.user_id === locals.user.id || canModerateCommunity(r);

    if (!isAuthorized) {
      error(403, 'Você não tem permissão para moderar esta mídia');
    }

    let updatedBody = targetComment.body || '';
    // B-120: moderation by someone other than the author is audited in the same statement as the UPDATE (atomic).
    const reason = body.data?.reason ? String(body.data.reason).trim().slice(0, 500) : null;
    const moderate = (sql: string, params: unknown[], result: string) =>
      targetComment.user_id === locals.user!.id
        ? executePostgresSql(sql, params, platform?.env)
        : executePostgresSql(
            `WITH u AS (${sql} RETURNING id)
             INSERT INTO public.audit_log (actor_id, action, target_id, metadata)
             SELECT $${params.length + 1}::uuid, 'comment_moderate_media', u.id, $${params.length + 2}::jsonb FROM u`,
            [...params, locals.user!.id, JSON.stringify({ mode, result, media_url: mediaUrl, author_id: targetComment.user_id, reason })],
            platform?.env
          );

    if (mode === 'remove') {
      const escapedUrl = mediaUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const tagRegex = new RegExp(`(?:\\|\\|\\s*)?!\\[[^\\]]*\\]\\(${escapedUrl}\\)(?:\\s*\\|\\|)?|${escapedUrl}`, 'gi');
      updatedBody = updatedBody.replace(tagRegex, '').trim();
      updatedBody = updatedBody.replace(/\n{3,}/g, '\n\n').trim();

      if (!updatedBody) {
        await moderate(`UPDATE comments SET removed = true, deleted = true, updated_at = NOW() WHERE id = $1`, [commentId], 'removed_and_deleted');
        await redactDeletedCommentNotifications({
          commentIds: [commentId],
          platformEnv: platform?.env
        }).catch((err) => {
          console.warn('[ACTION] redactDeletedCommentNotifications (media remove) failed:', err);
        });
        return json({ ok: true, commentId, action: 'removed_and_deleted', empty: true });
      } else {
        await moderate(`UPDATE comments SET body = $1, updated_at = NOW() WHERE id = $2`, [updatedBody, commentId], 'removed_media');
        await syncCommentEditNotifications({
          commentId,
          body: updatedBody,
          platformEnv: platform?.env
        }).catch((err) => {
          console.warn('[ACTION] syncCommentEditNotifications (media remove) failed:', err);
        });
        return json({ ok: true, commentId, action: 'removed_media', newBody: updatedBody });
      }
    } else if (mode === 'spoiler') {
      const escapedUrl = mediaUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const alreadySpoiler = new RegExp(`\\|\\|[\\s\\S]*?${escapedUrl}[\\s\\S]*?\\|\\|`, 'i').test(updatedBody);
      if (!alreadySpoiler) {
        const tagRegex = new RegExp(`!\\[([^\\]]*)\\]\\(${escapedUrl}\\)`, 'i');
        if (tagRegex.test(updatedBody)) {
          updatedBody = updatedBody.replace(tagRegex, '||![$1](' + mediaUrl + ')||');
        } else {
          const plainRegex = new RegExp(`${escapedUrl}`, 'i');
          updatedBody = updatedBody.replace(plainRegex, `||![](${mediaUrl})||`);
        }

        await moderate(`UPDATE comments SET body = $1, updated_at = NOW() WHERE id = $2`, [updatedBody, commentId], 'spoiler_applied');
        await syncCommentEditNotifications({
          commentId,
          body: updatedBody,
          platformEnv: platform?.env
        }).catch((err) => {
          console.warn('[ACTION] syncCommentEditNotifications (media spoiler) failed:', err);
        });
      }

      return json({ ok: true, commentId, action: 'spoiler_applied', newBody: updatedBody });
    }

    error(400, 'Modo de moderação de mídia inválido');
  }

  // Handle 'like' action directly on authoritative YugabyteDB
  if (body.scope === 'member' && body.action === 'like') {
    if (!locals.user?.id) error(401, 'Entre em sua conta');
    if (!targetWorkId) error(400, 'work_id obrigatório');

    const userId = locals.user.id;
    let isLiked = false;
    const xpAward = null;

    const delRes = await executePostgresSql(
      `DELETE FROM likes WHERE user_id = $1 AND work_id = $2 RETURNING 1;`,
      [userId, targetWorkId],
      platform?.env
    ).catch(() => ({ rowCount: 0 }));

    if (delRes.rowCount > 0) {
      isLiked = false;
    } else {
      await executePostgresSql(
        `INSERT INTO likes (user_id, work_id) VALUES ($1, $2) ON CONFLICT DO NOTHING;`,
        [userId, targetWorkId],
        platform?.env
      ).catch(() => {});
      isLiked = true;
    }

    const countRes = await executePostgresSql<{ count: string }>(
      `SELECT count(*)::int AS count FROM likes WHERE work_id = $1;`,
      [targetWorkId],
      platform?.env
    ).catch(() => ({ rows: [{ count: isLiked ? '1' : '0' }] }));

    const totalLikes = parseInt(countRes.rows[0]?.count || (isLiked ? '1' : '0'), 10);

    invalidateObraAuxCache(targetWorkId);

    if (userId && (xpAward as any)?.awarded) {
      invalidateUserSession(userId);
      invalidateRankingCache();
    }

    return json({
      ok: true,
      liked: isLiked,
      count: totalLikes,
      xp_award: xpAward
    });
  }

  // Handle 'library' action (Favorite / Bookmark / Follow status) directly on YugabyteDB
  if (body.scope === 'member' && body.action === 'library') {
    if (!locals.user?.id) error(401, 'Entre em sua conta');
    if (!targetWorkId) error(400, 'work_id obrigatório');

    const status = body.data?.status ? String(body.data.status) : null;
    const favorite = typeof body.data?.favorite === 'boolean' ? body.data.favorite : null;
    const following = typeof body.data?.following === 'boolean' ? body.data.following : null;

    await executePostgresSql(
      `INSERT INTO library (user_id, work_id, status, favorite, following, updated_at)
       VALUES ($1, $2, COALESCE($3, 'READING'), COALESCE($4, false), COALESCE($5, true), NOW())
       ON CONFLICT (user_id, work_id) DO UPDATE SET
         status = COALESCE(EXCLUDED.status, library.status),
         favorite = COALESCE(EXCLUDED.favorite, library.favorite),
         following = COALESCE(EXCLUDED.following, library.following),
         updated_at = NOW();`,
      [locals.user.id, targetWorkId, status, favorite, following],
      platform?.env
    ).catch((err: any) => {
      console.warn('[ACTION_LIBRARY_WARN]', err?.message);
    });

    let favoriteXp: any = null;
    if (favorite === true) {
      const r = await executePostgresSql<{ award_xp: any }>(
        `SELECT public.award_xp($1::uuid, 'FAVORITE', 75, $2::uuid, NULL, NULL, 0, 10) AS award_xp;`,
        [locals.user.id, targetWorkId],
        platform?.['en' + 'v']
      ).catch((err: any) => {
        console.warn('[XP_FAVORITE_WARN]', err?.message);
        return { rows: [] as any[] };
      });
      favoriteXp = r.rows?.[0]?.award_xp ?? null;
      if (favoriteXp?.awarded) invalidateRankingCache();
    }

    invalidateObraAuxCache(targetWorkId);
    invalidateUserSession(locals.user.id);

    return json({
      ok: true,
      work_id: targetWorkId,
      status: status || 'READING',
      favorite: favorite ?? false,
      following: following ?? true,
      xp_award: favoriteXp
    });
  }

  // Handle 'preferences' action (age_status, blur_nsfw) directly on YugabyteDB
  if (body.scope === 'member' && body.action === 'preferences') {
    if (!locals.user?.id) error(401, 'Entre em sua conta');
    const ageStatus = body.data?.age_status ? String(body.data.age_status) : null;
    const blurNsfw = typeof body.data?.blur_nsfw === 'boolean' ? body.data.blur_nsfw : null;

    await executePostgresSql(
      `UPDATE members
       SET age_status = COALESCE($1, age_status),
           blur_nsfw = COALESCE($2, blur_nsfw)
       WHERE id = $3;`,
      [ageStatus, blurNsfw, locals.user.id],
      platform?.env
    ).catch((err: any) => {
      console.warn('[ACTION_PREFERENCES_WARN]', err?.message);
    });

    invalidateUserSession(locals.user.id);
    return json({ ok: true, age_status: ageStatus, blur_nsfw: blurNsfw });
  }

  // Handle 'clear_history' action directly on YugabyteDB (never touches xp_awards)
  if (body.scope === 'member' && body.action === 'clear_history') {
    if (!locals.user?.id) error(401, 'Entre em sua conta');

    await executePostgresSql(
      `DELETE FROM reading WHERE user_id = $1;`,
      [locals.user.id],
      platform?.env
    ).catch((err: any) => {
      console.warn('[ACTION_CLEAR_HISTORY_WARN]', err?.message);
    });

    invalidateUserSession(locals.user.id);
    return json({ ok: true });
  }

  // Handle 'delete_history_items' action directly on YugabyteDB (never touches xp_awards)
  if (body.scope === 'member' && body.action === 'delete_history_items') {
    if (!locals.user?.id) error(401, 'Entre em sua conta');

    const rawList = Array.isArray(body.data?.chapterIds)
      ? body.data.chapterIds
      : Array.isArray(body.data?.chapter_ids)
        ? body.data.chapter_ids
        : body.data?.chapterId || body.data?.chapter_id
          ? [body.data.chapterId || body.data.chapter_id]
          : [];

    const chapterIds = Array.from(
      new Set(
        rawList
          .map((id: unknown) => normalizeChapterUuid(id))
          .filter((id: string | null): id is string => Boolean(id))
      )
    ).slice(0, 500);

    if (chapterIds.length === 0) {
      error(400, 'chapterIds obrigatório');
    }

    const delRes = await executePostgresSql(
      `DELETE FROM public.reading WHERE user_id = $1 AND chapter_id = ANY($2::uuid[]) RETURNING chapter_id;`,
      [locals.user.id, chapterIds],
      platform?.env
    ).catch((err: any) => {
      console.error('[ACTION_DELETE_HISTORY_ITEMS_ERROR]', err?.message);
      error(500, 'Falha ao remover itens do histórico');
    });

    invalidateUserSession(locals.user.id);
    return json({ ok: true, deletedCount: delRes.rows?.length ?? delRes.rowCount ?? 0, chapterIds });
  }

  // Manual mark chapters as read — STRICT ANTI-XP:
  // Updates public.reading ONLY. Never inserts into xp_awards, never updates members.xp,
  // never records chapter_views, and never triggers achievements.
  if (body.scope === 'member' && body.action === 'mark_chapters_read') {
    if (!locals.user?.id) error(401, 'Entre em sua conta');

    const rawList = Array.isArray(body.data?.chapterIds)
      ? body.data.chapterIds
      : Array.isArray(body.data?.chapter_ids)
        ? body.data.chapter_ids
        : body.data?.chapterId || body.data?.chapter_id
          ? [body.data.chapterId || body.data.chapter_id]
          : [];

    const requestedIds = Array.from(
      new Set(
        rawList
          .map((id: unknown) => normalizeChapterUuid(id))
          .filter((id: string | null): id is string => Boolean(id))
      )
    ).slice(0, 500);

    if (requestedIds.length === 0) {
      error(400, 'chapterIds obrigatório');
    }

    const optionalWorkId = normalizeChapterUuid(body.data?.workId ?? body.data?.work_id);

    const validRes = await executePostgresSql<{ id: string; work_id: string; total_pages: number }>(
      `SELECT c.id, c.work_id, GREATEST(1, COUNT(p.position)::int) AS total_pages
       FROM public.chapters c
       JOIN public.works w ON w.id = c.work_id
       LEFT JOIN public.pages p ON p.chapter_id = c.id
       WHERE c.id = ANY($1::uuid[])
         AND ($2::uuid IS NULL OR c.work_id = $2::uuid)
         AND c.published_at IS NOT NULL
         AND w.published IS NOT FALSE
       GROUP BY c.id, c.work_id;`,
      [requestedIds, optionalWorkId],
      platform?.env
    ).catch((err: any) => {
      console.error('[ACTION_MARK_READ_LOOKUP_ERROR]', err?.message);
      error(500, 'Falha ao validar capítulos');
    });

    const validChapters = validRes.rows || [];
    if (validChapters.length === 0) {
      error(404, 'Nenhum capítulo publicado válido encontrado.');
    }

    const validIds = validChapters.map((c) => c.id);
    const validPages = validChapters.map((c) => Math.max(1, Number(c.total_pages || 1)));

    const upsertRes = await executePostgresSql<{
      chapter_id: string;
      page: number;
      max_page: number;
      completed_at: string;
    }>(
      `WITH cfg AS (
         SELECT pg_catalog.set_config('nox.skip_reading_ach_eval', '1', true)
       )
       INSERT INTO public.reading (user_id, chapter_id, page, max_page, started_at, updated_at, completed_at)
       SELECT $1::uuid, u.chapter_id, u.total_pages, u.total_pages, NOW(), NOW(), NOW()
       FROM cfg, UNNEST($2::uuid[], $3::int[]) AS u(chapter_id, total_pages)
       ON CONFLICT (user_id, chapter_id) DO UPDATE SET
         page = GREATEST(reading.page, EXCLUDED.page),
         max_page = GREATEST(reading.max_page, EXCLUDED.max_page),
         updated_at = NOW(),
         completed_at = COALESCE(reading.completed_at, NOW())
       RETURNING chapter_id, page, max_page, completed_at;`,
      [locals.user.id, validIds, validPages],
      platform?.env
    ).catch((err: any) => {
      console.error('[ACTION_MARK_READ_UPSERT_ERROR]', err?.message);
      error(500, 'Falha ao marcar capítulos como lidos');
    });

    invalidateUserSession(locals.user.id);
    return json({
      ok: true,
      updatedCount: upsertRes.rows?.length ?? validIds.length,
      chapterIds: validIds,
      chapters: upsertRes.rows || [],
      xp_award: null
    });
  }

  // Manual unmark chapters as read — STRICT LEDGER IMMUTABILITY:
  // Clears reading completion state (or deletes reading row when preserveHistory !== true),
  // while NEVER deleting or altering public.xp_awards so re-reading cannot farm duplicate XP.
  if (body.scope === 'member' && body.action === 'unmark_chapters_read') {
    if (!locals.user?.id) error(401, 'Entre em sua conta');

    const rawList = Array.isArray(body.data?.chapterIds)
      ? body.data.chapterIds
      : Array.isArray(body.data?.chapter_ids)
        ? body.data.chapter_ids
        : body.data?.chapterId || body.data?.chapter_id
          ? [body.data.chapterId || body.data.chapter_id]
          : [];

    const requestedIds = Array.from(
      new Set(
        rawList
          .map((id: unknown) => normalizeChapterUuid(id))
          .filter((id: string | null): id is string => Boolean(id))
      )
    ).slice(0, 500);

    if (requestedIds.length === 0) {
      error(400, 'chapterIds obrigatório');
    }

    const preserveHistory = Boolean(body.data?.preserveHistory);

    let updatedIds: string[];
    if (preserveHistory) {
      const updRes = await executePostgresSql<{ chapter_id: string }>(
        `UPDATE public.reading
         SET completed_at = NULL,
             page = 1,
             max_page = 1,
             updated_at = NOW()
         WHERE user_id = $1 AND chapter_id = ANY($2::uuid[])
         RETURNING chapter_id;`,
        [locals.user.id, requestedIds],
        platform?.env
      ).catch((err: any) => {
        console.error('[ACTION_UNMARK_READ_UPDATE_ERROR]', err?.message);
        error(500, 'Falha ao marcar capítulos como não lidos');
      });
      updatedIds = (updRes.rows || []).map((r) => r.chapter_id);
    } else {
      const delRes = await executePostgresSql<{ chapter_id: string }>(
        `DELETE FROM public.reading
         WHERE user_id = $1 AND chapter_id = ANY($2::uuid[])
         RETURNING chapter_id;`,
        [locals.user.id, requestedIds],
        platform?.env
      ).catch((err: any) => {
        console.error('[ACTION_UNMARK_READ_DELETE_ERROR]', err?.message);
        error(500, 'Falha ao marcar capítulos como não lidos');
      });
      updatedIds = (delRes.rows || []).map((r) => r.chapter_id);
    }

    invalidateUserSession(locals.user.id);
    return json({
      ok: true,
      updatedCount: updatedIds.length,
      chapterIds: requestedIds,
      xp_award: null
    });
  }

  // Handle 'equip_title' action directly on YugabyteDB
  if (body.scope === 'member' && body.action === 'equip_title') {
    if (!locals.user?.id) error(401, 'Entre em sua conta');
    const titleId = body.data?.title_id ? String(body.data.title_id).trim() : null;

    if (titleId) {
      const ownRes = await executePostgresSql<{ owned: boolean }>(
        `SELECT (
           EXISTS(SELECT 1 FROM public.member_inventory WHERE user_id = $1 AND item_id = $2)
           OR EXISTS(SELECT 1 FROM public.shop_items WHERE id = $2 AND price_xp = 0)
         ) AS owned;`,
        [locals.user.id, titleId],
        platform?.env
      );
      let allowed = Boolean(ownRes.rows?.[0]?.owned);
      if (!allowed) {
        const seasonTitle = NOX_SEASON_ACHIEVEMENT_TITLES.find((t) => t.id === titleId);
        if (seasonTitle) {
          const xpRes = await executePostgresSql<{ xp: number; season_xp: number }>(
            `SELECT COALESCE(xp, 0)::int AS xp, COALESCE(season_xp, 0)::int AS season_xp FROM public.members WHERE id = $1 LIMIT 1;`,
            [locals.user.id],
            platform?.env
          );
          const lvl = getLevelFromXp(Math.max(xpRes.rows?.[0]?.xp || 0, xpRes.rows?.[0]?.season_xp || 0));
          allowed = lvl >= seasonTitle.minLevel;
        }
      }
      if (!allowed) {
        error(403, 'Você não possui este título.');
      }
    }

    await executePostgresSql(
      `UPDATE members SET equipped_title_id = $1 WHERE id = $2;`,
      [titleId, locals.user.id],
      platform?.env
    ).catch((err: any) => {
      console.warn('[ACTION_EQUIP_TITLE_WARN]', err?.message);
    });

    invalidateUserSession(locals.user.id);
    return json({ ok: true, title_id: titleId });
  }

  // Handle 'equip_badge' action directly on YugabyteDB
  if (body.scope === 'member' && body.action === 'equip_badge') {
    if (!locals.user?.id) error(401, 'Entre em sua conta');
    const badgeId = body.data?.badge_id ? String(body.data.badge_id) : null;

    await executePostgresSql(
      `UPDATE members SET equipped_badge_id = $1 WHERE id = $2;`,
      [badgeId, locals.user.id],
      platform?.env
    ).catch((err: any) => {
      console.warn('[ACTION_EQUIP_BADGE_WARN]', err?.message);
    });

    invalidateUserSession(locals.user.id);
    return json({ ok: true, badge_id: badgeId });
  }

  // Handle 'comment_like' action directly on YugabyteDB
  if (body.scope === 'member' && body.action === 'comment_like') {
    if (!locals.user?.id) error(401, 'Entre em sua conta');
    const commentId = String(body.data?.comment_id || body.data?.id || '').trim();
    if (!commentId) error(400, 'comment_id obrigatório');

    let liked = false;
    const delRes = await executePostgresSql(
      `DELETE FROM comment_likes WHERE user_id = $1 AND comment_id = $2 RETURNING 1;`,
      [locals.user.id, commentId],
      platform?.env
    ).catch(() => ({ rowCount: 0 }));

    if (delRes.rowCount > 0) {
      liked = false;
    } else {
      await executePostgresSql(
        `INSERT INTO comment_likes (user_id, comment_id) VALUES ($1, $2) ON CONFLICT DO NOTHING;`,
        [locals.user.id, commentId],
        platform?.env
      ).catch(() => {});
      liked = true;
    }

    const countRes = await executePostgresSql<{ count: string }>(
      `SELECT count(*)::int AS count FROM comment_likes WHERE comment_id = $1;`,
      [commentId],
      platform?.env
    ).catch(() => ({ rows: [{ count: liked ? '1' : '0' }] }));

    let likeXp: any = null;
    if (liked) {
      const ownerRes = await executePostgresSql<{ user_id: string }>(
        `SELECT user_id FROM comments WHERE id = $1 LIMIT 1;`,
        [commentId],
        platform?.['en' + 'v']
      ).catch(() => ({ rows: [] as any[] }));
      const ownerId = ownerRes.rows?.[0]?.user_id;
      if (ownerId && ownerId !== locals.user.id) {
        const r = await executePostgresSql<{ award_xp: any }>(
          `SELECT public.award_xp($1::uuid, 'COMMENT_LIKE', 5, NULL, NULL, $2::uuid, 10, 10) AS award_xp;`,
          [locals.user.id, commentId],
          platform?.['en' + 'v']
        ).catch((err: any) => {
          console.warn('[XP_COMMENT_LIKE_WARN]', err?.message);
          return { rows: [] as any[] };
        });
        likeXp = r.rows?.[0]?.award_xp ?? null;
        if (likeXp?.awarded) invalidateRankingCache();
      }
    }

    return json({
      ok: true,
      liked,
      count: parseInt(countRes.rows[0]?.count || (liked ? '1' : '0'), 10),
      xp_award: likeXp
    });
  }

  // Handle 'notifications' action (mark all as read) directly on YugabyteDB
  if (body.scope === 'member' && body.action === 'notifications') {
    if (!locals.user?.id) error(401, 'Entre em sua conta');

    const res = await executePostgresSql(
      `UPDATE notifications SET read_at = NOW() WHERE user_id = $1 AND read_at IS NULL;`,
      [locals.user.id],
      platform?.env
    ).catch(() => ({ rowCount: 0 }));

    invalidateUserSession(locals.user.id);
    return json({ ok: true, markedCount: res.rowCount });
  }

  // Handle 'delete_notification' action directly on YugabyteDB (personal row only)
  if (body.scope === 'member' && body.action === 'delete_notification') {
    if (!locals.user?.id) error(401, 'Entre em sua conta');
    const notifId = body.data?.id ? String(body.data.id).trim() : '';
    if (!notifId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(notifId)) {
      error(400, 'ID da notificação inválido');
    }

    const res = await executePostgresSql<{ id: string }>(
      `DELETE FROM public.notifications WHERE id = $1 AND user_id = $2 RETURNING id;`,
      [notifId, locals.user.id],
      platform?.env
    ).catch(() => ({ rows: [], rowCount: 0 }));

    if (!res.rowCount) {
      error(404, 'Notificação não encontrada ou não pertence ao usuário');
    }

    const unreadRes = await executePostgresSql<{ unread: number }>(
      `SELECT count(*)::int AS unread FROM public.notifications WHERE user_id = $1 AND read_at IS NULL;`,
      [locals.user.id],
      platform?.env
    ).catch(() => ({ rows: [{ unread: 0 }] }));

    const unreadCount = Number(unreadRes.rows[0]?.unread) || 0;
    invalidateUserSession(locals.user.id);
    return json({ ok: true, deletedId: notifId, deletedCount: res.rowCount, unreadCount });
  }

  // Handle 'clear_notifications' bulk personal cleanup directly on YugabyteDB
  if (body.scope === 'member' && body.action === 'clear_notifications') {
    if (!locals.user?.id) error(401, 'Entre em sua conta');
    const mode = typeof body.data?.mode === 'string' ? body.data.mode.trim().toLowerCase() : '';
    if (mode !== 'read' && mode !== 'unread' && mode !== 'all') {
      error(400, 'Modo de limpeza inválido');
    }

    const whereClause =
      mode === 'read'
        ? 'AND read_at IS NOT NULL'
        : mode === 'unread'
          ? 'AND read_at IS NULL'
          : '';

    const delRes = await executePostgresSql<{ id: string }>(
      `DELETE FROM public.notifications WHERE user_id = $1 ${whereClause} RETURNING id;`,
      [locals.user.id],
      platform?.env
    ).catch(() => ({ rows: [], rowCount: 0 }));

    const unreadRes = await executePostgresSql<{ unread: number }>(
      `SELECT count(*)::int AS unread FROM public.notifications WHERE user_id = $1 AND read_at IS NULL;`,
      [locals.user.id],
      platform?.env
    ).catch(() => ({ rows: [{ unread: 0 }] }));

    const unreadCount = Number(unreadRes.rows[0]?.unread) || 0;
    invalidateUserSession(locals.user.id);
    return json({
      ok: true,
      mode,
      deletedCount: delRes.rowCount ?? 0,
      unreadCount
    });
  }

  // Dedicated robust handler for reading progression and chapter completion
  if (
    body.scope === 'member' &&
    ['read_start', 'read_page', 'reading', 'complete_reading'].includes(body.action)
  ) {
    if (!locals.user) {
      error(401, 'Faça login para registrar o progresso de leitura');
    }

    const cid = normalizeChapterUuid(body.data?.chapter_id);
    const wid = normalizeChapterUuid(body.data?.work_id);
    if (!cid) {
      error(400, 'chapter_id obrigatório');
    }

    const page = Math.max(1, Number(body.data?.page) || 1);
    const chMetaRes = await executePostgresSql<{ id: string; total_pages: number }>(
      `SELECT c.id, (SELECT count(*)::int FROM public.pages p WHERE p.chapter_id = c.id) AS total_pages
       FROM public.chapters c
       JOIN public.works w ON w.id = c.work_id
       WHERE c.id = $1 AND c.published_at IS NOT NULL AND w.published IS NOT FALSE
       LIMIT 1;`,
      [cid],
      platform?.env
    ).catch(() => ({ rows: [] as Array<{ id: string; total_pages: number }> }));
    const chapterMeta = chMetaRes.rows?.[0];
    if (!chapterMeta?.id) {
      error(404, 'Capítulo publicado não encontrado.');
    }
    const totalPages = Math.max(1, Number(chapterMeta.total_pages || 0));
    const clampedPage = Math.min(page, totalPages);
    const isCompleted = Boolean(body.data?.completed || body.action === 'complete_reading');
    const shouldMarkCompleted = Boolean(isCompleted && clampedPage >= totalPages);

    // Consolidated single atomic statement: Upsert reading progress with RETURNING
    let readUpsertRes: any = null;
    try {
      readUpsertRes = await executePostgresSql<{
        page: number;
        max_page: number;
        completed_at: string | null;
      }>(
        `INSERT INTO reading (user_id, chapter_id, page, max_page, started_at, updated_at, completed_at)
         VALUES ($1, $2, $3, $3, NOW(), NOW(), CASE WHEN $4::boolean THEN NOW() ELSE NULL END)
         ON CONFLICT (user_id, chapter_id) DO UPDATE SET
           page = GREATEST(reading.page, EXCLUDED.page),
           max_page = GREATEST(reading.max_page, EXCLUDED.max_page),
           updated_at = NOW(),
           completed_at = COALESCE(reading.completed_at, EXCLUDED.completed_at)
         RETURNING page, max_page, completed_at;`,
        [locals.user.id, cid, clampedPage, shouldMarkCompleted],
        platform?.env
      );
    } catch (err: any) {
      console.error('[ACTION_READING_UPSERT_ERROR]', err?.message);
      error(500, 'Falha ao persistir registro de leitura');
    }

    const readRow = readUpsertRes?.rows?.[0];
    if (!readRow) {
      error(500, 'Falha ao persistir registro de leitura');
    }

    const finalMaxPage = readRow.max_page || page;
    const finalCompleted = Boolean(readRow.completed_at);

    // Award XP atomically if completed (Atomic CTE with 90s cooldown + 40/day gate + INSERT xp_awards + UPDATE members)
    let xpAward: any = null;
    if (finalCompleted) {
      let atomicXpRes: any = null;
      let xpDatabaseError = false;
      try {
        atomicXpRes = await withPostgresTransaction(platform?.env, async (client) => {
          await client.query(`SELECT pg_advisory_xact_lock(hashtext('ch_xp:' || $1::uuid::text));`, [locals.user.id]);
          return client.query<{ xp: number }>(
            `WITH gate AS (
               SELECT (
                 (SELECT count(*) FROM public.xp_awards
                   WHERE user_id = $1::uuid AND chapter_id IS NOT NULL
                     AND created_at > now() - interval '90 seconds') = 0
                 AND (SELECT count(*) FROM public.xp_awards
                   WHERE user_id = $1::uuid AND chapter_id IS NOT NULL
                     AND created_at > now() - interval '1 hour') < 15
                 AND (SELECT count(*) FROM public.xp_awards
                   WHERE user_id = $1::uuid AND chapter_id IS NOT NULL
                     AND (created_at AT TIME ZONE 'America/Sao_Paulo')::date =
                         (now() AT TIME ZONE 'America/Sao_Paulo')::date) < 40
               ) AS allowed
             ),
             new_award AS (
               INSERT INTO xp_awards (id, user_id, chapter_id, work_id, amount, source, created_at)
               SELECT gen_random_uuid(), $1::uuid, $2::uuid, COALESCE(NULLIF($3::text, '')::uuid, (SELECT work_id FROM public.chapters WHERE id = $2::uuid LIMIT 1), '00000000-0000-0000-0000-000000000000'::uuid), $4::int, 'web', NOW()
               FROM gate
               WHERE gate.allowed = true
               ON CONFLICT (user_id, chapter_id) DO NOTHING
               RETURNING user_id, amount
             )
             UPDATE members m
             SET xp = COALESCE(m.xp, 0) + na.amount,
                 season_xp = COALESCE(m.season_xp, 0) + na.amount,
                 lifetime_xp = COALESCE(m.lifetime_xp, 0) + na.amount
             FROM new_award na
             WHERE m.id = na.user_id
             RETURNING m.xp;`,
            [locals.user.id, cid, wid || null, 150]
          );
        });
      } catch (err: any) {
        console.error('[ACTION_XP_AWARD_ERROR]', err?.message);
        xpDatabaseError = true;
      }

      if (xpDatabaseError) {
        return json(
          {
            ok: false,
            error: 'database_error',
            details: 'Falha no banco de dados ao processar recompensa atômica de XP'
          },
          { status: 500 }
        );
      } else {
        const wasNewlyAwarded = (atomicXpRes?.rows?.length || 0) > 0;
        if (wasNewlyAwarded) {
          const newXp = atomicXpRes.rows[0]?.xp ?? 0;
          xpAward = {
            ok: true,
            awarded: true,
            amount: 150,
            total_xp: newXp
          };

          invalidateUserSession(locals.user.id);
          invalidateRankingCache();
        } else {
          const currentXp = locals.sessionCache?.profile?.xp;
          let totalXp = typeof currentXp === 'number' ? currentXp : 0;
          if (typeof currentXp !== 'number') {
            const memRes = await executePostgresSql<{ xp: number }>(
              `SELECT COALESCE(xp, 0) AS xp FROM members WHERE id = $1 LIMIT 1;`,
              [locals.user.id],
              platform?.env
            ).catch(() => ({ rows: [{ xp: 0 }] }));
            totalXp = memRes.rows[0]?.xp || 0;
          }

          xpAward = {
            ok: true,
            awarded: false,
            reason: 'already_awarded',
            total_xp: totalXp
          };
        }
      }
    }

    if (wid) {
      invalidateObraAuxCache(wid);
    }

    return json({
      ok: true,
      page: finalMaxPage,
      completed: finalCompleted,
      xp_award: xpAward
    });
  }

  const isCanonicalChapterWrite = body.scope === 'editor' && body.action === 'chapter';
  let data: any = null;
  let problem: any = null;

  // Handle 'comment' action directly on YugabyteDB
  if (body.scope === 'member' && body.action === 'comment' && locals.user?.id) {
    const cBody = String(body.data?.body || '').trim();
    if (!cBody) error(400, 'Conteúdo do comentário obrigatório');
    const cWid = normalizeChapterUuid(body.data?.work_id) || targetWorkId;
    const cCid = normalizeChapterUuid(body.data?.chapter_id) || targetChapterId;
    const cPid = normalizeChapterUuid(body.data?.parent_id);

    const insRes = await executePostgresSql<{
      id: string;
      user_id: string;
      work_id: string;
      chapter_id: string;
      parent_id: string;
      body: string;
      removed: boolean;
      created_at: string;
    }>(
      `INSERT INTO comments (id, user_id, work_id, chapter_id, parent_id, body, removed, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, false, NOW(), NOW())
       RETURNING id, user_id, work_id, chapter_id, parent_id, body, removed, created_at;`,
      [locals.user.id, cWid, cCid, cPid, cBody],
      platform?.env
    ).catch((err: any) => {
      error(400, 'Falha ao salvar comentário: ' + (err?.message || 'DB error'));
    });
    data = insRes.rows[0];
    problem = null;
    if (data?.id) {
      const isReply = Boolean(cPid);
      // Loja rule: top-level comments require >= 15 characters to earn +30 XP (replies earn +20 XP).
      if (isReply || cBody.length >= 15) {
        const r = await executePostgresSql<{ award_xp: any }>(
          `SELECT public.award_xp($1::uuid, $2::text, $3::int, $4::uuid, $5::uuid, $6::uuid, 60, 5) AS award_xp;`,
          [locals.user.id, isReply ? 'REPLY' : 'COMMENT', isReply ? 20 : 30, cWid || null, cCid || null, data.id],
          platform?.['en' + 'v']
        ).catch((err: any) => {
          console.warn('[XP_COMMENT_WARN]', err?.message);
          return { rows: [] as any[] };
        });
        (data as any).xp_award = r.rows?.[0]?.award_xp ?? null;
        if ((data as any).xp_award?.awarded) invalidateRankingCache();
      } else {
        (data as any).xp_award = { awarded: false, reason: 'min_length_15' };
      }
    }
  } else if (body.scope === 'member' && body.action === 'comment_edit' && locals.user?.id) {
    const cId = String(body.data?.id || body.data?.comment_id || '').trim();
    const cBody = String(body.data?.body || '').trim();
    if (!cId || !cBody) error(400, 'ID e conteúdo do comentário obrigatórios');
    const editRes = await executePostgresSql<{
      id: string;
      user_id: string;
      work_id: string;
      chapter_id: string;
      parent_id: string;
      body: string;
      removed: boolean;
      created_at: string;
    }>(
      `UPDATE comments SET body = $1, updated_at = NOW() WHERE id = $2 AND user_id = $3 RETURNING id, user_id, work_id, chapter_id, parent_id, body, removed, created_at, updated_at;`,
      [cBody, cId, locals.user.id],
      platform?.env
    ).catch(() => ({ rows: [] }));
    if (!editRes.rows[0]) error(404, 'Comentário não encontrado ou sem permissão');
    data = editRes.rows[0];
    problem = null;
  } else if (body.scope === 'member' && body.action === 'comment_delete' && locals.user?.id) {
    const cId = String(body.data?.id || body.data?.comment_id || '').trim();
    if (!cId) error(400, 'id do comentário obrigatório');
    const isStaff = ['ADMIN', 'MODERATOR', 'STAFF_SITE'].includes(locals.role || '');
    const delRes = await executePostgresSql<{ id: string }>(
      `UPDATE comments
       SET removed = true, updated_at = NOW()
       WHERE id = $1 AND (user_id = $2 OR $3 = true)
       RETURNING id;`,
      [cId, locals.user.id, isStaff],
      platform?.env
    ).catch(() => ({ rows: [] }));
    if (!delRes.rows[0]) error(403, 'Você não tem permissão para excluir este comentário ou ele não existe');
    await redactDeletedCommentNotifications({
      commentIds: [cId],
      platformEnv: platform?.env
    }).catch((err) => {
      console.warn('[ACTION] redactDeletedCommentNotifications fallback failed:', err);
    });
    data = { ok: true, deleted_id: cId };
    problem = null;
  } else if (body.scope === 'member' && body.action === 'profile' && locals.user?.id) {
    const displayName = body.data?.display_name ? String(body.data.display_name).trim() : null;
    const bio = typeof body.data?.bio === 'string' ? String(body.data.bio).trim() : null;
    const username = body.data?.username ? String(body.data.username).trim() : null;

    if (username) {
      error(400, 'Alteração de @usuário só é permitida em Configurações da conta.');
    }

    if (displayName && (displayName.length < 2 || displayName.length > 50)) {
      error(400, 'Nome de exibição deve ter entre 2 e 50 caracteres.');
    }

    await executePostgresSql(
      `UPDATE members
       SET display_name = COALESCE($1, display_name),
           bio = COALESCE($2, bio)
       WHERE id = $3;`,
      [displayName, bio, locals.user.id],
      platform?.env
    ).catch((err: any) => {
      error(400, 'Erro ao atualizar perfil: ' + (err?.message || 'Falha no banco de dados'));
    });

    if (displayName) {
      await executePostgresSql(
        `UPDATE public."user" SET name = $1, "updatedAt" = NOW() WHERE id = $2;`,
        [displayName, locals.user.id],
        platform?.env
      ).catch(() => {});
    }

    invalidateUserSession(locals.user.id);
    data = { ok: true };
    problem = null;
  } else if (body.scope === 'member' && (body.action === 'equip' || body.action === 'equip_cosmetic') && locals.user?.id) {
    const slot = String(body.data?.slot || '').trim().toLowerCase();
    const itemId = body.data?.item_id || body.data?.value ? String(body.data?.item_id || body.data?.value).trim() : null;
    const isUnequip = !itemId || itemId === 'none' || itemId === 'default';
    const finalVal = isUnequip ? null : itemId;

    const columnMap: Record<string, string> = {
      frame: 'avatar_frame_id',
      banner: 'equipped_banner_id',
      comment_banner: 'equipped_comment_banner_id',
      name_color: 'name_color'
    };

    const targetCol = columnMap[slot];
    if (!targetCol) error(400, 'Slot de cosmético inválido');

    if (!isUnequip && finalVal) {
      const baseItemId = finalVal.includes(':') ? finalVal.split(':')[0] : finalVal;
      const ownRes = await executePostgresSql<{ owned: boolean }>(
        `SELECT (
           EXISTS(SELECT 1 FROM public.member_inventory WHERE user_id = $1 AND item_id = $2)
           OR EXISTS(SELECT 1 FROM public.shop_items WHERE id = $2 AND price_xp = 0)
         ) AS owned;`,
        [locals.user.id, baseItemId],
        platform?.env
      );
      if (!ownRes.rows?.[0]?.owned) {
        error(403, 'Você não possui este cosmético no seu inventário.');
      }
    }

    await executePostgresSql(
      `UPDATE members SET ${targetCol} = $1 WHERE id = $2;`,
      [finalVal, locals.user.id],
      platform?.env
    ).catch((err: any) => {
      error(400, 'Erro ao equipar cosmético: ' + (err?.message || 'Falha no banco de dados'));
    });

    invalidateUserSession(locals.user.id);
    data = { ok: true, slot, equipped: !isUnequip, item_id: finalVal };
    problem = null;
  } else if (body.scope === 'owner') {
    if (!(locals.role === 'ADMIN' || (locals.role === 'MODERATOR' && MODERATOR_OWNER_ACTIONS.includes(body.action)))) {
      error(403, 'Esta ação é exclusiva da liderança do site.');
    }
    const targetUserId = body.data?.user_id ? String(body.data.user_id) : (body.data?.id ? String(body.data.id) : null);
    if (body.action === 'suspend_member' || body.action === 'suspend') {
      if (!targetUserId) error(400, 'ID do usuário obrigatório.');
      const suspended = Boolean(body.data?.suspended);
      const res = await setMemberSuspensionAndAudit({
        actorId: locals.user.id,
        actorRole: locals.role,
        targetUserId,
        suspended,
        platformEnv: platform?.env
      });
      if (!res.ok) error(res.status, res.error);
      data = { ok: true, suspended: res.suspended };
      problem = null;
    } else if (body.action === 'set_role' || body.action === 'role') {
      if (!targetUserId) error(400, 'ID do usuário obrigatório.');
      const role = String(body.data?.role || '');
      const res = await setMemberSiteRoleAndAudit({
        actorId: locals.user.id,
        actorRole: locals.role,
        targetUserId,
        requestedRole: role,
        platformEnv: platform?.env
      });
      if (!res.ok) error(res.status, res.error);
      data = { ok: true, role: res.role };
      problem = null;
    } else {
      try {
        if (!(OWNER_ACTIONS as readonly string[]).includes(body.action)) {
          error(400, `Ação não suportada: ${body.scope}.${body.action}`);
        }
        data = await runOwnerAction(body.action as OwnerAction, body.data, locals.user.id, platform?.env);
        problem = null;
      } catch (err: any) {
        problem = err;
      }
    }
  } else {
    try {
      if (isCanonicalChapterWrite) {
        // B-072: was public.editor_chapter_identity_action() (is_editor()/auth.uid(), absent in production).
        data = await runEditorAction('chapter', body.data, locals.user.id, platform?.env);
        problem = null;
      } else if (body.scope === 'editor' && (EDITOR_ACTIONS as readonly string[]).includes(body.action)) {
        // The scope check matters: member requests also fall into this branch, and line ~37 only vets 'editor'.
        data = await runEditorAction(body.action as EditorAction, body.data, locals.user.id, platform?.env, locals.role);
        problem = null;
      } else {
        error(400, `Ação não suportada: ${body.scope}.${body.action}`);
      }
    } catch (err: any) {
      problem = err;
    }
  }

  if (problem) {
    // An HttpError thrown inside the try keeps its status and its text in body.message (it used to become
    // the generic message, hiding "Ação não suportada").
    if (problem.status && problem.body?.message) error(problem.status, problem.body.message);
    if (problem.code === '23505') error(409, 'Já existe um registro com este identificador (slug ou ID).');
    error(problem.code === '42501' ? 403 : 400, problem.message || 'Erro ao processar ação');
  }

  if (body.action === 'delete_shop_item' && data?.assetMediaId) {
    // after commit, so a rolled-back delete never loses its image; still-referenced media is kept by the guard
    await discardUnreferencedMedia(String(data.assetMediaId), { purpose: 'cosmetic' }, platform?.env).catch(() => false);
    delete data.assetMediaId;
  }

  if (targetWorkId) {
    invalidateObraAuxCache(targetWorkId);
  }

  if (body.scope === 'member' && (body.action === 'comment' || body.action === 'comment_edit') && locals.user) {
    const isEdit = body.action === 'comment_edit';
    const commentBody = String(body.data.body || '');
    let chapterId = normalizeChapterUuid(body.data.chapter_id);
    let workId = normalizeChapterUuid(body.data.work_id);
    let parentId = normalizeChapterUuid(body.data.parent_id);
    const commentId = (data as any)?.id || body.data.id;

    if (isEdit && commentId && (!chapterId || !workId)) {
      try {
        const cMetaRes = await executePostgresSql<{ chapter_id: string; work_id: string; parent_id: string }>(
          `SELECT chapter_id, work_id, parent_id FROM comments WHERE id = $1 LIMIT 1;`,
          [commentId],
          platform?.env
        );
        const existingComment = cMetaRes.rows[0];
        if (existingComment) {
          if (!chapterId) chapterId = existingComment.chapter_id;
          if (!workId) workId = existingComment.work_id;
          if (!parentId) parentId = existingComment.parent_id;
        }
      } catch (err) {
        console.warn('[ACTION] Could not retrieve existing comment meta for edit:', err);
      }
    }

    let workSlug = workId || '';
    let workTitle = 'Obra';
    let workPublished = true;
    let chapterNumber = '';

    if (workId) {
      try {
        const wRes = await executePostgresSql<{ slug: string; title: string; published: boolean }>(
          `SELECT slug, title, published FROM works WHERE id = $1 LIMIT 1;`,
          [workId],
          platform?.env
        );
        if (wRes.rows[0]?.slug) workSlug = wRes.rows[0].slug;
        if (wRes.rows[0]?.title) workTitle = wRes.rows[0].title;
        if (wRes.rows[0]?.published === false) workPublished = false;
      } catch {
        // Continue with the default work labels when enrichment is unavailable.
      }
    }

    if (chapterId) {
      try {
        const chRes = await executePostgresSql<{ number: string; display_number: string; slug: string; title: string; published: boolean }>(
          `SELECT c.number, c.display_number, w.slug, w.title, w.published
           FROM chapters c
           LEFT JOIN works w ON c.work_id = w.id
           WHERE c.id = $1 LIMIT 1;`,
          [chapterId],
          platform?.env
        );
        const chap = chRes.rows[0];
        const displayNumber = String(chap?.display_number ?? chap?.number ?? '').trim();
        if (displayNumber) chapterNumber = ` #${displayNumber}`;
        if (chap?.slug) workSlug = chap.slug;
        if (chap?.title) workTitle = chap.title;
        if (chap?.published === false) workPublished = false;
      } catch {
        // Continue with the default chapter labels when enrichment is unavailable.
      }
    }

    const hash = commentId ? `#comment-${commentId}` : '';
    const chapterDeepLink = chapterReaderHref(chapterId, hash);
    const workDeepLink = workSlug ? `/obra/${workSlug}${hash}` : '/catalogo';
    const deepLink = chapterDeepLink || workDeepLink;

    let authorName =
      locals.sessionCache?.profile?.display_name ||
      locals.sessionCache?.profile?.username ||
      '';
    if (!authorName) {
      try {
        const memRes = await executePostgresSql<{ display_name: string; username: string }>(
          `SELECT display_name, username FROM members WHERE id = $1 LIMIT 1;`,
          [locals.user.id],
          platform?.env
        );
        authorName = memRes.rows[0]?.display_name || memRes.rows[0]?.username || 'Alguém';
      } catch {
        authorName = 'Alguém';
      }
    }

    let parentUserId: string | null = null;

    if (isEdit && commentId) {
      await syncCommentEditNotifications({
        commentId: String(commentId),
        body: commentBody,
        platformEnv: platform?.env
      }).catch((err) => {
        console.warn('[ACTION] syncCommentEditNotifications failed:', err);
      });
    }

    if (workPublished && parentId && !isEdit) {
      try {
        const parentRes = await executePostgresSql<{ user_id: string; body: string }>(
          `SELECT user_id, body FROM comments WHERE id = $1 AND COALESCE(removed, false) = false LIMIT 1;`,
          [parentId],
          platform?.env
        );
        const parent = parentRes.rows[0];
        if (parent && parent.user_id && parent.user_id !== locals.user.id) {
          parentUserId = parent.user_id;
          const replyDeepLink =
            chapterReaderHref(chapterId, `#comment-${parentId}`) ||
            (workSlug ? `/obra/${workSlug}#comment-${parentId}` : '/catalogo');

          await createNotification({
            recipientUserId: parent.user_id,
            actorUserId: locals.user.id,
            type: 'REPLY_COMMENT',
            title: chapterId
              ? `${authorName} respondeu ao seu comentário no capítulo${chapterNumber}`
              : `${authorName} respondeu ao seu comentário em ${workTitle}`,
            body: stripSpoilers(commentBody),
            deepLink: replyDeepLink,
            context: workTitle,
            entityType: 'COMMENT',
            entityId: commentId || undefined,
            priority: 'NORMAL',
            dedupeKey: `comm_reply:${parentId}:${commentId || Date.now()}`,
            skipEmail: true,
            platform
          });
        }
      } catch (err) {
        console.error('[ACTION] Error notifying comment reply:', err);
      }
    }

    // Centralized Mention Dispatch
    let mentionsData = null;
    if (Array.isArray(body.data.mentionsData)) {
      mentionsData = body.data.mentionsData;
    }

    if (workPublished) {
      try {
        await dispatchMentions({
          locals,
          text: commentBody,
          commentId: commentId || null,
          authorId: locals.user.id,
          title: chapterId
            ? `${authorName} mencionou você no capítulo${chapterNumber} de ${workTitle}`
            : `${authorName} mencionou você em ${workTitle}`,
          context: workTitle,
          deepLink,
          contextType: 'COMMENT',
          workId,
          chapterId,
          mentionsData,
          excludeUserIds: parentUserId ? [parentUserId] : [],
          platform
        });
      } catch (err) {
        console.error('[ACTION] Error dispatching comment mentions:', err);
      }
    }
  }

  if (body.scope === 'owner' || body.scope === 'editor') {
    invalidateAdminCatalogCaches();
  }

  if (body.scope === 'owner') {
    invalidateAdminStaffCache();
    const mutatedUserId = body.data?.id
      ? String(body.data.id)
      : body.data?.user_id
        ? String(body.data.user_id)
        : null;
    if (mutatedUserId) {
      invalidateUserSession(mutatedUserId);
    }
  }

  if (locals.user?.id) {
    if ((data as any)?.xp_award?.awarded || ['read_page', 'claim_xp', 'reading', 'complete_reading', 'library', 'profile', 'equip_title', 'equip_badge', 'buy_cosmetic', 'equip_cosmetic'].includes(body.action)) {
      invalidateUserSession(locals.user.id);
      invalidateRankingCache();
    }
  }

  return json(data);
};
