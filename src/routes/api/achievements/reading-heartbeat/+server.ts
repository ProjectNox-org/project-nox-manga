import { json } from '@sveltejs/kit';
import { z } from 'zod';
import { executeYugabyteSql } from '$lib/server/yugabyte';

const heartbeatSchema = z.object({
  chapterId: z.string().uuid(),
  sessionToken: z.string().trim().min(8).max(120),
  page: z.number().int().min(1).max(5000).default(1)
});

export const POST = async ({ locals, request, platform }: any) => {
  if (!locals.user?.id) {
    return json({ error: 'Não autenticado' }, { status: 401 });
  }

  let body;
  try {
    body = heartbeatSchema.parse(await request.json());
  } catch {
    return json({ error: 'Payload de leitura inválido.' }, { status: 400 });
  }

  const res = await executeYugabyteSql<{ result: any }>(
    `SELECT public.record_reading_heartbeat($1::uuid, $2::uuid, $3::text, $4::int, 'web') AS result;`,
    [locals.user.id, body.chapterId, body.sessionToken, body.page],
    platform?.env
  );

  const result = res.rows?.[0]?.result || { ok: false, credited_seconds: 0 };
  return json(result, { headers: { 'cache-control': 'private, no-store' } });
};
