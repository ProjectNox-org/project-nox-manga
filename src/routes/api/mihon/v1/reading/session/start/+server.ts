import { json } from '@sveltejs/kit';
import { z } from 'zod';
import { verifyMihonAuth, hashToken } from '$lib/server/mihon';
import { executePostgresSql } from '$lib/server/postgres';
import { isAdultWork } from '$lib/adult-classification';
import { workIsAdultSql } from '$lib/server/adult-classification';
import { requiredReadingDwellSeconds, requiredReadingHeartbeats } from '$lib/server/mihon-v1';

const startSchema = z.object({
  chapter_id: z.string().uuid(),
  page: z.number().int().min(1).max(5000).default(1)
});

export const POST = async ({ request, platform }: any) => {
  const auth = await verifyMihonAuth(request, platform?.env);
  if (!auth.authenticated || !auth.user) {
    return json({ error: auth.error || 'Não autenticado.' }, { status: 401 });
  }
  if (auth.clientKind === 'mihon_extension' || auth.clientKind === 'komikku_extension' || !auth.scopes?.includes('xp:claim')) {
    return json(
      {
        ok: false,
        xp_eligible: false,
        error: 'Sessões de XP são desativadas na extensão Mihon para proteção antifraude.'
      },
      { status: 403, headers: { 'Cache-Control': 'private, no-store' } }
    );
  }

  let body;
  try {
    body = startSchema.parse(await request.json());
  } catch {
    return json({ error: 'Payload inválido.' }, { status: 400 });
  }

  const chRes = await executePostgresSql<{
    id: string;
    total_pages: number;
    kind: string | null;
    content_rating: string | null;
    age_rating: number | null;
    is_adult_work: boolean;
  }>(
    `SELECT c.id, w.kind, w.content_rating, w.age_rating,
            ${workIsAdultSql('w')} AS is_adult_work,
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
  if ((Boolean(ch.is_adult_work) || isAdultWork(ch)) && auth.ageStatus !== 'ADULT') {
    return json({ error: 'Conteúdo adulto (+18) restrito.' }, { status: 403 });
  }

  const totalPages = Math.max(1, Number(ch.total_pages || 1));
  const clampedPage = Math.min(body.page, totalPages);
  const rawBytes = new Uint8Array(24);
  crypto.getRandomValues(rawBytes);
  const sessionToken = `nox_rs_${Array.from(rawBytes).map((b) => b.toString(16).padStart(2, '0')).join('')}`;
  const sessionHash = await hashToken(sessionToken);

  // Enforce single active reading session per user so parallel multi-tab/multi-device dwell overlap fails
  await executePostgresSql(
    `UPDATE public.mihon_reading_sessions
     SET expires_at = now()
     WHERE user_id = $1::uuid
       AND completed_at IS NULL
       AND expires_at > now()
       AND chapter_id <> $2::uuid;`,
    [auth.user.id, body.chapter_id],
    platform?.env
  ).catch(() => {});

  await executePostgresSql(
    `INSERT INTO public.mihon_reading_sessions (
       user_id, chapter_id, token_id, session_token_hash, client_kind,
       total_pages, max_page_seen, heartbeat_count, started_at, last_heartbeat_at, expires_at
     ) VALUES (
       $1::uuid, $2::uuid, $3::uuid, $4, $5,
       $6, $7, 0, now(), now(), now() + interval '2 hours'
     );`,
    [
      auth.user.id,
      body.chapter_id,
      auth.tokenId || null,
      sessionHash,
      auth.clientKind || 'nox_app',
      totalPages,
      clampedPage
    ],
    platform?.env
  );

  return json(
    {
      ok: true,
      session_token: sessionToken,
      chapter_id: body.chapter_id,
      work_kind: ch.kind || 'MANGA',
      total_pages: totalPages,
      min_dwell_seconds: requiredReadingDwellSeconds(totalPages, ch.kind),
      min_heartbeats: requiredReadingHeartbeats(totalPages)
    },
    { headers: { 'Cache-Control': 'private, no-store' } }
  );
};
