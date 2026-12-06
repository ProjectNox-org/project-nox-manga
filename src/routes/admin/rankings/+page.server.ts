import { error } from '@sveltejs/kit';
import {
  adminAuxPanelCache,
  adminAuxPanelFlights,
  withSingleFlightCache
} from '$lib/server/admin-cache';
import { executeYugabyteSql } from '$lib/server/yugabyte';
import { isSiteAdminRole } from '$lib/role-labels';
import { RANK_ORDER_SQL, RANK_XP_SQL, SEASON_STATUS_SQL, SEASON_TZ } from '$lib/server/seasons-admin';

export const load = async ({ locals, platform, url }: any) => {
  if (!isSiteAdminRole(locals.role)) {
    error(403, 'Acesso restrito a administradores.');
  }

  const wanted = (url.searchParams.get('temporada') || '').slice(0, 64);
  const panel: any = await withSingleFlightCache(
    adminAuxPanelCache,
    adminAuxPanelFlights,
    `admin:rankings:${wanted}`,
    30_000,
    async () => {
      // B-034: production PG18 has no season tables yet (migration 20261026200000 not applied); never invent one.
      let metricsFailed = false;
      const failed = (fallback: any) => (err: any) => {
        metricsFailed = true;
        console.error('[ADMIN_RANKINGS_SQL_FAIL]', err?.message || err);
        return fallback;
      };
      const installedRes = await executeYugabyteSql(
        `SELECT to_regclass('public.seasons') IS NOT NULL AND to_regclass('public.season_resets') IS NOT NULL AS ok;`,
        [],
        platform?.env
      ).catch(failed({ rows: [{ ok: false }] }));
      const seasonsInstalled = Boolean(installedRes.rows[0]?.ok);
      // M27 B27-002/003/006: every season with its status, the selected one (default: active), its resets and
      // the season change history from audit_log.
      const [seasonsRes, resetsRes, historyRes] = seasonsInstalled
        ? await Promise.all([
            executeYugabyteSql(
              `SELECT s.id, s.name, s.number, s.starts_at, s.ends_at, s.is_active, s.rules_text, ${SEASON_STATUS_SQL} AS status
                 FROM public.seasons s ORDER BY s.number DESC LIMIT 100;`,
              [],
              platform?.env
            ).catch(failed({ rows: [] })),
            executeYugabyteSql(
              `SELECT id, season_id, admin_email, total_members_reset, total_season_xp_reset, executed_at, notes
               FROM public.season_resets ORDER BY executed_at DESC LIMIT 20;`,
              [],
              platform?.env
            ).catch(failed({ rows: [] })),
            executeYugabyteSql(
              `SELECT a.action, a.created_at, a.metadata, m.username AS actor_username, m.display_name AS actor_display_name
                 FROM public.audit_log a LEFT JOIN public.members m ON m.id = a.actor_id
                WHERE a.action IN ('season_created', 'season_updated', 'season_reset', 'ranking_export')
                ORDER BY a.created_at DESC LIMIT 30;`,
              [],
              platform?.env
            ).catch(failed({ rows: [] }))
          ])
        : [{ rows: [] }, { rows: [] }, { rows: [] }];
      const seasons = seasonsRes.rows;
      const activeSeason = seasons.find((x: any) => x.is_active) ?? null;
      const selected = (wanted && seasons.find((x: any) => x.id === wanted)) || activeSeason;
      const winnersRes =
        selected && !selected.is_active
          ? await executeYugabyteSql(
              `SELECT w.place, w.user_id, w.username, w.display_name, w.season_xp, w.final_level, w.equipped_title,
                      COALESCE(ar.suspended, false) AS suspended
                 FROM public.season_winners w LEFT JOIN public.access_roles ar ON ar.user_id = w.user_id
                WHERE w.season_id = $1 ORDER BY w.place;`,
              [selected.id],
              platform?.env
            ).catch(failed({ rows: [] }))
          : { rows: [] };

      const [metricsRes, contendersRes, inventoryRes] = await Promise.all([
        executeYugabyteSql(
          `SELECT count(*) FILTER (WHERE ${RANK_XP_SQL} > 0)::int AS active_count,
                  coalesce(sum(${RANK_XP_SQL}) FILTER (WHERE ${RANK_XP_SQL} > 0), 0)::bigint AS total_season_xp,
                  coalesce(sum(COALESCE(m.lifetime_xp, m.xp, 0)), 0)::bigint AS total_lifetime_xp
           FROM members m
           WHERE m.is_test IS NULL OR m.is_test = false;`,
          [],
          platform?.env
        ).catch(failed({ rows: [{ active_count: null, total_season_xp: null, total_lifetime_xp: null }] })),

        executeYugabyteSql(
          // M27 B27-014/015: public order (XP, older account, id); suspended members flagged, never hidden here.
          `SELECT ROW_NUMBER() OVER (ORDER BY ${RANK_ORDER_SQL}) AS position, m.id, m.username, m.display_name,
                  ${RANK_XP_SQL} AS season_xp, COALESCE(m.lifetime_xp, m.xp) AS lifetime_xp, m.avatar_id, m.avatar_crop,
                  m.avatar_frame_id, m.name_color, m.equipped_title_id, COALESCE(ar.suspended, false) AS suspended
           FROM members m LEFT JOIN access_roles ar ON ar.user_id = m.id
           WHERE ${RANK_XP_SQL} > 0 AND m.is_test = false
           ORDER BY ${RANK_ORDER_SQL}
           LIMIT 50;`,
          [],
          platform?.env
        ).catch(failed({ rows: [] })),

        executeYugabyteSql(
          `SELECT count(*)::int AS inventory_count FROM member_inventory;`,
          [],
          platform?.env
        ).catch(failed({ rows: [{ inventory_count: null }] }))
      ]);

      const m = metricsRes.rows[0] || { active_count: null, total_season_xp: null, total_lifetime_xp: null };
      const topContenders = contendersRes.rows || [];
      const totalInventory = inventoryRes.rows[0]?.inventory_count ?? 0;

      return {
        seasonsInstalled,
        metricsFailed,
        season: activeSeason,
        seasons,
        selected: selected ?? null,
        winners: winnersRes.rows,
        history: historyRes.rows,
        timezone: SEASON_TZ,
        resets: resetsRes.rows,
        resetEnabled: Boolean(
          platform?.env?.SEASON_RESET_ENABLED === 'true' || process.env.SEASON_RESET_ENABLED === 'true'
        ),
        metrics: {
          activeSeasonalMembers: m.active_count,
          totalSeasonXp: m.total_season_xp == null ? null : Number(m.total_season_xp),
          topContenders: topContenders.slice(0, 5),
          leaderboard: topContenders,
          totalLifetimeXp: m.total_lifetime_xp == null ? null : Number(m.total_lifetime_xp),
          totalInventoryItems: totalInventory
        }
      };
    }
  );
  return { ...panel, role: locals.role };
};
