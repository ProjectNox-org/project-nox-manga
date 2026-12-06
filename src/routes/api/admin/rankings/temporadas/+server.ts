import { json } from '@sveltejs/kit';
import { withYugabyteTransaction } from '$lib/server/yugabyte';
import { adminAuxPanelCache } from '$lib/server/admin-cache';
import { findOverlap, SEASON_RULES_DEFAULT, SEASONS_LOCK_SQL, validateSeasonInput } from '$lib/server/seasons-admin';

// M27 B27-004/005: Líder schedules a season. Created inactive when an active season already exists;
// if the database has no active season yet, the newly created season starts active (bootstrap).
export const POST = async ({ locals, request, platform }: any) => {
  if (!locals.user || locals.role !== 'ADMIN') return json({ error: 'Só o Líder pode criar temporadas.' }, { status: 403 });
  const body = await request.json().catch(() => null);
  const v = validateSeasonInput(body);
  if (!v.ok) return json({ error: v.error }, { status: 400 });
  try {
    const out = await withYugabyteTransaction(platform?.env, async (client) => {
      await client.query(SEASONS_LOCK_SQL);
      const clash = await findOverlap(client, v.value, null);
      if (clash) return { status: 409, body: { error: `O período se sobrepõe à temporada "${clash.name}".` } };
      const activeRes = await client.query(`SELECT 1 FROM public.seasons WHERE is_active = true LIMIT 1`);
      const shouldActivate = !activeRes.rows[0] && v.value.startsAt.getTime() <= Date.now() && v.value.endsAt.getTime() > Date.now();
      const { rows } = await client.query(`SELECT COALESCE(max(number), 0) + 1 AS n FROM public.seasons`);
      const n = Number(rows[0].n);
      const id = `season_${n}`;
      await client.query(
        `INSERT INTO public.seasons (id, name, number, starts_at, ends_at, is_active, rules_text)
         VALUES ($1, $2, $3, $4::timestamptz, $5::timestamptz, $7,
                 -- rules_text is NOT NULL: an empty field inherits the latest season's text
                 COALESCE(NULLIF($6, ''), (SELECT rules_text FROM public.seasons ORDER BY number DESC LIMIT 1), $8))`,
        [id, v.value.name, n, v.value.startsAt.toISOString(), v.value.endsAt.toISOString(), v.value.rulesText, shouldActivate, SEASON_RULES_DEFAULT]
      );
      await client.query(
        `INSERT INTO public.audit_log (actor_id, action, target_id, metadata) VALUES ($1::uuid, 'season_created', NULL, $2::jsonb)`,
        [locals.user.id, JSON.stringify({ season_id: id, name: v.value.name, starts_at: v.value.startsAt, ends_at: v.value.endsAt, is_active: shouldActivate })]
      );
      return { status: 201, body: { ok: true, id, number: n, is_active: shouldActivate } };
    });
    if (out.status === 201) adminAuxPanelCache.clear();
    return json(out.body, { status: out.status });
  } catch (e: any) {
    console.error('[SEASON_CREATE_FAIL]', e?.message || e);
    return json({ error: 'Não foi possível criar a temporada agora. Nada foi alterado.' }, { status: 503 });
  }
};
