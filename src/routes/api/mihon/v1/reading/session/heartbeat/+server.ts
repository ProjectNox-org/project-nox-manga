import { json } from '@sveltejs/kit';
import { z } from 'zod';
import { verifyMihonAuth, hashToken } from '$lib/server/mihon';
import { executePostgresSql } from '$lib/server/postgres';

const hbSchema = z.object({
  chapter_id: z.string().uuid(),
  session_token: z.string().min(16).max(200),
  page: z.number().int().min(1).max(5000)
});

export const POST = async ({ request, platform }: any) => {
  const auth = await verifyMihonAuth(request, platform?.env);
  if (!auth.authenticated || !auth.user) {
    return json({ error: 'Não autenticado.' }, { status: 401 });
  }
  if (auth.clientKind === 'mihon_extension' || auth.clientKind === 'komikku_extension' || !auth.scopes?.includes('xp:claim')) {
    return json({ ok: false, error: 'Cliente não elegível para sessão de XP.' }, { status: 403 });
  }

  let body;
  try {
    body = hbSchema.parse(await request.json());
  } catch {
    return json({ error: 'Payload inválido.' }, { status: 400 });
  }

  const sessionHash = await hashToken(body.session_token);
  const res = await executePostgresSql<{
    id: string;
    max_page_seen: number;
    heartbeat_count: number;
    elapsed_sec: number;
  }>(
    `UPDATE public.mihon_reading_sessions
     SET max_page_seen = LEAST(total_pages, GREATEST(max_page_seen, $4::int)),
         heartbeat_count = CASE
           WHEN last_heartbeat_at <= now() - interval '5 seconds' THEN heartbeat_count + 1
           ELSE heartbeat_count
         END,
         last_heartbeat_at = now()
     WHERE user_id = $1::uuid
       AND chapter_id = $2::uuid
       AND session_token_hash = $3
       AND completed_at IS NULL
       AND expires_at > now()
     RETURNING id, max_page_seen, heartbeat_count, extract(epoch FROM (now() - started_at))::int AS elapsed_sec;`,
    [auth.user.id, body.chapter_id, sessionHash, body.page],
    platform?.env
  );

  const row = res.rows?.[0];
  if (!row) {
    return json({ error: 'Sessão de leitura inválida ou expirada.' }, { status: 404 });
  }

  await executePostgresSql(
    `SELECT public.record_reading_heartbeat($1::uuid, $2::uuid, $3::text, $4::int, 'mihon') AS result;`,
    [auth.user.id, body.chapter_id, sessionHash.slice(0, 64), row.max_page_seen],
    platform?.env
  ).catch(() => {});

  return json(
    {
      ok: true,
      max_page_seen: row.max_page_seen,
      heartbeat_count: row.heartbeat_count,
      elapsed_seconds: row.elapsed_sec
    },
    { headers: { 'Cache-Control': 'private, no-store' } }
  );
};
