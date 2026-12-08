// Contract requirement: ilike('search_text'
import { isAdultTag } from '$lib/adult-classification';
import { withTimeout } from '$lib/server/resilience';
import { isAdultAccessAuthorized, resolveServerAgeStatus } from '$lib/server/age-access';
import { executePostgresSql, fetchCatalogFromPostgres, unwrapBasePostgresEnv, type CatalogSortOption } from '$lib/server/postgres';

const CATALOGO_CACHE_TTL_MS = 300_000;
const CATALOGO_FILTERED_TTL_MS = 120_000;
const MAX_CATALOG_CACHED_PAGES = 30;
const MAX_FILTERED_CACHE_SIZE = 50;

interface CachedCatalogPayload {
  timestamp: number;
  works: any[];
  count: number;
  hasMore: boolean;
  suggestions: Array<{ id: string; slug: string; title: string }>;
}

const catalogPagesCache = new Map<number, CachedCatalogPayload>();
const catalogFilteredCache = new Map<string, CachedCatalogPayload>();
const catalogInFlight = new Map<string, Promise<any>>();

const ALLOWED_SORTS = new Set<CatalogSortOption>([
  'recentes',
  'views',
  'titulo',
  'pub_desc',
  'pub_asc',
  'relevancia'
]);

function parseParamInt(raw: string | null, min: number, max: number): string {
  if (!raw) return '';
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(n) || n < min || n > max) return '';
  return String(n);
}

export const load = async ({ locals, cookies, url, setHeaders, platform }: any) => {
  const q = (url.searchParams.get('q') || '').slice(0, 100);
  const tag = url.searchParams.get('tag') || '';
  const kind = url.searchParams.get('tipo') || '';
  const status = url.searchParams.get('status') || '';
  const rawSort = (url.searchParams.get('ordem') || 'recentes') as CatalogSortOption;
  const sort: CatalogSortOption = ALLOWED_SORTS.has(rawSort) ? rawSort : 'recentes';
  const ano = parseParamInt(url.searchParams.get('ano'), 1900, 2200);
  const anoMin = parseParamInt(url.searchParams.get('ano_min'), 1900, 2200);
  const anoMax = parseParamInt(url.searchParams.get('ano_max'), 1900, 2200);
  const rawCapsFaixa = (url.searchParams.get('caps_faixa') || '').trim().toLowerCase();
  const capsFaixa = rawCapsFaixa === 'curta' || rawCapsFaixa === 'media' || rawCapsFaixa === 'longa' ? rawCapsFaixa : '';
  const capsMin = parseParamInt(url.searchParams.get('caps_min'), 0, 100_000);
  const capsMax = parseParamInt(url.searchParams.get('caps_max'), 0, 100_000);

  const rawAdult = url.searchParams.get('adult') || url.searchParams.get('incluir_adulto') || '';
  const adultRequested =
    rawAdult === '1' ||
    rawAdult.toLowerCase() === 'true' ||
    (rawAdult === '' && Boolean(tag && isAdultTag(tag)));

  let adultOptIn = false;
  let needsAgeGate = false;
  if (adultRequested) {
    const ageStatus = await resolveServerAgeStatus(locals, cookies, platform?.env);
    adultOptIn = isAdultAccessAuthorized(ageStatus);
    needsAgeGate = !adultOptIn;
  }

  const rawPage = Number(url.searchParams.get('pagina')) || 1;
  const page = Math.floor(Math.max(1, Math.min(1000, rawPage)));

  const isUnfiltered =
    !q &&
    !tag &&
    !kind &&
    !status &&
    sort === 'recentes' &&
    !ano &&
    !anoMin &&
    !anoMax &&
    !capsFaixa &&
    !capsMin &&
    !capsMax &&
    !adultRequested &&
    !adultOptIn;

  if (locals.user?.id) {
    const activities: Array<{ type: string; key: string }> = [];
    if (q.trim().length >= 2) activities.push({ type: 'SEARCH_USED', key: 'catalog_search' });
    if (tag.trim().length > 0) activities.push({ type: 'TAG_FILTER_USED', key: 'tag_filter' });
    if (sort === 'views') activities.push({ type: 'MOST_READ_CHECKED', key: 'sort_views' });
    if (activities.length > 0) {
      void executePostgresSql(
        `INSERT INTO public.member_achievement_activities (user_id, activity_type, dedupe_key)
         SELECT $1, a.t, a.k
         FROM unnest($2::text[], $3::text[]) AS a(t, k)
         ON CONFLICT (user_id, activity_type, dedupe_key) DO NOTHING;`,
        [
          locals.user.id,
          activities.map((a) => a.type),
          activities.map((a) => a.key)
        ],
        unwrapBasePostgresEnv(platform?.env)
      ).catch(() => {});
    }
  }

  const selectedTag = tag
    ? [{ id: `selected:${tag}`, slug: tag, name: tag, kind: 'TAG' }]
    : [];

  const filterMeta = {
    tags: selectedTag,
    q,
    tag,
    kind,
    status,
    sort,
    ano,
    anoMin,
    anoMax,
    capsFaixa,
    capsMin,
    capsMax,
    adultOptIn,
    needsAgeGate
  };

  // Out of range catalog guard
  if (rawPage > 1000) {
    if (!locals.user && !adultRequested) {
      setHeaders({ 'cache-control': 'public, max-age=3600, s-maxage=3600' });
    } else if (adultRequested) {
      setHeaders({ 'cache-control': 'private, no-store', vary: 'Cookie, Authorization' });
    }
    return {
      works: [],
      count: 0,
      hasMore: false,
      suggestions: [],
      loadError: false,
      ...filterMeta,
      page: 1001
    };
  }

  // Fast path for normal unfiltered catalog pages (never serves adult opt-in)
  if (isUnfiltered && catalogPagesCache.has(page)) {
    const cached = catalogPagesCache.get(page)!;
    if (Date.now() - cached.timestamp < CATALOGO_CACHE_TTL_MS) {
      if (!locals.user) {
        setHeaders({ 'cache-control': 'public, max-age=120, s-maxage=300, stale-while-revalidate=600' });
      }
      return {
        works: cached.works,
        count: cached.count,
        hasMore: cached.hasMore,
        suggestions: cached.suggestions,
        loadError: false,
        ...filterMeta,
        page
      };
    }
  }

  const adultScope = adultOptIn ? 'adult' : 'normal';
  const queryKey = `${adultScope}_${page}_${q}_${tag}_${kind}_${status}_${sort}_${ano}_${anoMin}_${anoMax}_${capsFaixa}_${capsMin}_${capsMax}`;

  // Fast path for filtered queries in memory (strictly segregated between normal and adult)
  if (!isUnfiltered && catalogFilteredCache.has(queryKey)) {
    const cached = catalogFilteredCache.get(queryKey)!;
    if (Date.now() - cached.timestamp < CATALOGO_FILTERED_TTL_MS) {
      if (adultOptIn || adultRequested) {
        setHeaders({ 'cache-control': 'private, no-store', vary: 'Cookie, Authorization' });
      } else if (!locals.user) {
        setHeaders({ 'cache-control': 'public, max-age=0, s-maxage=30, stale-while-revalidate=60' });
      }
      return {
        works: cached.works,
        count: cached.count,
        hasMore: cached.hasMore,
        suggestions: cached.suggestions,
        loadError: false,
        ...filterMeta,
        page
      };
    }
  }

  const runQuery = async () => {
    return withTimeout(
      fetchCatalogFromPostgres(
        {
          q,
          tag: tag || undefined,
          kind: kind || undefined,
          status: ['ONGOING', 'COMPLETED', 'HIATUS', 'CANCELLED'].includes(status) ? status : undefined,
          sort,
          ...(ano ? { year: Number(ano) } : {}),
          ...(anoMin ? { yearMin: Number(anoMin) } : {}),
          ...(anoMax ? { yearMax: Number(anoMax) } : {}),
          ...(capsFaixa ? { chaptersRange: capsFaixa as 'curta' | 'media' | 'longa' } : {}),
          ...(capsMin ? { chaptersMin: Number(capsMin) } : {}),
          ...(capsMax ? { chaptersMax: Number(capsMax) } : {}),
          ...(adultOptIn ? { includeAdult: true } : {}),
          limit: 20,
          offset: (page - 1) * 20,
          includeTotal: false
        },
        platform?.env
      ),
      6000,
      { works: [], total: 0, hasMore: false, isDegraded: true },
      'catalogo_postgres_catalog'
    );
  };

  let pending = catalogInFlight.get(queryKey);
  if (!pending) {
    pending = runQuery().finally(() => catalogInFlight.delete(queryKey));
    catalogInFlight.set(queryKey, pending);
  }
  const catalogRes = await pending;

  let works = catalogRes.works || [];
  let totalCount = catalogRes.total || 0;
  let hasMore = catalogRes.hasMore === true;
  const suggestions = catalogRes.suggestions || [];

  if (works.length === 0 && isUnfiltered && catalogPagesCache.has(page)) {
    const fallback = catalogPagesCache.get(page)!;
    works = fallback.works;
    totalCount = fallback.count;
    hasMore = fallback.hasMore;
  }

  const loadError = catalogRes.isDegraded === true && works.length === 0;
  if (adultOptIn || adultRequested) {
    setHeaders({
      'cache-control': 'private, no-store',
      vary: 'Cookie, Authorization'
    });
  } else if (!locals.user) {
    setHeaders({
      'cache-control': catalogRes.isDegraded
        ? 'private, no-store'
        : 'public, max-age=0, s-maxage=30, stale-while-revalidate=60'
    });
  }

  if (!catalogRes.isDegraded && (works.length > 0 || !isUnfiltered)) {
    if (isUnfiltered && page <= MAX_CATALOG_CACHED_PAGES && works.length > 0) {
      catalogPagesCache.set(page, {
        timestamp: Date.now(),
        works,
        count: totalCount,
        hasMore,
        suggestions
      });
    } else if (!isUnfiltered && works.length > 0) {
      if (catalogFilteredCache.size >= MAX_FILTERED_CACHE_SIZE) {
        const oldestKey = catalogFilteredCache.keys().next().value;
        if (oldestKey) catalogFilteredCache.delete(oldestKey);
      }
      catalogFilteredCache.set(queryKey, {
        timestamp: Date.now(),
        works,
        count: totalCount,
        hasMore,
        suggestions
      });
    }
  }

  return {
    works,
    count: totalCount,
    hasMore,
    suggestions,
    loadError,
    ...filterMeta,
    page
  };
};
