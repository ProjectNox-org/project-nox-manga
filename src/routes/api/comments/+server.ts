import { json, type RequestHandler } from '@sveltejs/kit';
import { executePostgresSql, withPostgresReadSession } from '$lib/server/postgres';
import { sanitizeComments } from '$lib/comments';
import { normalizeChapterUuid } from '$lib/chapter-identity';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const GET: RequestHandler = async ({ url, locals, cookies, setHeaders, platform }: any) => {
  const rawChapterId = url.searchParams.get('chapterId');
  const rawWorkId = url.searchParams.get('workId');
  const chapterId = rawChapterId ? normalizeChapterUuid(rawChapterId) : null;
  const workId = rawWorkId && UUID_REGEX.test(rawWorkId.trim()) ? rawWorkId.trim().toLowerCase() : null;

  if (!chapterId && !workId) {
    return json({ error: 'chapterId ou workId inválido' }, { status: 400 });
  }

  const rawOffset = Number(url.searchParams.get('offset') ?? '0');
  const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.min(10000, Math.trunc(rawOffset)) : 0;
  const rawLimit = Number(url.searchParams.get('limit') ?? '40');
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, Math.max(1, Math.trunc(rawLimit))) : 40;

  return withPostgresReadSession(platform?.env, async (platformEnv) => {
    let targetWorkId = workId;
    let contentRating = 'ALL';
    let isPublished = false;

    if (chapterId) {
      const metaRes = await executePostgresSql(
        `SELECT ch.work_id, w.published, w.content_rating, b.mode AS block_mode
         FROM public.chapters ch
         JOIN public.works w ON w.id = ch.work_id
         LEFT JOIN public.chapter_publication_blocks b ON b.chapter_id = ch.id
         WHERE ch.id = $1::uuid
         LIMIT 1;`,
        [chapterId],
        platformEnv
      );
      const row = metaRes.rows?.[0];
      if (!row || !row.published || row.block_mode === 'DELETED_ADMIN' || row.block_mode === 'UNPUBLISHED_FOR_REVISION') {
        return json({ error: 'Capítulo indisponível' }, { status: 404 });
      }
      targetWorkId = row.work_id;
      contentRating = row.content_rating || 'ALL';
      isPublished = Boolean(row.published);
    } else if (targetWorkId) {
      const workRes = await executePostgresSql(
        `SELECT id, published, content_rating FROM public.works WHERE id = $1::uuid LIMIT 1;`,
        [targetWorkId],
        platformEnv
      );
      const row = workRes.rows?.[0];
      if (!row || !row.published) {
        return json({ error: 'Obra indisponível' }, { status: 404 });
      }
      contentRating = row.content_rating || 'ALL';
      isPublished = Boolean(row.published);
    }

    if (!isPublished) {
      return json({ error: 'Conteúdo indisponível' }, { status: 404 });
    }

    const isAdult = contentRating === 'ADULT_18';
    if (isAdult) {
      let ageStatus = locals.sessionCache?.profile?.age_status || cookies?.get?.('nox-age-status') || null;
      if (!ageStatus && locals.user?.id) {
        try {
          const mem = await executePostgresSql(
            `SELECT age_status FROM public.members WHERE id = $1::uuid LIMIT 1;`,
            [locals.user.id],
            platformEnv
          );
          ageStatus = mem.rows?.[0]?.age_status ?? null;
        } catch {
          ageStatus = null;
        }
      }
      if (ageStatus !== 'ADULT') {
        return json({ error: 'Conteúdo restrito a maiores de 18 anos' }, { status: 403 });
      }
    }

    const whereClause = chapterId
      ? `c.chapter_id = $1::uuid`
      : `c.work_id = $1::uuid AND c.chapter_id IS NULL`;
    const targetParam = chapterId || targetWorkId;

    const commRes = await executePostgresSql(
      `SELECT c.id, c.user_id, c.body, c.created_at, c.parent_id, c.removed,
              json_build_object(
                'username', m.username,
                'display_name', m.display_name,
                'avatar_id', m.avatar_id,
                'avatar_crop', m.avatar_crop,
                'name_color', m.name_color,
                'avatar_frame_id', m.avatar_frame_id,
                'equipped_comment_banner_id', m.equipped_comment_banner_id,
                'equipped_banner_id', m.equipped_banner_id,
                'equipped_title_id', m.equipped_title_id
              ) AS members,
              COALESCE((SELECT json_agg(json_build_object('user_id', cl.user_id)) FROM public.comment_likes cl WHERE cl.comment_id = c.id), '[]'::json) AS comment_likes
       FROM public.comments c
       LEFT JOIN public.members m ON m.id = c.user_id
       WHERE ${whereClause}
       ORDER BY c.created_at DESC
       LIMIT $2 OFFSET $3;`,
      [targetParam, limit + 1, offset],
      platformEnv
    );

    const rows = commRes.rows || [];
    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    const comments = sanitizeComments(sliced);

    setHeaders({
      'cache-control':
        isAdult || locals.user
          ? 'private, no-cache, no-store, must-revalidate'
          : 'public, max-age=10, s-maxage=15, stale-while-revalidate=30',
      ...(isAdult || locals.user ? { vary: 'Cookie, Authorization' } : {})
    });

    return json({
      comments,
      hasMore,
      nextOffset: offset + sliced.length
    });
  });
};
