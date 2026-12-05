import { json, error } from '@sveltejs/kit';
import { invalidateRankingCache } from '$lib/server/ranking-cache';
import { adminAuxPanelCache } from '$lib/server/admin-cache';
import { getLevelFromXp, hallOfFameTitle } from '$lib/levels';
import { executeYugabyteSql, withYugabyteTransaction } from '$lib/server/yugabyte';
import { SEASON_STATUS_SQL, SEASONS_LOCK_SQL } from '$lib/server/seasons-admin';

const RULES_TEXT =
  'Pontos de Temporada, Nível e saldo de XP são zerados a cada ciclo trimestral (90 dias). Cosméticos comprados na Loja Cósmica e títulos exclusivos do Hall da Fama são permanentes.';

export const POST = async ({ request, locals, platform }: any) => {
  if (locals.role !== 'ADMIN') {
    error(403, 'Acesso restrito a administradores.');
  }

  const body = await request.json().catch(() => ({}));
  const confirmation = String(body.confirmation || '').trim();

  if (confirmation !== 'RESETAR XP') {
    error(400, 'Confirmação incorreta. Você deve digitar exatamente "RESETAR XP".');
  }
  // M27 B27-007: the client names the season it is closing; a second click finds another active season → 409.
  const expectedSeasonId = String(body.season_id || '').trim();
  if (!expectedSeasonId) error(400, 'Informe a temporada que está sendo encerrada.');

  // Safety guard: Automated and live resets are locked by default
  const isResetAllowed =
    platform?.env?.SEASON_RESET_ENABLED === 'true' ||
    process.env.SEASON_RESET_ENABLED === 'true';

  if (!isResetAllowed) {
    return json(
      {
        ok: false,
        error:
          'SEGURANÇA ATIVA: O reset real de XP está bloqueado no ambiente (SEASON_RESET_ENABLED=false). Nenhuma alteração foi realizada no banco.'
      },
      { status: 403 }
    );
  }

  const platformEnv = platform?.env;

  // B-034: on PG18 production the season tables do not exist yet; refuse before touching members' XP.
  const installed = await executeYugabyteSql(
    `SELECT to_regclass('public.seasons') IS NOT NULL AND to_regclass('public.season_winners') IS NOT NULL
            AND to_regclass('public.season_resets') IS NOT NULL AS ok;`,
    [],
    platformEnv
  );
  if (!installed.rows[0]?.ok) {
    error(503, 'As tabelas de temporada não estão instaladas neste banco (migração pendente). Nenhum XP foi alterado.');
  }

  // M27: one transaction under the seasons lock — a failure halfway no longer leaves XP zeroed without the
  // season closed (or a podium without the reset record), and two simultaneous clicks run one after the other.
  let out: { status: number; body: any };
  try {
    out = await withYugabyteTransaction(platformEnv, async (client) => {
      await client.query(SEASONS_LOCK_SQL);
      const activeSeasonRes = await client.query(
        `SELECT * FROM public.seasons WHERE is_active = true ORDER BY number DESC LIMIT 1 FOR UPDATE`
      );
      const activeSeason = activeSeasonRes.rows[0] || null;
      if (!activeSeason) return { status: 409, body: { ok: false, error: 'Não há temporada ativa para encerrar.' } };
      if (activeSeason.id !== expectedSeasonId)
        return { status: 409, body: { ok: false, error: `A temporada ${expectedSeasonId} já foi encerrada. Nada foi alterado.` } };
      const done = await client.query(`SELECT 1 FROM public.season_resets WHERE season_id = $1 LIMIT 1`, [activeSeason.id]);
      if (done.rows[0]) return { status: 409, body: { ok: false, error: `A temporada ${activeSeason.id} já tem reset registrado. Nada foi alterado.` } };
      const seasonId = activeSeason.id;

      // Podium: same tie-break as the public ranking; suspended members get no Hall of Fame prize (M27 B27-015).
      const topContendersRes = await client.query(
        `SELECT m.id, m.username, m.display_name, m.season_xp, m.avatar_id, m.avatar_crop, m.avatar_frame_id, m.name_color
         FROM public.members m
         LEFT JOIN public.access_roles ar ON ar.user_id = m.id
         WHERE m.season_xp > 0 AND m.is_test = false AND COALESCE(ar.suspended, false) = false
         ORDER BY m.season_xp DESC, m.created_at ASC, m.id ASC
         LIMIT 3`
      );
      const topContenders = topContendersRes.rows || [];

      for (let i = 0; i < topContenders.length; i++) {
        const winner = topContenders[i];
        const place = i + 1;
        const titleObj = hallOfFameTitle(Number(activeSeason.number), place as 1 | 2 | 3, activeSeason.name || `Temporada ${activeSeason.number}`);
        await client.query(
          `INSERT INTO public.season_winners (
            season_id, place, user_id, username, display_name, avatar_id, avatar_crop,
            avatar_frame_id, name_color, season_xp, final_level, equipped_title
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
          ON CONFLICT (season_id, place) DO NOTHING`,
          [
            seasonId, place, winner.id, winner.username, winner.display_name, winner.avatar_id,
            JSON.stringify(winner.avatar_crop || {}), winner.avatar_frame_id, winner.name_color,
            winner.season_xp, getLevelFromXp(winner.season_xp || 0), titleObj.name
          ]
        );
        // The Hall of Fame titles live only in levels.ts (no migration seeds them): register the item first,
        // archived and unpurchasable like the achievement titles, or member_inventory's FK aborts the reset.
        await client.query(
          `INSERT INTO public.shop_items (id, name, description, kind, rarity, price_xp, is_active, status, style_data)
           VALUES ($1, $2, $3, 'TITLE', $4, 0, false, 'ARCHIVED', jsonb_build_object('badge_color', $5::text, 'min_level', 1))
           ON CONFLICT (id) DO NOTHING`,
          [titleObj.id, titleObj.name, titleObj.description, String(titleObj.tier).toUpperCase(), titleObj.color]
        );
        await client.query(
          `INSERT INTO public.member_inventory (user_id, item_id, origin, acquired_at)
           VALUES ($1, $2, 'EVENT', now())
           ON CONFLICT (user_id, item_id) DO NOTHING`,
          [winner.id, titleObj.id]
        );
        await client.query(`UPDATE public.members SET equipped_title_id = $1 WHERE id = $2`, [titleObj.id, winner.id]);
      }

      const affectedRes = await client.query(
        `SELECT count(*)::int AS cnt, coalesce(sum(season_xp), 0)::bigint AS total_xp
         FROM public.members WHERE season_xp > 0 AND is_test = false`
      );
      const totalMembersReset = affectedRes.rows[0]?.cnt || 0;
      const totalSeasonXpReset = Number(affectedRes.rows[0]?.total_xp || 0);

      await client.query(
        `INSERT INTO public.season_resets (
          season_id, admin_user_id, admin_email, total_members_reset, total_season_xp_reset, notes
        ) VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          seasonId, locals.user?.id, locals.user?.email || 'admin@nox.internal', totalMembersReset, totalSeasonXpReset,
          `Reset da ${activeSeason.name || seasonId} executado. Níveis e XP zerados para o novo ciclo.`
        ]
      );

      await client.query(`UPDATE public.members SET equipped_title_id = NULL WHERE equipped_title_id LIKE 'titulo-nv%'`);
      await client.query(`UPDATE public.members SET xp = 0, season_xp = 0 WHERE xp > 0 OR season_xp > 0`);
      await client.query(`UPDATE public.seasons SET is_active = false WHERE id = $1`, [seasonId]);

      // Next season: the earliest scheduled one (B27-004) if the Líder created it, otherwise a new 90-day season.
      const scheduled = await client.query(
        `SELECT s.id FROM public.seasons s WHERE (${SEASON_STATUS_SQL}) = 'agendada' ORDER BY s.starts_at ASC, s.number ASC LIMIT 1`
      );
      let nextSeasonId: string;
      if (scheduled.rows[0]) {
        nextSeasonId = scheduled.rows[0].id;
        await client.query(`UPDATE public.seasons SET is_active = true, starts_at = LEAST(starts_at, now()) WHERE id = $1`, [nextSeasonId]);
      } else {
        const n = await client.query(`SELECT COALESCE(max(number), 0) + 1 AS n FROM public.seasons`);
        const nextNumber = Number(n.rows[0].n);
        nextSeasonId = `season_${nextNumber}`;
        await client.query(
          `INSERT INTO public.seasons (id, name, number, starts_at, ends_at, is_active, rules_text)
           VALUES ($1, $2, $3, now(), now() + interval '90 days', true, $4)`,
          [nextSeasonId, `Temporada ${nextNumber} — O Despertar das Estrelas`, nextNumber, RULES_TEXT]
        );
      }

      const result = {
        ok: true,
        season_reset: seasonId,
        next_season: nextSeasonId,
        total_members_reset: totalMembersReset,
        total_season_xp_reset: totalSeasonXpReset,
        winners: topContenders.map((w: any) => w.id)
      };
      await client.query(
        `INSERT INTO public.audit_log (actor_id, action, target_id, metadata) VALUES ($1::uuid, 'season_reset', NULL, $2::jsonb)`,
        [locals.user?.id, JSON.stringify(result)]
      );
      return { status: 200, body: result };
    });
  } catch (e: any) {
    console.error('[SEASON_RESET_FAIL]', e?.message || e);
    return json({ ok: false, error: 'O reset falhou e foi desfeito por inteiro. Nenhum XP foi alterado.' }, { status: 503 });
  }

  if (out.status === 200) {
    invalidateRankingCache();
    adminAuxPanelCache.clear();
  }
  return json(out.body, { status: out.status });
};
