import { json } from '@sveltejs/kit';
import { verifyMihonAuth, recordMihonTokenRevocation } from '$lib/server/mihon';
import { executePostgresSql } from '$lib/server/postgres';

export const GET = async ({ request, platform }: any) => {
  const auth = await verifyMihonAuth(request, platform?.env);
  if (!auth.authenticated || !auth.user) {
    return json({ error: auth.error || 'Autenticação necessária.' }, { status: 401 });
  }

  const res = await executePostgresSql(
    `SELECT id, device_name, client_kind, scopes, created_at, last_used_at, expires_at
     FROM public.mihon_tokens
     WHERE user_id = $1::uuid
       AND revoked = false
       AND (expires_at IS NULL OR expires_at > now())
     ORDER BY COALESCE(last_used_at, created_at) DESC
     LIMIT 30;`,
    [auth.user.id],
    platform?.env
  );

  return json(
    {
      ok: true,
      sessions: (res.rows || []).map((s: any) => ({
        id: s.id,
        device_name: s.device_name || 'Dispositivo Android',
        client_kind: s.client_kind || 'mihon_extension',
        scopes: Array.isArray(s.scopes) ? s.scopes : [],
        created_at: s.created_at,
        last_used_at: s.last_used_at,
        expires_at: s.expires_at,
        is_current: s.id === auth.tokenId
      }))
    },
    { headers: { 'Cache-Control': 'private, no-store', Vary: 'Authorization' } }
  );
};

export const DELETE = async ({ request, url, platform }: any) => {
  const auth = await verifyMihonAuth(request, platform?.env);
  if (!auth.authenticated || !auth.user) {
    return json({ error: auth.error || 'Autenticação necessária.' }, { status: 401 });
  }

  const targetId = url.searchParams.get('id')?.trim() || '';
  if (!/^[0-9a-f-]{36}$/i.test(targetId)) {
    return json({ error: 'Identificador de sessão inválido.' }, { status: 400 });
  }

  const upd = await executePostgresSql<{ token_hash: string }>(
    `UPDATE public.mihon_tokens
     SET revoked = true, revoked_at = now()
     WHERE id = $1::uuid AND user_id = $2::uuid AND revoked = false
     RETURNING token_hash;`,
    [targetId, auth.user.id],
    platform?.env
  );

  const hash = upd.rows?.[0]?.token_hash;
  if (hash && platform?.env?.COVER_THUMBNAILS) {
    await recordMihonTokenRevocation(hash, platform.env.COVER_THUMBNAILS).catch(() => {});
  }

  return json({ ok: true, revoked: Boolean(hash) }, { headers: { 'Cache-Control': 'private, no-store' } });
};
