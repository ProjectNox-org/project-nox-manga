import { json } from '@sveltejs/kit';
import { z } from 'zod';
import { verifyMihonAuth } from '$lib/server/mihon';
import { executePostgresSql } from '$lib/server/postgres';
import { isAdultWork } from '$lib/adult-classification';
import { workIsAdultSql } from '$lib/server/adult-classification';

const syncLibSchema = z.object({
  work_id: z.string().uuid(),
  favorite: z.boolean().optional(),
  following: z.boolean().optional(),
  status: z.enum(['READING', 'COMPLETED', 'PLAN_TO_READ', 'PAUSED', 'DROPPED']).optional(),
  remove: z.boolean().optional()
});

export const GET = async ({ request, url, platform }: any) => {
  const auth = await verifyMihonAuth(request, platform?.env);
  if (!auth.authenticated || !auth.user) {
    return json({ error: auth.error || 'Autenticação necessária.' }, { status: 401 });
  }

  const limitRaw = Number(url.searchParams.get('limit') || 100);
  const limit = Number.isFinite(limitRaw) ? Math.min(200, Math.max(1, Math.floor(limitRaw))) : 100;
  const mediaBaseUrl = (platform?.env?.MEDIA_CDN_URL || '').replace(/\/+$/, '') || url.origin;
  const allowAdult = auth.ageStatus === 'ADULT';

  const res = await executePostgresSql(
    `SELECT l.work_id, l.status, l.favorite, l.following, l.updated_at,
            w.slug, w.title, w.kind, w.status AS work_status, w.cover_id,
            w.content_rating, w.age_rating,
            ${workIsAdultSql('w')} AS is_adult_work
     FROM public.library l
     JOIN public.works w ON w.id = l.work_id
     WHERE l.user_id = $1::uuid AND w.published IS NOT FALSE
     ORDER BY l.updated_at DESC
     LIMIT $2;`,
    [auth.user.id, limit],
    platform?.env
  );

  const items = (res.rows || [])
    .filter((row: any) => allowAdult || !(Boolean(row.is_adult_work) || isAdultWork(row)))
    .map((row: any) => ({
      work_id: row.work_id,
      slug: row.slug,
      title: row.title,
      kind: row.kind,
      work_status: row.work_status,
      cover_url: row.cover_id ? `${mediaBaseUrl}/media/${row.cover_id}` : null,
      is_adult: Boolean(row.is_adult_work) || isAdultWork(row),
      library_status: row.status,
      favorite: Boolean(row.favorite),
      following: Boolean(row.following),
      updated_at: row.updated_at
    }));

  return json({ ok: true, items }, { headers: { 'Cache-Control': 'private, no-store', Vary: 'Authorization' } });
};

export const POST = async ({ request, platform }: any) => {
  const auth = await verifyMihonAuth(request, platform?.env);
  if (!auth.authenticated || !auth.user) {
    return json({ error: auth.error || 'Autenticação necessária.' }, { status: 401 });
  }
  if (!auth.scopes?.includes('library:sync') && !auth.scopes?.includes('progress:sync')) {
    return json({ error: 'Escopo library:sync necessário.' }, { status: 403 });
  }

  let body;
  try {
    body = syncLibSchema.parse(await request.json());
  } catch {
    return json({ error: 'Dados de biblioteca inválidos.' }, { status: 400 });
  }

  const wRes = await executePostgresSql(
    `SELECT id, content_rating, age_rating, ${workIsAdultSql('w')} AS is_adult_work FROM public.works w WHERE w.id = $1::uuid AND w.published IS NOT FALSE LIMIT 1;`,
    [body.work_id],
    platform?.env
  );
  const work = wRes.rows?.[0];
  if (!work) return json({ error: 'Obra não encontrada.' }, { status: 404 });
  if ((Boolean(work.is_adult_work) || isAdultWork(work)) && auth.ageStatus !== 'ADULT') {
    return json({ error: 'Conteúdo adulto (+18) restrito.' }, { status: 403 });
  }

  if (body.remove) {
    await executePostgresSql(
      `DELETE FROM public.library WHERE user_id = $1::uuid AND work_id = $2::uuid;`,
      [auth.user.id, body.work_id],
      platform?.env
    );
    return json({ ok: true, removed: true }, { headers: { 'Cache-Control': 'private, no-store' } });
  }

  const res = await executePostgresSql(
    `INSERT INTO public.library (user_id, work_id, status, favorite, following, updated_at)
     VALUES ($1::uuid, $2::uuid, $3, $4, $5, now())
     ON CONFLICT (user_id, work_id) DO UPDATE
     SET status = COALESCE($6, public.library.status),
         favorite = COALESCE($7, public.library.favorite),
         following = COALESCE($8, public.library.following),
         updated_at = now()
     RETURNING work_id, status, favorite, following, updated_at;`,
    [
      auth.user.id,
      body.work_id,
      body.status || 'READING',
      body.favorite ?? true,
      body.following ?? true,
      body.status ?? null,
      body.favorite ?? null,
      body.following ?? null
    ],
    platform?.env
  );

  return json({ ok: true, entry: res.rows?.[0] || null }, { headers: { 'Cache-Control': 'private, no-store' } });
};
