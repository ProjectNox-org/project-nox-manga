import { json, error as kitError } from '@sveltejs/kit';
import { executePostgresSql, withPostgresTransaction } from '$lib/server/postgres';
import { invalidateObraAuxCache } from '$lib/server/obra-cache';
import type { RequestHandler } from './$types';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const QUICK_EMOJIS = ['❤️', '😂', '😮', '😢', '😡', '🔥'] as const;
const MAX_BATCH_IDS = 200;

interface ReactorInfo {
  username: string;
  displayName: string;
}

interface EmojiReactionCount {
  emoji: string;
  count: number;
  viewerReacted: boolean;
  reactors: ReactorInfo[];
}

interface CommentReactionsSummary {
  counts: EmojiReactionCount[];
  viewerReactions: string[];
  totalCount: number;
}

function normalizeReactionEmoji(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 32) return null;
  // Reject HTML/control/ASCII-only text payloads
  // eslint-disable-next-line no-control-regex
  if (/[<>&"'`\\\x00-\x1f\x7f]/.test(trimmed)) return null;
  if (/^[a-zA-Z0-9\s.,:;!?@#$%^*()_+=[\]{}|/~-]+$/.test(trimmed)) return null;

  // Normalize bare U+2764 heart to canonical ❤️ so quick-bar and picker stay unified
  const canonical = trimmed === '\u2764' ? '❤️' : trimmed;
  // Must contain at least one pictographic / symbol / regional indicator / keycap emoji codepoint
  const hasEmojiCodepoint = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u2600-\u27BF]/u.test(canonical);
  if (!hasEmojiCodepoint) return null;
  return canonical;
}

function buildReactionSummary(
  rows: Array<{
    emoji: string;
    user_id: string;
    username: string | null;
    display_name: string | null;
  }>,
  viewerUserId: string | null
): CommentReactionsSummary {
  const byEmoji = new Map<
    string,
    {
      users: Set<string>;
      viewerReacted: boolean;
      reactors: ReactorInfo[];
    }
  >();

  for (const row of rows) {
    if (!row?.emoji || !row?.user_id) continue;
    let bucket = byEmoji.get(row.emoji);
    if (!bucket) {
      bucket = { users: new Set<string>(), viewerReacted: false, reactors: [] };
      byEmoji.set(row.emoji, bucket);
    }
    if (bucket.users.has(row.user_id)) continue;
    bucket.users.add(row.user_id);
    if (viewerUserId && row.user_id === viewerUserId) {
      bucket.viewerReacted = true;
    }
    if (bucket.reactors.length < 6 && row.username) {
      bucket.reactors.push({
        username: row.username,
        displayName: row.display_name || row.username
      });
    }
  }

  const quickOrder = new Map<string, number>(QUICK_EMOJIS.map((e, idx) => [e, idx]));
  const counts: EmojiReactionCount[] = [];
  const viewerReactions: string[] = [];
  let totalCount = 0;

  for (const [emoji, bucket] of byEmoji.entries()) {
    const count = bucket.users.size;
    if (count <= 0) continue;
    totalCount += count;
    if (bucket.viewerReacted) viewerReactions.push(emoji);
    counts.push({
      emoji,
      count,
      viewerReacted: bucket.viewerReacted,
      reactors: bucket.reactors
    });
  }

  counts.sort((a, b) => {
    const qa = quickOrder.get(a.emoji);
    const qb = quickOrder.get(b.emoji);
    if (qa !== undefined && qb !== undefined) return qa - qb;
    if (qa !== undefined) return -1;
    if (qb !== undefined) return 1;
    if (b.count !== a.count) return b.count - a.count;
    return a.emoji.localeCompare(b.emoji);
  });

  return { counts, viewerReactions, totalCount };
}

export const GET: RequestHandler = async ({ url, locals, platform }: any) => {
  const rawIds = [
    ...(url.searchParams.get('ids') || '').split(','),
    url.searchParams.get('commentId') || ''
  ]
    .map((s) => s.trim())
    .filter((s) => UUID_RE.test(s));

  const uniqueIds = Array.from(new Set(rawIds)).slice(0, MAX_BATCH_IDS);
  if (uniqueIds.length === 0) {
    return json(
      { ok: true, reactionsByComment: {} },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const viewerId = locals.user?.id || null;

  try {
    const res = await executePostgresSql<{
      comment_id: string;
      user_id: string;
      emoji: string;
      username: string | null;
      display_name: string | null;
    }>(
      `WITH combined AS (
         SELECT cr.comment_id, cr.user_id, cr.emoji, cr.created_at
         FROM public.comment_reactions cr
         WHERE cr.comment_id = ANY($1::uuid[])
         UNION
         SELECT cl.comment_id, cl.user_id, '❤️'::text AS emoji, now() AS created_at
         FROM public.comment_likes cl
         WHERE cl.comment_id = ANY($1::uuid[])
       )
       SELECT DISTINCT ON (c.comment_id, c.user_id, c.emoji)
              c.comment_id,
              c.user_id,
              c.emoji,
              m.username,
              m.display_name
       FROM combined c
       LEFT JOIN public.members m ON m.id = c.user_id
       ORDER BY c.comment_id, c.user_id, c.emoji, c.created_at ASC;`,
      [uniqueIds],
      platform?.env
    );

    const grouped = new Map<string, typeof res.rows>();
    for (const row of res.rows || []) {
      const list = grouped.get(row.comment_id) || [];
      list.push(row);
      grouped.set(row.comment_id, list);
    }

    const reactionsByComment: Record<string, CommentReactionsSummary> = {};
    for (const id of uniqueIds) {
      reactionsByComment[id] = buildReactionSummary(grouped.get(id) || [], viewerId);
    }

    return json(
      { ok: true, reactionsByComment },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err: any) {
    // Graceful fallback to comment_likes if comment_reactions migration has not been applied yet
    if (err?.code === '42P01') {
      const legacyRes = await executePostgresSql<{
        comment_id: string;
        user_id: string;
        username: string | null;
        display_name: string | null;
      }>(
        `SELECT cl.comment_id, cl.user_id, m.username, m.display_name
         FROM public.comment_likes cl
         LEFT JOIN public.members m ON m.id = cl.user_id
         WHERE cl.comment_id = ANY($1::uuid[]);`,
        [uniqueIds],
        platform?.env
      ).catch(() => ({ rows: [] as any[] }));

      const grouped = new Map<string, Array<{ emoji: string; user_id: string; username: string | null; display_name: string | null }>>();
      for (const row of legacyRes.rows || []) {
        const list = grouped.get(row.comment_id) || [];
        list.push({ ...row, emoji: '❤️' });
        grouped.set(row.comment_id, list);
      }
      const reactionsByComment: Record<string, CommentReactionsSummary> = {};
      for (const id of uniqueIds) {
        reactionsByComment[id] = buildReactionSummary(grouped.get(id) || [], viewerId);
      }
      return json(
        { ok: true, reactionsByComment },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    }

    console.error('[COMMENT_REACTIONS_GET_ERR]', err?.message || err);
    throw kitError(500, 'Não foi possível carregar as reações dos comentários.');
  }
};

export const POST: RequestHandler = async ({ request, locals, platform }: any) => {
  if (!locals.user?.id) {
    throw kitError(401, 'Entre na sua conta para reagir aos comentários.');
  }

  let body: any;
  try {
    body = await request.json();
  } catch {
    throw kitError(400, 'Corpo da requisição inválido.');
  }

  const commentId = typeof body?.commentId === 'string' ? body.commentId.trim() : '';
  if (!UUID_RE.test(commentId)) {
    throw kitError(400, 'commentId inválido.');
  }

  const emoji = normalizeReactionEmoji(body?.emoji);
  if (!emoji) {
    throw kitError(400, 'Emoji de reação inválido.');
  }

  const mode = body?.mode === 'add' || body?.mode === 'remove' ? body.mode : 'toggle';
  const userId = locals.user.id;

  const outcome = await withPostgresTransaction(platform?.env, async (client) => {
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtext($1));`,
      [`comment_reaction:${commentId}:${userId}:${emoji}`]
    );

    const commentRes = await client.query<{ id: string; work_id: string | null; removed: boolean }>(
      `SELECT id, work_id, COALESCE(removed, false) AS removed
       FROM public.comments
       WHERE id = $1
       LIMIT 1;`,
      [commentId]
    );

    const targetComment = commentRes.rows?.[0];
    if (!targetComment || targetComment.removed) {
      throw kitError(404, 'Comentário não encontrado.');
    }

    let reacted: boolean;

    if (mode === 'remove') {
      await client.query(
        `DELETE FROM public.comment_reactions WHERE comment_id = $1 AND user_id = $2 AND emoji = $3;`,
        [commentId, userId, emoji]
      );
      if (emoji === '❤️') {
        await client.query(
          `DELETE FROM public.comment_likes WHERE comment_id = $1 AND user_id = $2;`,
          [commentId, userId]
        );
      }
      reacted = false;
    } else if (mode === 'add') {
      await client.query(
        `INSERT INTO public.comment_reactions (comment_id, user_id, emoji)
         VALUES ($1, $2, $3)
         ON CONFLICT (comment_id, user_id, emoji) DO NOTHING;`,
        [commentId, userId, emoji]
      );
      if (emoji === '❤️') {
        await client.query(
          `INSERT INTO public.comment_likes (comment_id, user_id)
           VALUES ($1, $2)
           ON CONFLICT DO NOTHING;`,
          [commentId, userId]
        );
      }
      reacted = true;
    } else {
      const delReaction = await client.query(
        `DELETE FROM public.comment_reactions
         WHERE comment_id = $1 AND user_id = $2 AND emoji = $3
         RETURNING 1;`,
        [commentId, userId, emoji]
      );

      let removedLegacyLike = false;
      if (emoji === '❤️') {
        const delLike = await client.query(
          `DELETE FROM public.comment_likes
           WHERE comment_id = $1 AND user_id = $2
           RETURNING 1;`,
          [commentId, userId]
        );
        removedLegacyLike = (delLike.rowCount ?? 0) > 0;
      }

      if ((delReaction.rowCount ?? 0) > 0 || removedLegacyLike) {
        reacted = false;
      } else {
        await client.query(
          `INSERT INTO public.comment_reactions (comment_id, user_id, emoji)
           VALUES ($1, $2, $3)
           ON CONFLICT (comment_id, user_id, emoji) DO NOTHING;`,
          [commentId, userId, emoji]
        );
        if (emoji === '❤️') {
          await client.query(
            `INSERT INTO public.comment_likes (comment_id, user_id)
             VALUES ($1, $2)
             ON CONFLICT DO NOTHING;`,
            [commentId, userId]
          );
        }
        reacted = true;
      }
    }

    const updatedRes = await client.query<{
      user_id: string;
      emoji: string;
      username: string | null;
      display_name: string | null;
    }>(
      `WITH combined AS (
         SELECT cr.user_id, cr.emoji, cr.created_at
         FROM public.comment_reactions cr
         WHERE cr.comment_id = $1
         UNION
         SELECT cl.user_id, '❤️'::text AS emoji, now() AS created_at
         FROM public.comment_likes cl
         WHERE cl.comment_id = $1
       )
       SELECT DISTINCT ON (c.user_id, c.emoji)
              c.user_id,
              c.emoji,
              m.username,
              m.display_name
       FROM combined c
       LEFT JOIN public.members m ON m.id = c.user_id
       ORDER BY c.user_id, c.emoji, c.created_at ASC;`,
      [commentId]
    );

    const summary = buildReactionSummary(updatedRes.rows || [], userId);

    return {
      workId: targetComment.work_id,
      reacted,
      summary
    };
  });

  if (outcome.workId) {
    invalidateObraAuxCache(outcome.workId);
  }

  return json(
    {
      ok: true,
      commentId,
      emoji,
      reacted: outcome.reacted,
      counts: outcome.summary.counts,
      viewerReactions: outcome.summary.viewerReactions,
      totalCount: outcome.summary.totalCount,
      xpAwarded: false
    },
    { headers: { 'Cache-Control': 'no-store' } }
  );
};
