import { error } from '@sveltejs/kit';
import {
  adminAuxPanelCache,
  adminAuxPanelFlights,
  withSingleFlightCache
} from '$lib/server/admin-cache';
import { executeYugabyteSql } from '$lib/server/yugabyte';
import { isSiteAdminRole } from '$lib/role-labels';

export const load = async ({ locals, platform }: any) => {
  if (!isSiteAdminRole(locals.role)) {
    error(403, 'Acesso restrito a administradores.');
  }

  return withSingleFlightCache(
    adminAuxPanelCache,
    adminAuxPanelFlights,
    'admin:rankings',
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
      const [seasonRes, resetsRes] = seasonsInstalled
        ? await Promise.all([
            executeYugabyteSql(
              `SELECT id, name, number, starts_at, ends_at, is_active FROM public.seasons WHERE is_active ORDER BY number DESC LIMIT 1;`,
              [],
              platform?.env
            ).catch(failed({ rows: [] })),
            executeYugabyteSql(
              `SELECT id, season_id, admin_email, total_members_reset, total_season_xp_reset, executed_at, notes
               FROM public.season_resets ORDER BY executed_at DESC LIMIT 20;`,
              [],
              platform?.env
            ).catch(failed({ rows: [] }))
          ])
        : [{ rows: [] }, { rows: [] }];

      const [metricsRes, contendersRes, inventoryRes] = await Promise.all([
        executeYugabyteSql(
          `SELECT count(*)::int AS active_count, coalesce(sum(GREATEST(COALESCE(season_xp, 0), COALESCE(xp, 0))), 0)::bigint AS total_xp
           FROM members
           WHERE GREATEST(COALESCE(season_xp, 0), COALESCE(xp, 0)) > 0 AND (is_test IS NULL OR is_test = false);`,
          [],
          platform?.env
        ).catch(failed({ rows: [{ active_count: null, total_xp: null }] })),

        executeYugabyteSql(
          `SELECT id, username, display_name, GREATEST(COALESCE(season_xp, 0), COALESCE(xp, 0)) AS season_xp,
                  COALESCE(lifetime_xp, xp) AS lifetime_xp, avatar_id, avatar_crop, avatar_frame_id, name_color, equipped_title_id
           FROM members
           WHERE GREATEST(COALESCE(season_xp, 0), COALESCE(xp, 0)) > 0 AND (is_test IS NULL OR is_test = false)
           ORDER BY GREATEST(COALESCE(season_xp, 0), COALESCE(xp, 0)) DESC
           LIMIT 5;`,
          [],
          platform?.env
        ).catch(failed({ rows: [] })),

        executeYugabyteSql(
          `SELECT count(*)::int AS inventory_count FROM member_inventory;`,
          [],
          platform?.env
        ).catch(failed({ rows: [{ inventory_count: null }] }))
      ]);

      const m = metricsRes.rows[0] || { active_count: null, total_xp: null };
      const topContenders = contendersRes.rows || [];
      const totalInventory = inventoryRes.rows[0]?.inventory_count ?? 0;

      return {
        seasonsInstalled,
        metricsFailed,
        season: seasonRes.rows[0] ?? null,
        resets: resetsRes.rows,
        metrics: {
          activeSeasonalMembers: m.active_count,
          totalSeasonXp: m.total_xp == null ? null : Number(m.total_xp),
          topContenders,
          totalLifetimeXp: m.total_xp == null ? null : Number(m.total_xp),
          totalInventoryItems: totalInventory
        }
      };
    }
  );
};
