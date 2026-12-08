import { normalizeHomeMode, type HomeMode } from '$lib/adult-classification';
import { workModeSql } from '$lib/server/adult-classification';
import { executePostgresSql, resolveWorksHasAdultTagFlag } from '$lib/server/postgres';

export const HERO_ROTATION_MS = 15 * 60 * 1000;
export const HERO_SIZE = 10;
export const HERO_COOLDOWN_SLOTS = 24; // 6 hours of 15-minute slots
export const MIN_SYNOPSIS_CHARS = 40;

// Quality gate: short synopses can be legitimate; junk is not.
const SYNOPSIS_JUNK = [
  /fansub/i,
  /mangadex/i,
  /para\s+evitar\s+violar/i,
  /https?:\/\//i,
  /<\/?(?:p|br|div|span|b|i|strong|em)\b/i,
  /&lt;|&gt;/i,
  /ler\s+online/i,
  /tankoubon/i,
  /hentai\s+ptbr/i,
  /\bptbr\b[^\n]{0,40}\bmanga\b/i
];

export function isValidSynopsis(text: unknown): boolean {
  const value = String(text ?? '').trim();
  if (value.length < MIN_SYNOPSIS_CHARS) return false;
  // Texto de verdade tem palavras: descarta spam de um token gigante.
  if (value.split(/\s+/).filter((word) => word.length > 1).length < 4) return false;
  return !SYNOPSIS_JUNK.some((pattern) => pattern.test(value));
}

export function currentSlot(now = Date.now()): number {
  return Math.floor(now / HERO_ROTATION_MS);
}

export function nextSlotAt(now = Date.now()): number {
  return (currentSlot(now) + 1) * HERO_ROTATION_MS;
}

// Exponential-key weighted sampling: lower key wins, popular works lose priority.
export function weightedKey(randomValue: number, views: number): number {
  return -Math.log(randomValue) * (1 + Math.max(0, views || 0));
}

export type HeroTag = { name: string; slug?: string };
export type HeroWork = Record<string, any>;

type CardCache = { key: string; works: HeroWork[] };

const cardCacheByMode: Record<HomeMode, CardCache | null> = {
  NORMAL: null,
  ADULT: null
};

const lastKnownGoodByMode: Record<HomeMode, HeroWork[] | null> = {
  NORMAL: null,
  ADULT: null
};

const heroInFlight = new Map<string, { promise: Promise<HeroWork[]>; startedAt: number }>();
const MAX_HERO_FLIGHT_AGE_MS = 8_000;

export function invalidateHeroDiscoveryCache(mode?: HomeMode): void {
  if (mode) {
    cardCacheByMode[mode] = null;
    lastKnownGoodByMode[mode] = null;
    for (const k of heroInFlight.keys()) {
      if (k.endsWith(`:${mode}`)) heroInFlight.delete(k);
    }
    return;
  }
  cardCacheByMode.NORMAL = null;
  cardCacheByMode.ADULT = null;
  lastKnownGoodByMode.NORMAL = null;
  lastKnownGoodByMode.ADULT = null;
  heroInFlight.clear();
}

function selectionSql(mode: HomeMode, withSynopsis: boolean, withCooldown: boolean, useFlag: boolean): string {
  const limitParam = withCooldown ? '$3::int' : '$1::int';
  return `
    ${withCooldown ? `WITH recent_hero_ids AS (
      SELECT DISTINCT unnest(h.work_ids) AS work_id
        FROM public.hero_discovery_selection h
       WHERE h.adult_allowed = $1::boolean
         AND h.rotation_slot >= $2::bigint - ${HERO_COOLDOWN_SLOTS}
         AND h.rotation_slot < $2::bigint
    )` : ''}
    SELECT w.id::text AS id
      FROM public.works w
     WHERE w.published = true
       AND w.cover_id IS NOT NULL
       ${withSynopsis ? `AND char_length(btrim(COALESCE(w.synopsis, ''))) >= ${MIN_SYNOPSIS_CHARS}
       AND w.synopsis !~* '(fansub|mangadex|para\\s+evitar\\s+violar|https?://|</?(p|br|div|span|b|i|strong|em)\\b|&lt;|&gt;)'` : ''}
       AND ${workModeSql(mode, 'w', useFlag)}
       ${withCooldown ? `AND NOT EXISTS (SELECT 1 FROM recent_hero_ids rh WHERE rh.work_id = w.id)` : ''}
     ORDER BY -ln(random()) * (1 + GREATEST(COALESCE(w.views_total, 0), 0)) ASC
     LIMIT ${limitParam}`;
}

async function pickIds(
  env: any,
  mode: HomeMode,
  slot: number,
  withSynopsis: boolean,
  withCooldown: boolean,
  useFlag: boolean
): Promise<string[]> {
  const adultSlotFlag = mode === 'ADULT';
  const params = withCooldown ? [adultSlotFlag, slot, HERO_SIZE] : [HERO_SIZE];
  const res = await executePostgresSql<any>(
    selectionSql(mode, withSynopsis, withCooldown, useFlag),
    params,
    env
  );
  return (res.rows || []).map((row: any) => String(row.id)).filter(Boolean);
}

async function readManifest(env: any, slot: number, adultAllowed: boolean): Promise<string[]> {
  const res = await executePostgresSql<any>(
    `SELECT work_ids FROM public.hero_discovery_selection WHERE rotation_slot = $1::bigint AND adult_allowed = $2::boolean LIMIT 1`,
    [slot, adultAllowed],
    env
  );
  return (res.rows?.[0]?.work_ids || []).map((id: any) => String(id));
}

async function writeManifest(
  env: any,
  slot: number,
  adultAllowed: boolean,
  ids: string[],
  overwrite = false
): Promise<void> {
  if (!ids.length) return;
  const conflictClause = overwrite
    ? `ON CONFLICT (rotation_slot, adult_allowed) DO UPDATE SET work_ids = EXCLUDED.work_ids, selected_at = now()`
    : `ON CONFLICT (rotation_slot, adult_allowed) DO NOTHING`;
  await executePostgresSql<any>(
    `INSERT INTO public.hero_discovery_selection (rotation_slot, adult_allowed, work_ids)
     VALUES ($1::bigint, $2::boolean, $3::uuid[])
     ${conflictClause}`,
    [slot, adultAllowed, ids],
    env
  );
}

async function enrich(env: any, ids: string[], mode: HomeMode, useFlag: boolean): Promise<HeroWork[]> {
  if (!ids.length) return [];
  const isAdultLiteral = mode === 'ADULT' ? 'true' : 'false';
  const res = await executePostgresSql<any>(
    `SELECT w.id::text AS id,
            w.slug,
            w.title,
            LEFT(COALESCE(w.synopsis, ''), 600) AS synopsis,
            w.cover_id,
            w.kind,
            w.status,
            w.year,
            w.views_total,
            w.content_rating,
            w.age_rating,
            ${isAdultLiteral} AS is_adult,
            (SELECT COUNT(*)::int FROM public.chapters c WHERE c.work_id = w.id) AS chapter_count,
            COALESCE(tg.names, ARRAY[]::text[]) AS tag_names,
            COALESCE(tg.slugs, ARRAY[]::text[]) AS tag_slugs
       FROM public.works w
       LEFT JOIN LATERAL (
         SELECT array_agg(x.name ORDER BY x.name) AS names,
                array_agg(COALESCE(x.slug, '') ORDER BY x.name) AS slugs
           FROM (
             SELECT t.name, t.slug
               FROM public.work_tags wt
               JOIN public.tags t ON t.id = wt.tag_id
              WHERE wt.work_id = w.id
              ORDER BY t.name
              LIMIT 4
           ) x
       ) tg ON true
      WHERE w.id = ANY($1::uuid[])
        AND w.published = true
        AND ${workModeSql(mode, 'w', useFlag)}`,
    [ids],
    env
  );

  const byId = new Map<string, HeroWork>();
  for (const row of res.rows || []) {
    byId.set(String(row.id), {
      ...row,
      chapter_count: Number(row.chapter_count || 0),
      tags: (row.tag_names || []).map((name: string, index: number) => ({
        name,
        slug: (row.tag_slugs || [])[index] || undefined
      }))
    });
  }
  return ids.map((id) => byId.get(id)).filter(Boolean) as HeroWork[];
}

async function selectFreshIds(env: any, mode: HomeMode, slot: number, useFlag: boolean): Promise<string[]> {
  let ids = await pickIds(env, mode, slot, true, true, useFlag);
  if (ids.length < 2) ids = await pickIds(env, mode, slot, true, false, useFlag);
  if (ids.length < 1) ids = await pickIds(env, mode, slot, false, false, useFlag);
  return ids;
}

async function selectAndEnrichForSlot(env: any, mode: HomeMode, slot: number): Promise<HeroWork[]> {
  const useFlag = await resolveWorksHasAdultTagFlag(env);
  const adultSlotFlag = mode === 'ADULT';
  const existing = await readManifest(env, slot, adultSlotFlag);
  if (existing.length > 0) {
    const validExisting = await enrich(env, existing, mode, useFlag);
    if (validExisting.length > 0) {
      return validExisting;
    }
    // Manifest anterior (ex.: pré-deploy misto ou obras despublicadas/reclassificadas) não tem itens válidos para este modo.
    const refreshedIds = await selectFreshIds(env, mode, slot, useFlag);
    if (!refreshedIds.length) return [];
    await writeManifest(env, slot, adultSlotFlag, refreshedIds, true);
    return enrich(env, refreshedIds, mode, useFlag);
  }

  const ids = await selectFreshIds(env, mode, slot, useFlag);
  if (!ids.length) return [];

  await writeManifest(env, slot, adultSlotFlag, ids, false);
  const winner = await readManifest(env, slot, adultSlotFlag);
  const winnerWorks = await enrich(env, winner.length ? winner : ids, mode, useFlag);
  if (winnerWorks.length > 0) return winnerWorks;
  return enrich(env, ids, mode, useFlag);
}

export async function getHeroViews(ids: string[], env: any): Promise<Record<string, number>> {
  if (!ids.length) return {};
  const res = await executePostgresSql<any>(
    `SELECT id::text AS id, views_total FROM public.works WHERE id = ANY($1::uuid[])`,
    [ids],
    env
  );
  const map: Record<string, number> = {};
  for (const row of res.rows || []) map[String(row.id)] = Number(row.views_total || 0);
  return map;
}

export async function withFreshViews(works: HeroWork[], env: any): Promise<HeroWork[]> {
  if (!works?.length) return works || [];
  try {
    const views = await getHeroViews(works.map((work) => String(work.id)), env);
    return works.map((work) => ({ ...work, views_total: views[String(work.id)] ?? work.views_total }));
  } catch {
    return works;
  }
}

export async function getHeroDiscovery(
  env: any,
  {
    mode,
    adultAllowed = false,
    now = Date.now()
  }: { mode?: HomeMode; adultAllowed?: boolean; now?: number } = {}
): Promise<HeroWork[]> {
  const resolvedMode: HomeMode = mode ? normalizeHomeMode(mode) : adultAllowed ? 'ADULT' : 'NORMAL';
  const slot = currentSlot(now);
  const key = `${slot}:${resolvedMode}`;
  const modeCache = cardCacheByMode[resolvedMode];
  if (modeCache?.key === key) return modeCache.works;

  const existingFlight = heroInFlight.get(key);
  if (existingFlight && Date.now() - existingFlight.startedAt < MAX_HERO_FLIGHT_AGE_MS) {
    return existingFlight.promise;
  }

  const flight = (async () => {
    try {
      const works = await selectAndEnrichForSlot(env, resolvedMode, slot);
      if (works.length) {
        cardCacheByMode[resolvedMode] = { key, works };
        lastKnownGoodByMode[resolvedMode] = works;
        return works;
      }
      return [];
    } catch (error: any) {
      console.warn('[HERO_DISCOVERY_ERROR]', resolvedMode, error?.message || error);
      const cached = cardCacheByMode[resolvedMode];
      if (cached?.works?.length) return cached.works;
      return lastKnownGoodByMode[resolvedMode] || [];
    }
  })().finally(() => {
    if (heroInFlight.get(key)?.promise === flight) {
      heroInFlight.delete(key);
    }
  });
  heroInFlight.set(key, { promise: flight, startedAt: Date.now() });
  return flight;
}
