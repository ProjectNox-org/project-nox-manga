import { json } from '@sveltejs/kit';
import { z } from 'zod';
import { verifyMihonAuth } from '$lib/server/mihon';
import { executePostgresSql } from '$lib/server/postgres';
import { isAdultWork } from '$lib/adult-classification';
import { workIsAdultSql } from '$lib/server/adult-classification';

const clearSchema = z.object({
  work_id: z.string().uuid().optional(),
  chapter_id: z.string().uuid().optional(),
  clear_all: z.boolean().optional()
});

export const GET = async ({ request, url, platform }: any) => {
  const auth = await verifyMihonAuth(request, platform?.env);
  if (!auth.authenticated || !auth.user) {
    return json({ error: auth.error || 'Autenticação necessária.' }, { status: 401 });
  }

  const limitRaw = Number(url.searchParams.get('limit') || 50);
  const limit = Number.isFinite(limitRaw) ? Math.min(100, Math.max(1, Math.floor(limitRaw))) : 50;
  const offsetRaw = Number(url.searchParams.get('offset') || 0);
  const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.floor(offsetRaw)) : 0;
  const mediaBaseUrl = (platform?.env?.MEDIA_CDN_URL || '').replace(/\/+$/, '') || url.origin;
  const allowAdult = auth.ageStatus === 'ADULT';

  const res = await executePostgresSql(
     `SELECT r.chapter_id, r.page, r.max_page, r.completed_at, r.updated_at,
             c.work_id, c.number AS chapter_number, c.display_number AS chapter_display_number,
             c.title AS chapter_title,
             (SELECT count(*)::int FROM public.pages p WHERE p.chapter_id = c.id) AS total_pages,
             w.slug AS work_slug, w.title AS work_title, w.kind AS work_kind,
             w.cover_id, w.content_rating, w.age_rating,
             ${workIsAdultSql('w')} AS is_adult_work
      FROM public.reading r
      JOIN public.chapters c ON c.id = r.chapter_id
      JOIN public.works w ON w.id = c.work_id
      WHERE r.user_id = $1::uuid
        AND w.published IS NOT FALSE
      ORDER BY r.updated_at DESC
      LIMIT $2 OFFSET $3;`,
    [auth.user.id, limit, offset],
    platform?.env
  );

  const items = (res.rows || [])
    .filter((row: any) => allowAdult || !(Boolean(row.is_adult_work) || isAdultWork(row)))
    .map((row: any) => ({
      work_id: row.work_id,
      work_slug: row.work_slug,
      work_title: row.work_title,
      work_kind: row.work_kind,
      cover_url: row.cover_id ? `${mediaBaseUrl}/media/${row.cover_id}` : null,
      is_adult: Boolean(row.is_adult_work) || isAdultWork(row),
      chapter_id: row.chapter_id,
      chapter_number: row.chapter_number,
      chapter_display_number: row.chapter_display_number || String(row.chapter_number ?? ''),
      chapter_title: row.chapter_title || null,
      page: Number(row.page || 1),
      max_page: Number(row.max_page || 1),
      total_pages: Number(row.total_pages || 1),
      completed: Boolean(row.completed_at),
      completed_at: row.completed_at,
      updated_at: row.updated_at
    }));

  return json(
    {
      ok: true,
      items,
      has_more: (res.rows || []).length === limit
    },
    { headers: { 'Cache-Control': 'private, no-store', Vary: 'Authorization' } }
  );
};

export const DELETE = async ({ request, platform }: any) => {
  const auth = await verifyMihonAuth(request, platform?.env);
  if (!auth.authenticated || !auth.user) {
    return json({ error: auth.error || 'Autenticação necessária.' }, { status: 401 });
  }
  if (!auth.scopes?.includes('progress:sync')) {
    return json({ error: 'Escopo progress:sync necessário.' }, { status: 403 });
  }

  let body: any = {};
  try {
    const raw = await request.text();
    if (raw.trim()) body = clearSchema.parse(JSON.parse(raw));
  } catch {
    return json({ error: 'Payload inválido.' }, { status: 400 });
  }

  // Strictly clears public.reading only — NEVER modifies public.xp_awards or members.xp
  let deleted: number;
  if (body.chapter_id) {
    const r = await executePostgresSql(
      `DELETE FROM public.reading WHERE user_id = $1::uuid AND chapter_id = $2::uuid;`,
      [auth.user.id, body.chapter_id],
      platform?.env
    );
    deleted = r.rowCount || 0;
  } else if (body.work_id) {
    const r = await executePostgresSql(
      `DELETE FROM public.reading r
       USING public.chapters c
       WHERE r.chapter_id = c.id AND r.user_id = $1::uuid AND c.work_id = $2::uuid;`,
      [auth.user.id, body.work_id],
      platform?.env
    );
    deleted = r.rowCount || 0;
  } else {
    const r = await executePostgresSql(
      `DELETE FROM public.reading WHERE user_id = $1::uuid;`,
      [auth.user.id],
      platform?.env
    );
    deleted = r.rowCount || 0;
  }

  return json(
    { ok: true, cleared: deleted, xp_modified: false },
    { headers: { 'Cache-Control': 'private, no-store' } }
  );
};
