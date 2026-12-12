import { json } from '@sveltejs/kit';
import { revokeMihonTokenByRaw } from '$lib/server/mihon-auth';

export const POST = async ({ request, platform }: any) => {
  const authHeader = request.headers.get('Authorization') || '';
  const match = authHeader.match(/^Bearer\s+([A-Za-z0-9_.-]+)$/i);
  if (!match) {
    return json({ error: 'Token ausente.' }, { status: 401, headers: { 'Cache-Control': 'private, no-store' } });
  }

  await revokeMihonTokenByRaw(match[1], platform?.env);
  return json({ ok: true, revoked: true }, { headers: { 'Cache-Control': 'private, no-store' } });
};
