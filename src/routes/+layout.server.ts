import { withTimeout } from '$lib/server/resilience';
import { executePostgresSql } from '$lib/server/postgres';
import { siteSettingsCache } from '$lib/server/site-settings-cache';
import { registerLayoutCosmeticInvalidator } from '$lib/server/admin-cache';
import { CURATED_COSMETIC_ITEMS } from '$lib/cosmetics-catalog';
import { NOX_TITLES } from '$lib/levels';
import { resolveActiveSiteTitle } from '$lib/role-labels';

const DEFAULT_CONFIG: Record<string, string> = {
  site_name: 'Project Nox',
  maintenance: 'false',
  registration_open: 'true'
};

// Keeps the defaults as the fallback until the first successful read (the DB may be down).
siteSettingsCache.config = DEFAULT_CONFIG;
const SETTINGS_CACHE_TTL_MS = 300_000;

// Uploaded (image/GIF) avatar frames need their asset + framing metadata on every
// page where an equipped frame can appear (comments, profiles, header...).
type CustomFrame = { id: string; asset_url: string; style_data: Record<string, any> };
type DynamicCosmeticOverride = { id: string; kind: string; name?: string; rarity?: string; asset_url: string; style_data: Record<string, any> };
let cachedCustomFrames: { timestamp: number; frames: CustomFrame[]; cosmetics: DynamicCosmeticOverride[] } = {
  timestamp: 0,
  frames: [],
  cosmetics: []
};
const CUSTOM_FRAMES_TTL_MS = 300_000;
registerLayoutCosmeticInvalidator(() => {
  cachedCustomFrames = { timestamp: 0, frames: [], cosmetics: [] };
});
const MAX_LAYOUT_FLIGHT_AGE_MS = 3_000;
// Bound public layout data so a hung database cannot block the response. This
// never covers session validation (already done in hooks.server.ts) and only
// degrades display data to cache/defaults.
const LAYOUT_DB_TIMEOUT_MS = 1_500;
type LayoutFlight = {
  promise: Promise<void>;
  startedAt: number;
  waiters: number;
  controller: AbortController;
};
let customFramesFlight: LayoutFlight | null = null;
let settingsFlight: LayoutFlight | null = null;

// A shared flight must survive one request timing out while another still
// waits. Only the last observer releases (and aborts) the shared query.
function observeFlight(flight: LayoutFlight, clear: () => void) {
  flight.waiters += 1;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    flight.waiters -= 1;
    if (flight.waiters <= 0) {
      flight.controller.abort();
      clear();
    }
  };
  return { promise: flight.promise.finally(release), release };
}

export const load = async ({ locals, url, cookies, platform }: any) => {
  // Note: Authenticated Cache-Control is enforced post-resolve by hooks.server.ts (isPrivateArea);
  // calling setHeaders('cache-control') here would crash child +page.server.ts routes with
  // `"cache-control" header is already set`.
  const now = Date.now();
  const needFrames = now - cachedCustomFrames.timestamp > CUSTOM_FRAMES_TTL_MS;
  const needSettings = !siteSettingsCache || now - siteSettingsCache.timestamp > SETTINGS_CACHE_TTL_MS;
  const needUserFallback = Boolean(locals.user && !locals.sessionCache);

  let framesFlight: LayoutFlight | null = null;
  if (needFrames) {
    if (customFramesFlight && now - customFramesFlight.startedAt < MAX_LAYOUT_FLIGHT_AGE_MS) {
      framesFlight = customFramesFlight;
    } else {
      const controller = new AbortController();
      const run: Promise<void> = (async () => {
        try {
          const ybRes = await executePostgresSql(
            `SELECT id, kind, name, rarity, asset_url, style_data
             FROM shop_items
             WHERE kind IN ('AVATAR_FRAME', 'NAME_COLOR', 'COMMENT_BANNER', 'PROFILE_BANNER', 'BADGE', 'TITLE');`,
            [],
            platform?.env,
            controller.signal
          );
          if (Array.isArray(ybRes?.rows)) {
            const parsed = ybRes.rows.map((f: any) => {
              let styleData = f.style_data || {};
              if (typeof styleData === 'string') {
                try {
                  styleData = JSON.parse(styleData);
                } catch {
                  styleData = {};
                }
              }
              return {
                id: f.id,
                kind: f.kind,
                name: f.name,
                rarity: f.rarity,
                asset_url: f.asset_url || '',
                style_data: styleData
              };
            });
            cachedCustomFrames = {
              timestamp: Date.now(),
              frames: parsed
                .filter((f: any) => f.kind === 'AVATAR_FRAME' && f.asset_url)
                .map((f: any) => ({ id: f.id, asset_url: f.asset_url, style_data: f.style_data })),
              cosmetics: parsed.filter((f: any) => f.kind !== 'AVATAR_FRAME')
            };
          }
        } catch (err: any) {
          console.warn('[LAYOUT_FRAMES_POSTGRES_WARN]', err?.message || err);
        }
      })();
      framesFlight = { promise: run, startedAt: now, waiters: 0, controller };
      customFramesFlight = framesFlight;
    }
  }
  const framesWaiter = framesFlight
    ? observeFlight(framesFlight, () => {
        if (customFramesFlight === framesFlight) customFramesFlight = null;
      })
    : null;
  const framesTask = framesWaiter?.promise ?? Promise.resolve();

  let settingsFlightLocal: LayoutFlight | null = null;
  if (needSettings) {
    if (settingsFlight && now - settingsFlight.startedAt < MAX_LAYOUT_FLIGHT_AGE_MS) {
      settingsFlightLocal = settingsFlight;
    } else {
      const controller = new AbortController();
      const run: Promise<void> = (async () => {
        try {
          const ybSettings = await executePostgresSql(
            `SELECT key, value FROM settings WHERE key IN ('site_name', 'description', 'contact', 'maintenance', 'registration_open');`,
            [],
            platform?.env,
            controller.signal
          );
          if (Array.isArray(ybSettings?.rows) && ybSettings.rows.length > 0) {
            const nextConfig = Object.fromEntries(
              ybSettings.rows.map((s: { key: string; value: string }) => [s.key, s.value])
            );
            siteSettingsCache.timestamp = Date.now();
            siteSettingsCache.config = nextConfig;
          }
        } catch (err: any) {
          console.warn('[LAYOUT_SETTINGS_POSTGRES_WARN]', err?.message || err);
        }
      })();
      settingsFlightLocal = { promise: run, startedAt: now, waiters: 0, controller };
      settingsFlight = settingsFlightLocal;
    }
  }
  const settingsWaiter = settingsFlightLocal
    ? observeFlight(settingsFlightLocal, () => {
        if (settingsFlight === settingsFlightLocal) settingsFlight = null;
      })
    : null;
  const settingsTask = settingsWaiter?.promise ?? Promise.resolve();

  const userFallbackAbort = new AbortController();
  const userFallbackTask = !needUserFallback
    ? Promise.resolve(null)
    : (async () => {
        try {
          const [ybMem, ybNotif, ybScans] = await Promise.all([
            executePostgresSql(`SELECT * FROM members WHERE id = $1 LIMIT 1;`, [locals.user!.id], platform?.env, userFallbackAbort.signal),
            executePostgresSql(`SELECT count(*)::int AS count FROM notifications WHERE user_id = $1 AND read_at IS NULL;`, [locals.user!.id], platform?.env, userFallbackAbort.signal),
            executePostgresSql(
              `SELECT sm.role, sm.scan_id, s.id, s.name, s.slug, s.logo_id, s.status
               FROM scan_members sm
               JOIN scans s ON s.id = sm.scan_id
               WHERE sm.user_id = $1 AND s.status = 'ACTIVE';`,
              [locals.user!.id],
              platform?.env,
              userFallbackAbort.signal
            )
          ]);
          return [
            { data: ybMem.rows[0] || null },
            { count: parseInt(ybNotif.rows[0]?.count || '0', 10) },
            { data: ybScans.rows || [] }
          ];
        } catch (err: any) {
          console.warn('[LAYOUT_USER_POSTGRES_WARN]', err?.message || err);
          return [{ data: null }, { count: 0 }, { data: [] }];
        }
      })();

  const [, , userBatch] = await Promise.all([
    withTimeout(framesTask, LAYOUT_DB_TIMEOUT_MS, undefined, 'layout_frames', 'DB', framesWaiter?.release),
    withTimeout(settingsTask, LAYOUT_DB_TIMEOUT_MS, undefined, 'layout_settings', 'DB', settingsWaiter?.release),
    withTimeout(userFallbackTask, LAYOUT_DB_TIMEOUT_MS, null, 'layout_user_fallback', 'DB', () => userFallbackAbort.abort())
  ]);

  let profile = locals.sessionCache?.profile || null;
  let unread = locals.sessionCache?.unread ?? 0;
  let userScans = locals.sessionCache?.userScans || [];

  if (locals.user && !locals.sessionCache) {
    if (userBatch) {
      const [profileRes, unreadRes, userScansRes] = userBatch;
      profile = profileRes?.data || null;
      unread = unreadRes?.count || 0;
      userScans =
        userScansRes?.data?.map((m: any) => ({
          role: m.role,
          id: m.id || m.scan_id || m.scans?.id,
          name: m.name || m.scans?.name,
          slug: m.slug || m.scans?.slug,
          logo_id: m.logo_id || m.scans?.logo_id,
          status: m.status || m.scans?.status
        })) || [];
    }
    // A timed-out or failed display query must not downgrade a session already
    // validated in hooks.server.ts to anonymous.
    if (!profile && locals.authState !== 'ANONYMOUS') {
      profile = {
        id: locals.user.id,
        display_name: locals.user.email ? locals.user.email.split('@')[0] : 'Leitor',
        username: locals.user.email ? locals.user.email.split('@')[0] : 'leitor',
        avatar_id: null,
        avatar_frame_id: null,
        role: locals.role || 'LEITOR'
      } as any;
    }
  }

  const config: Record<string, string> = siteSettingsCache?.config || {};

  const rawAgeCookie = cookies.get('nox-age-status');
  const ageStatus: 'UNKNOWN' | 'MINOR' | 'ADULT' =
    profile?.age_status === 'ADULT' || profile?.age_status === 'MINOR'
      ? profile.age_status
      : rawAgeCookie === 'ADULT' || rawAgeCookie === 'MINOR'
        ? rawAgeCookie
        : 'UNKNOWN';

  const blurNsfw: boolean =
    ageStatus === 'MINOR'
      ? true
      : profile
        ? profile.blur_nsfw
        : cookies.get('nox-blur-nsfw') !== 'false';

  const isPlatformOwner = Boolean(locals.user?.id && (locals.user.id === (process.env.STAFF_OWNER_USER_ID || '732fbe87-5040-41fb-9983-0aedb2af44c8')));
  const effectiveRole = locals.role || (isPlatformOwner ? 'ADMIN' : null);

  if (profile) {
    (profile as any).role = effectiveRole || (profile as any).role || 'LEITOR';

    const titleId = typeof (profile as any).equipped_title_id === 'string' ? (profile as any).equipped_title_id.trim() : '';
    let resolvedTitleName: string | null = null;
    let resolvedTitleRarity: string | null = null;
    let resolvedTitleColor: string | null = null;

    if (titleId && titleId !== 'none') {
      const lower = titleId.toLowerCase();
      const fromCache = cachedCustomFrames.cosmetics.find(
        (c) => c.kind === 'TITLE' && (c.id === titleId || (c.name || '').toLowerCase() === lower)
      );
      const fromCurated = CURATED_COSMETIC_ITEMS.find(
        (c) => c.kind === 'TITLE' && (c.id === titleId || c.name.toLowerCase() === lower)
      );
      const fromNox = NOX_TITLES.find(
        (t) => t.id.toLowerCase() === lower || t.name.toLowerCase() === lower
      );

      if (fromCache?.name) {
        resolvedTitleName = fromCache.name;
        resolvedTitleRarity = fromCache.rarity || null;
        resolvedTitleColor = fromCache.style_data?.color || null;
      } else if (fromCurated) {
        resolvedTitleName = fromCurated.name;
        resolvedTitleRarity = fromCurated.rarity || null;
      } else if (fromNox) {
        resolvedTitleName = fromNox.name;
        resolvedTitleColor = fromNox.color || null;
        resolvedTitleRarity = fromNox.tier ? fromNox.tier.toUpperCase() : null;
      } else {
        const titleAbort = new AbortController();
        const dbTitle = await withTimeout(
          executePostgresSql<{ name: string; rarity?: string; style_data?: any }>(
            `SELECT name, rarity, style_data FROM public.shop_items WHERE kind = 'TITLE' AND (id = $1 OR lower(name) = lower($1)) LIMIT 1;`,
            [titleId],
            platform?.env,
            titleAbort.signal
          ).catch(() => ({ rows: [] as any[] })),
          LAYOUT_DB_TIMEOUT_MS,
          null,
          'layout_title',
          'DB',
          () => titleAbort.abort()
        );
        const row = dbTitle?.rows?.[0];
        resolvedTitleName = row?.name || titleId;
        resolvedTitleRarity = row?.rarity || null;
        resolvedTitleColor = row?.style_data?.color || null;
      }
    }

    const activeSiteTitle = resolveActiveSiteTitle(
      effectiveRole,
      false,
      (profile as any).equipped_site_title_id
    );

    profile = {
      ...profile,
      equipped_title_name: resolvedTitleName,
      equipped_title_rarity: resolvedTitleRarity,
      equipped_title_color: resolvedTitleColor,
      equipped_site_title_name: activeSiteTitle?.name || null,
      equipped_site_title_tier: activeSiteTitle?.tier || null
    };
  }

  if (isPlatformOwner && (!userScans || userScans.length === 0)) {
    userScans = [{
      id: '04872e99-37ad-4d45-aed4-35759d0eae33',
      name: 'Project Nox',
      slug: 'project-nox',
      logo_id: null,
      status: 'ACTIVE',
      role: 'OWNER'
    }];
  }

  return {
    user: locals.user ? { id: locals.user.id, email: locals.user.email } : null,
    profile,
    role: effectiveRole,
    authState: locals.authState,
    unread,
    config,
    ageStatus,
    blurNsfw,
    siteUrl: url.origin,
    userScans,
    customFrames: cachedCustomFrames.frames,
    customCosmetics: cachedCustomFrames.cosmetics
  };
};
