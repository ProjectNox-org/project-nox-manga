import { json } from '@sveltejs/kit';
import { member } from '$lib/server/db';
import { generateMihonToken, invalidateMihonTokenCache, recordMihonTokenRevocation } from '$lib/server/mihon';
import { executePostgresSql } from '$lib/server/postgres';

export const GET = async ({ locals, platform }) => {
  const userId = member(locals);

  try {
    const res = await executePostgresSql(
      `SELECT id, device_name, created_at, expires_at 
       FROM public.mihon_tokens 
       WHERE user_id = $1 AND revoked = false 
       ORDER BY created_at DESC;`,
      [userId],
      platform?.env
    );
    return json({ tokens: res.rows || [] });
  } catch {
    return json({ error: 'Erro ao carregar tokens' }, { status: 500 });
  }
};

export const POST = async ({ request, locals, platform }) => {
  const userId = member(locals);

  const statusRes = await executePostgresSql<{ suspended: boolean }>(
    `SELECT COALESCE(ar.suspended, false) AS suspended
     FROM public.members m
     LEFT JOIN public.access_roles ar ON ar.user_id = m.id
     WHERE m.id = $1::uuid
     LIMIT 1;`,
    [userId],
    platform?.env
  ).catch(() => ({ rows: [] as Array<{ suspended: boolean }> }));
  if (statusRes.rows?.[0]?.suspended) {
    return json({ error: 'Conta suspensa não pode gerar tokens.' }, { status: 403 });
  }

  let deviceName = 'Mihon App';
  try {
    const body = await request.json();
    if (body.device_name && typeof body.device_name === 'string') {
      deviceName = body.device_name.slice(0, 50);
    }
  } catch {
    // Body optional
  }

  try {
    const { token, expiresAt } = await generateMihonToken(userId, deviceName, platform?.env);
    return json({ token, expires_at: expiresAt });
  } catch (err) {
    return json({ error: (err as Error).message || 'Erro ao gerar token' }, { status: 500 });
  }
};

export const DELETE = async ({ request, locals, platform }) => {
  const userId = member(locals);

  let tokenId: string;
  try {
    const body = await request.json();
    tokenId = body.id;
  } catch {
    return json({ error: 'ID do token é obrigatório' }, { status: 400 });
  }

  if (!tokenId || typeof tokenId !== 'string' || !/^[0-9a-f-]{36}$/i.test(tokenId)) {
    return json({ error: 'ID do token inválido.' }, { status: 400 });
  }

  try {
    const res = await executePostgresSql(
      `UPDATE public.mihon_tokens SET revoked = true WHERE id = $1 AND user_id = $2 RETURNING token_hash;`,
      [tokenId, userId],
      platform?.env
    );
    const tokenHash = res.rows?.[0]?.token_hash;
    if (!tokenHash) {
      return json({ error: 'Token não encontrado ou não autorizado' }, { status: 404 });
    }
    invalidateMihonTokenCache();
    if (platform?.env?.COVER_THUMBNAILS) {
      await recordMihonTokenRevocation(tokenHash, platform.env.COVER_THUMBNAILS);
    }
    return json({ ok: true });
  } catch {
    return json({ error: 'Erro ao revogar token' }, { status: 500 });
  }
};
