import { json, error } from '@sveltejs/kit';
import { executePostgresSql } from '$lib/server/postgres';
import { getLevelFromXp } from '$lib/levels';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const GET = async ({ url, locals, platform, setHeaders }: any) => {
  const userId = String(url.searchParams.get('userId') || '').trim();
  const tabRaw = String(url.searchParams.get('tab') || 'followers').trim().toLowerCase();
  const tab = tabRaw === 'following' ? 'following' : 'followers';
  const rawQuery = String(url.searchParams.get('q') || '').trim().replace(/^@/, '').slice(0, 60);
  const limitParam = Number.parseInt(String(url.searchParams.get('limit') || '24'), 10);
  const offsetParam = Number.parseInt(String(url.searchParams.get('offset') || '0'), 10);

  const limit = Number.isFinite(limitParam) ? Math.min(50, Math.max(1, limitParam)) : 24;
  const offset = Number.isFinite(offsetParam) ? Math.max(0, offsetParam) : 0;

  if (!userId || !UUID_RE.test(userId)) {
    error(400, 'Identificador de usuário inválido.');
  }

  setHeaders?.({
    'cache-control': 'private, no-store'
  });

  const viewerId: string | null = locals.user?.id ? String(locals.user.id) : null;

  try {
    const [targetRes, countsRes, blockRes] = await Promise.all([
      executePostgresSql<{ id: string }>(
        `SELECT id FROM public.members WHERE id = $1::uuid LIMIT 1;`,
        [userId],
        platform?.env
      ),
      executePostgresSql<{ followers_count: number; following_count: number }>(
        `SELECT
           (SELECT COUNT(*)::int FROM public.user_follows WHERE following_id = $1::uuid) AS followers_count,
           (SELECT COUNT(*)::int FROM public.user_follows WHERE follower_id = $1::uuid) AS following_count;`,
        [userId],
        platform?.env
      ),
      viewerId
        ? executePostgresSql<{ blocked: number }>(
            `SELECT 1 AS blocked FROM public.user_blocks
             WHERE (user_id = $1::uuid AND blocked_id = $2::uuid)
                OR (user_id = $2::uuid AND blocked_id = $1::uuid)
             LIMIT 1;`,
            [viewerId, userId],
            platform?.env
          )
        : Promise.resolve({ rows: [] })
    ]);

    if (!targetRes.rows?.[0]?.id) {
      error(404, 'Perfil não encontrado.');
    }

    const followersCount = Number(countsRes.rows?.[0]?.followers_count ?? 0);
    const followingCount = Number(countsRes.rows?.[0]?.following_count ?? 0);
    const isBlockedWithTarget = Boolean(blockRes.rows && blockRes.rows.length > 0);

    if (isBlockedWithTarget) {
      return json({
        ok: true,
        tab,
        items: [],
        total: 0,
        hasMore: false,
        nextOffset: offset,
        followersCount,
        followingCount,
        viewerAuthenticated: Boolean(viewerId),
        restricted: true
      });
    }

    const joinPredicate =
      tab === 'followers'
        ? `uf.follower_id = m.id AND uf.following_id = $1::uuid`
        : `uf.following_id = m.id AND uf.follower_id = $1::uuid`;

    const hasSearch = rawQuery.length > 0;
    const searchLike = `%${rawQuery.replace(/[%_\\]/g, '\\$&')}%`;

    const listSql = `
      WITH filtered AS (
        SELECT
          m.id,
          m.username,
          m.display_name,
          m.avatar_id,
          m.avatar_crop,
          m.avatar_frame_id,
          m.name_color,
          GREATEST(COALESCE(m.season_xp, 0), COALESCE(m.xp, 0))::int AS level_xp,
          uf.created_at AS followed_at,
          CASE
            WHEN $2::uuid IS NOT NULL THEN EXISTS (
              SELECT 1 FROM public.user_follows vf
              WHERE vf.follower_id = $2::uuid AND vf.following_id = m.id
            )
            ELSE false
          END AS viewer_is_following,
          CASE
            WHEN $2::uuid IS NOT NULL THEN EXISTS (
              SELECT 1 FROM public.user_follows fv
              WHERE fv.follower_id = m.id AND fv.following_id = $2::uuid
            )
            ELSE false
          END AS follows_viewer
        FROM public.user_follows uf
        JOIN public.members m ON ${joinPredicate}
        WHERE ($2::uuid IS NULL OR NOT EXISTS (
          SELECT 1 FROM public.user_blocks ub
          WHERE (ub.user_id = $2::uuid AND ub.blocked_id = m.id)
             OR (ub.user_id = m.id AND ub.blocked_id = $2::uuid)
        ))
        ${hasSearch ? `AND (m.username ILIKE $5 OR m.display_name ILIKE $5)` : ''}
      )
      SELECT *, COUNT(*) OVER()::int AS total_count
      FROM filtered
      ORDER BY followed_at DESC, username ASC
      LIMIT $3::int OFFSET $4::int;
    `;

    const params = hasSearch
      ? [userId, viewerId, limit, offset, searchLike]
      : [userId, viewerId, limit, offset];

    const listRes = await executePostgresSql(listSql, params, platform?.env);
    const rows = listRes.rows || [];
    const total = Number(rows[0]?.total_count ?? 0);

    const items = rows.map((row: any) => ({
      id: String(row.id),
      username: String(row.username),
      display_name: String(row.display_name || row.username),
      avatar_id: row.avatar_id || null,
      avatar_crop: row.avatar_crop || null,
      avatar_frame_id: row.avatar_frame_id || null,
      name_color: row.name_color || null,
      level: getLevelFromXp(Number(row.level_xp || 0)),
      followed_at: row.followed_at,
      viewer_is_following: Boolean(row.viewer_is_following),
      follows_viewer: Boolean(row.follows_viewer),
      is_self: viewerId !== null && String(row.id) === viewerId
    }));

    const nextOffset = offset + items.length;

    return json({
      ok: true,
      tab,
      items,
      total,
      hasMore: nextOffset < total,
      nextOffset,
      followersCount,
      followingCount,
      viewerAuthenticated: Boolean(viewerId),
      restricted: false
    });
  } catch (err: any) {
    if (err?.status && err?.body) throw err;
    console.error('[SOCIAL_CONNECTIONS_ERROR]', err);
    error(500, 'Erro ao carregar conexões do perfil.');
  }
};
