import { invalidateRankingCache } from '$lib/server/ranking-cache';
import { adminAuxPanelCache } from '$lib/server/admin-cache';
import { getLevelFromXp, hallOfFameTitle } from '$lib/levels';
import { executePostgresSql, withPostgresTransaction } from '$lib/server/postgres';

// M27: shared rules for the admin season screens. Times are stored as timestamptz; the panel shows them in
// America/Sao_Paulo (the site's timezone) and accepts naive "YYYY-MM-DDTHH:mm" as Brasília time.

export const SEASON_TZ = 'America/Sao_Paulo';
export const SEASON_CYCLE_MONTHS = 6;
export const SEASON_RULES_DEFAULT =
  'Pontos de Temporada (season_xp) são zerados a cada ciclo semestral (6 meses). Seu XP Geral (lifetime_xp), saldo da Loja e cosméticos adquiridos na Loja Cósmica e títulos do Hall da Fama são permanentes.';

// Same order as the public /ranking (ranking/+page.server.ts): seasonal XP only (never shop balance xp),
// then the older account, then id.
export const RANK_XP_SQL = 'COALESCE(m.season_xp, 0)';
export const RANK_ORDER_SQL = `${RANK_XP_SQL} DESC, m.created_at ASC, m.id ASC`;

// agendada = never active and not closed; encerrada = has a reset record or its end passed while inactive.
export const SEASON_STATUS_SQL = `CASE WHEN s.is_active THEN 'ativa'
  WHEN EXISTS (SELECT 1 FROM public.season_resets r WHERE r.season_id = s.id) OR s.ends_at <= now() THEN 'encerrada'
  ELSE 'agendada' END`;

const MAX_DAYS = 366;

/** Brasília has no DST since 2019, so a naive local time is always -03:00. */
export function parseSeasonDate(value: unknown): Date | null {
  const s = String(value ?? '').trim();
  if (!s) return null;
  const withZone = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(s) ? `${s}${s.length === 16 ? ':00' : ''}-03:00` : s;
  const d = new Date(withZone);
  return Number.isNaN(d.getTime()) ? null : d;
}

export type SeasonInput = { name: string; startsAt: Date; endsAt: Date; rulesText: string };

export function validateSeasonInput(body: any): { ok: true; value: SeasonInput } | { ok: false; error: string } {
  const name = String(body?.name ?? '').trim();
  if (name.length < 3 || name.length > 80) return { ok: false, error: 'O nome precisa ter de 3 a 80 caracteres.' };
  const startsAt = parseSeasonDate(body?.starts_at);
  const endsAt = parseSeasonDate(body?.ends_at);
  if (!startsAt || !endsAt) return { ok: false, error: 'Informe data e hora de início e de fim.' };
  if (endsAt.getTime() <= startsAt.getTime()) return { ok: false, error: 'A data de fim precisa ser depois da data de início.' };
  if (endsAt.getTime() <= Date.now()) return { ok: false, error: 'A data de fim já passou.' };
  if (endsAt.getTime() - startsAt.getTime() > MAX_DAYS * 86_400_000) return { ok: false, error: `Uma temporada dura no máximo ${MAX_DAYS} dias.` };
  const rulesText = String(body?.rules_text ?? '').trim().slice(0, 2000);
  return { ok: true, value: { name, startsAt, endsAt, rulesText } };
}

/** Any other ativa/agendada season whose period overlaps [startsAt, endsAt). */
export async function findOverlap(client: any, input: SeasonInput, exceptId: string | null) {
  const { rows } = await client.query(
    `SELECT s.id, s.name FROM public.seasons s
      WHERE ($3::text IS NULL OR s.id <> $3) AND (${SEASON_STATUS_SQL}) <> 'encerrada'
        AND s.starts_at < $2::timestamptz AND s.ends_at > $1::timestamptz
      LIMIT 1`,
    [input.startsAt.toISOString(), input.endsAt.toISOString(), exceptId]
  );
  return rows[0] ?? null;
}

export const SEASONS_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtext('nox:seasons'))`;

/** "2026-12-04 18:30:00 -03:00" — explicit offset so a CSV opened elsewhere keeps the real instant. */
export function formatSaoPaulo(d: Date | string | null): string {
  if (!d) return '';
  const date = d instanceof Date ? d : new Date(d);
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: SEASON_TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
      .formatToParts(date)
      .map((x) => [x.type, x.value])
  );
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second} -03:00`;
}

export async function areSeasonsInstalled(platformEnv?: any): Promise<boolean> {
  const installed = await executePostgresSql(
    `SELECT to_regclass('public.seasons') IS NOT NULL AND to_regclass('public.season_winners') IS NOT NULL
            AND to_regclass('public.season_resets') IS NOT NULL AS ok;`,
    [],
    platformEnv
  );
  return Boolean(installed.rows[0]?.ok);
}

export interface ExecuteSeasonResetOptions {
  expectedSeasonId?: string | null;
  onlyIfDue?: boolean;
  actorUserId?: string | null;
  actorEmail?: string | null;
  trigger?: 'manual' | 'auto';
  platformEnv?: any;
}

/**
 * Atomically closes the active season, archives top-3 winners + Hall of Fame titles,
 * resets seasonal XP (preserving permanent lifetime_xp and shop xp balance), records
 * season_resets + audit_log, and activates/creates the next 6-month season.
 */
export async function executeSeasonReset(opts: ExecuteSeasonResetOptions): Promise<{ status: number; body: any }> {
  const out = await withPostgresTransaction(opts.platformEnv, async (client) => {
    await client.query(SEASONS_LOCK_SQL);
    const activeSeasonRes = await client.query(
      `SELECT * FROM public.seasons WHERE is_active = true ORDER BY number DESC LIMIT 1 FOR UPDATE`
    );
    const activeSeason = activeSeasonRes.rows[0] || null;
    if (!activeSeason) {
      return { status: 409, body: { ok: false, error: 'Não há temporada ativa para encerrar.' } };
    }

    if (opts.expectedSeasonId && activeSeason.id !== opts.expectedSeasonId) {
      return {
        status: 409,
        body: { ok: false, error: `A temporada ${opts.expectedSeasonId} já foi encerrada. Nada foi alterado.` }
      };
    }

    if (opts.onlyIfDue) {
      const dueRes = await client.query(`SELECT ($1::timestamptz <= now()) AS due`, [activeSeason.ends_at]);
      if (!dueRes.rows[0]?.due) {
        return {
          status: 200,
          body: {
            ok: true,
            skipped: true,
            reason: 'not_due_yet',
            season_id: activeSeason.id,
            ends_at: activeSeason.ends_at
          }
        };
      }
    }

    const done = await client.query(`SELECT 1 FROM public.season_resets WHERE season_id = $1 LIMIT 1`, [activeSeason.id]);
    if (done.rows[0]) {
      return {
        status: 409,
        body: { ok: false, error: `A temporada ${activeSeason.id} já tem reset registrado. Nada foi alterado.` }
      };
    }

    const seasonId = activeSeason.id;

    // Podium: same tie-break as the public ranking; suspended members get no Hall of Fame prize (M27 B27-015).
    const topContendersRes = await client.query(
      `SELECT m.id, m.username, m.display_name, m.season_xp, m.avatar_id, m.avatar_crop, m.avatar_frame_id, m.name_color
       FROM public.members m
       LEFT JOIN public.access_roles ar ON ar.user_id = m.id
       WHERE COALESCE(m.season_xp, 0) > 0 AND m.is_test = false AND COALESCE(ar.suspended, false) = false
       ORDER BY COALESCE(m.season_xp, 0) DESC, m.created_at ASC, m.id ASC
       LIMIT 3`
    );
    const topContenders = topContendersRes.rows || [];

    for (let i = 0; i < topContenders.length; i++) {
      const winner = topContenders[i];
      const place = i + 1;
      const titleObj = hallOfFameTitle(
        Number(activeSeason.number),
        place as 1 | 2 | 3,
        activeSeason.name || `Temporada ${activeSeason.number}`
      );
      await client.query(
        `INSERT INTO public.season_winners (
          season_id, place, user_id, username, display_name, avatar_id, avatar_crop,
          avatar_frame_id, name_color, season_xp, final_level, equipped_title
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        ON CONFLICT (season_id, place) DO NOTHING`,
        [
          seasonId,
          place,
          winner.id,
          winner.username,
          winner.display_name,
          winner.avatar_id,
          JSON.stringify(winner.avatar_crop || {}),
          winner.avatar_frame_id,
          winner.name_color,
          winner.season_xp,
          getLevelFromXp(winner.season_xp || 0),
          titleObj.name
        ]
      );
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
       FROM public.members WHERE COALESCE(season_xp, 0) > 0 AND is_test = false`
    );
    const totalMembersReset = affectedRes.rows[0]?.cnt || 0;
    const totalSeasonXpReset = Number(affectedRes.rows[0]?.total_xp || 0);

    const modeLabel = opts.trigger === 'auto' ? 'automático semestral' : 'manual administrativo';
    await client.query(
      `INSERT INTO public.season_resets (
        season_id, admin_user_id, admin_email, total_members_reset, total_season_xp_reset, notes
      ) VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        seasonId,
        opts.actorUserId || null,
        opts.actorEmail || (opts.trigger === 'auto' ? 'scheduler@nox.internal' : 'admin@nox.internal'),
        totalMembersReset,
        totalSeasonXpReset,
        `Reset ${modeLabel} da ${activeSeason.name || seasonId} executado. Pontuação da temporada reiniciada; XP geral e saldo da loja preservados.`
      ]
    );

    // Unequip temporary level milestone titles, reset seasonal XP only (lifetime_xp and spendable xp remain intact).
    await client.query(`UPDATE public.members SET equipped_title_id = NULL WHERE equipped_title_id LIKE 'titulo-nv%'`);
    await client.query(`UPDATE public.members SET season_xp = 0 WHERE COALESCE(season_xp, 0) > 0`);
    await client.query(`UPDATE public.seasons SET is_active = false, ends_at = LEAST(ends_at, now()) WHERE id = $1`, [seasonId]);

    // Next season: earliest scheduled season, or create a new 6-month season.
    const scheduled = await client.query(
      `SELECT s.id FROM public.seasons s WHERE (${SEASON_STATUS_SQL}) = 'agendada' ORDER BY s.starts_at ASC, s.number ASC LIMIT 1`
    );
    let nextSeasonId: string;
    if (scheduled.rows[0]) {
      nextSeasonId = scheduled.rows[0].id;
      await client.query(
        `UPDATE public.seasons SET is_active = true, starts_at = LEAST(starts_at, now()) WHERE id = $1`,
        [nextSeasonId]
      );
    } else {
      const n = await client.query(`SELECT COALESCE(max(number), 0) + 1 AS n FROM public.seasons`);
      const nextNumber = Number(n.rows[0].n);
      nextSeasonId = `season_${nextNumber}`;
      await client.query(
        `INSERT INTO public.seasons (id, name, number, starts_at, ends_at, is_active, rules_text)
         VALUES ($1, $2, $3, now(), now() + interval '6 months', true, $4)`,
        [nextSeasonId, `Temporada ${nextNumber}`, nextNumber, SEASON_RULES_DEFAULT]
      );
    }

    const result = {
      ok: true,
      trigger: opts.trigger || 'manual',
      season_reset: seasonId,
      next_season: nextSeasonId,
      total_members_reset: totalMembersReset,
      total_season_xp_reset: totalSeasonXpReset,
      winners: topContenders.map((w: any) => w.id)
    };
    await client.query(
      `INSERT INTO public.audit_log (actor_id, action, target_id, metadata) VALUES ($1::uuid, 'season_reset', NULL, $2::jsonb)`,
      [opts.actorUserId || null, JSON.stringify(result)]
    );
    return { status: 200, body: result };
  });

  if (out.status === 200 && !('skipped' in out.body && out.body.skipped)) {
    invalidateRankingCache();
    adminAuxPanelCache.clear();
  }
  return out;
}
