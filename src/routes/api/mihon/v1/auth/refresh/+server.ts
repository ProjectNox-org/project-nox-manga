import { json } from '@sveltejs/kit';
import { z } from 'zod';
import { refreshMihonTokens } from '$lib/server/mihon-auth';

const refreshSchema = z.object({
  refresh_token: z.string().min(20).max(200)
});

export const POST = async ({ request, platform }: any) => {
  let body;
  try {
    body = refreshSchema.parse(await request.json());
  } catch {
    return json(
      { error: 'Refresh token inválido.' },
      { status: 400, headers: { 'Cache-Control': 'private, no-store' } }
    );
  }

  const res = await refreshMihonTokens(body.refresh_token, platform?.env);
  if (!res.ok) {
    return json(
      { error: res.error },
      { status: res.status, headers: { 'Cache-Control': 'private, no-store' } }
    );
  }

  return json(res, { headers: { 'Cache-Control': 'private, no-store' } });
};
