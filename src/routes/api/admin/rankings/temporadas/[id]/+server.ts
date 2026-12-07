import { json } from '@sveltejs/kit';
import { withPostgresTransaction } from '$lib/server/postgres';
import { adminAuxPanelCache } from '$lib/server/admin-cache';
import { findOverlap, SEASON_STATUS_SQL, SEASONS_LOCK_SQL, validateSeasonInput } from '$lib/server/seasons-admin';

// M27 B27-006/008: only a scheduled season (never active, not closed) can be edited. Active and closed seasons
// are read-only: reopening a closed one is refused because its XP was zeroed and its podium already paid.
export const PATCH = async ({ locals, params, request, platform }: any) => {
  if (!locals.user || locals.role !== 'ADMIN') return json({ error: 'Só o Líder pode alterar temporadas.' }, { status: 403 });
  const body = await request.json().catch(() => null);
  try {
    const out = await withPostgresTransaction(platform?.env, async (client) => {
      await client.query(SEASONS_LOCK_SQL);
      const cur = await client.query(
        `SELECT s.id, s.name, s.starts_at, s.ends_at, s.rules_text, ${SEASON_STATUS_SQL} AS status FROM public.seasons s WHERE s.id = $1`,
        [String(params.id || '')]
      );
      const before = cur.rows[0];
      if (!before) return { status: 404, body: { error: 'Temporada não encontrada.' } };
      if (before.status === 'encerrada')
        return { status: 409, body: { error: 'Temporada encerrada não pode ser reaberta nem alterada: o XP já foi zerado e o pódio pago. Agende uma nova temporada.' } };
      if (before.status === 'ativa')
        return { status: 409, body: { error: 'A temporada ativa não pode ser alterada. Encerre-a pelo reset ou edite uma temporada agendada.' } };
      if (body?.is_active !== undefined || body?.reabrir !== undefined)
        return { status: 409, body: { error: 'Uma temporada só é ativada pelo encerramento da atual.' } };
      const v = validateSeasonInput(body);
      if (!v.ok) return { status: 400, body: { error: v.error } };
      const clash = await findOverlap(client, v.value, before.id);
      if (clash) return { status: 409, body: { error: `O período se sobrepõe à temporada "${clash.name}".` } };
      await client.query(
        `UPDATE public.seasons SET name = $2, starts_at = $3::timestamptz, ends_at = $4::timestamptz, rules_text = COALESCE(NULLIF($5, ''), rules_text) WHERE id = $1`,
        [before.id, v.value.name, v.value.startsAt.toISOString(), v.value.endsAt.toISOString(), v.value.rulesText]
      );
      const after = { name: v.value.name, starts_at: v.value.startsAt, ends_at: v.value.endsAt, rules_text: v.value.rulesText || before.rules_text };
      await client.query(
        `INSERT INTO public.audit_log (actor_id, action, target_id, metadata) VALUES ($1::uuid, 'season_updated', NULL, $2::jsonb)`,
        [locals.user.id, JSON.stringify({ season_id: before.id, before: { name: before.name, starts_at: before.starts_at, ends_at: before.ends_at, rules_text: before.rules_text }, after })]
      );
      return { status: 200, body: { ok: true } };
    });
    if (out.status === 200) adminAuxPanelCache.clear();
    return json(out.body, { status: out.status });
  } catch (e: any) {
    console.error('[SEASON_UPDATE_FAIL]', e?.message || e);
    return json({ error: 'Não foi possível alterar a temporada agora. Nada foi alterado.' }, { status: 503 });
  }
};
