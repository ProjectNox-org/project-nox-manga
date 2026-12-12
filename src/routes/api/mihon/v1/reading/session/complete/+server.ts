import { json } from '@sveltejs/kit';
import { z } from 'zod';
import { verifyMihonAuth } from '$lib/server/mihon';
import { executePostgresSql } from '$lib/server/postgres';
import { isAdultWork } from '$lib/adult-classification';
import { claimValidatedReadingXp } from '$lib/server/mihon-v1';

const completeSchema = z.object({
  chapter_id: z.string().uuid(),
  session_token: z.string().min(16).max(200),
  page: z.number().int().min(1).max(5000)
});

export const POST = async ({ request, platform }: any) => {
  const auth = await verifyMihonAuth(request, platform?.env);
  if (!auth.authenticated || !auth.user) {
    return json({ error: auth.error || 'Não autenticado.' }, { status: 401 });
  }
  if (auth.clientKind === 'mihon_extension' || auth.clientKind === 'komikku_extension' || !auth.scopes?.includes('xp:claim')) {
    return json(
      { ok: true, awarded: false, xp_gained: 0, reason: 'mihon_extension_xp_disabled' },
      { status: 403, headers: { 'Cache-Control': 'private, no-store' } }
    );
  }

  let body;
  try {
    body = completeSchema.parse(await request.json());
  } catch {
    return json({ error: 'Payload inválido.' }, { status: 400 });
  }

  const chRes = await executePostgresSql<{
    id: string;
    work_id: string;
    kind: string | null;
    total_pages: number;
    content_rating: string | null;
    age_rating: number | null;
  }>(
    `SELECT c.id, c.work_id, w.kind, w.content_rating, w.age_rating,
            (SELECT count(*)::int FROM public.pages p WHERE p.chapter_id = c.id) AS total_pages
     FROM public.chapters c
     JOIN public.works w ON w.id = c.work_id
     WHERE c.id = $1::uuid AND c.published_at IS NOT NULL AND w.published IS NOT FALSE
     LIMIT 1;`,
    [body.chapter_id],
    platform?.env
  );

  const ch = chRes.rows?.[0];
  if (!ch) return json({ error: 'Capítulo não encontrado.' }, { status: 404 });
  if (isAdultWork(ch) && auth.ageStatus !== 'ADULT') {
    return json({ error: 'Conteúdo adulto (+18) restrito.' }, { status: 403 });
  }

  const totalPages = Math.max(1, Number(ch.total_pages || 1));
  const clampedPage = Math.min(body.page, totalPages);

  if (clampedPage >= totalPages) {
    await executePostgresSql(
      `INSERT INTO public.reading (user_id, chapter_id, page, max_page, started_at, updated_at, completed_at)
       VALUES ($1::uuid, $2::uuid, $3, $3, now(), now(), now())
       ON CONFLICT (user_id, chapter_id) DO UPDATE
       SET page = GREATEST(public.reading.page, EXCLUDED.page),
           max_page = GREATEST(public.reading.max_page, EXCLUDED.max_page),
           completed_at = COALESCE(public.reading.completed_at, now()),
           updated_at = now();`,
      [auth.user.id, ch.id, clampedPage],
      platform?.env
    ).catch(() => {});
  }

  const xpResult = await claimValidatedReadingXp(
    {
      userId: auth.user.id,
      chapterId: ch.id,
      workId: ch.work_id,
      workKind: ch.kind,
      sessionToken: body.session_token,
      finalPage: clampedPage,
      totalPages,
      clientKind: auth.clientKind || 'nox_app',
      scopes: auth.scopes || []
    },
    platform?.env
  );

  return json(xpResult, { headers: { 'Cache-Control': 'private, no-store' } });
};
