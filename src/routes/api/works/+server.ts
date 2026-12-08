import { json } from '@sveltejs/kit';
import { isAdultTag, parseOptionalHomeMode } from '$lib/adult-classification';
import { isAdultAccessAuthorized, resolveServerAgeStatus } from '$lib/server/age-access';
import { fetchCatalogFromPostgres, type CatalogSortOption } from '$lib/server/postgres';

function parseOptionalInt(raw: string | null, min: number, max: number): number | undefined {
  if (!raw) return undefined;
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(n) || n < min || n > max) return undefined;
  return n;
}

export const GET = async ({ url, locals, cookies, platform }: any) => {
  const sortParam = (url.searchParams.get('sort') || url.searchParams.get('ordem') || 'latest').trim();
  const q = (url.searchParams.get('q') || url.searchParams.get('search') || '').trim();
  const limit = Math.min(24, Math.max(1, parseInt(url.searchParams.get('limit') || '8', 10) || 8));
  const rawOffset = url.searchParams.get('offset');
  const rawPage = url.searchParams.get('pagina');
  const offset = rawOffset !== null
    ? Math.max(0, parseInt(rawOffset, 10) || 0)
    : rawPage !== null
      ? Math.max(0, (Math.max(1, Math.min(1000, parseInt(rawPage, 10) || 1)) - 1) * limit)
      : 0;
  const includeTotal = url.searchParams.get('include_total') !== 'false';
  const mode = parseOptionalHomeMode(url.searchParams.get('mode'));

  const tag = (url.searchParams.get('tag') || '').trim() || undefined;
  const rawAdult = url.searchParams.get('adult') || url.searchParams.get('incluir_adulto') || '';
  const adultOptIn =
    rawAdult === '1' ||
    rawAdult.toLowerCase() === 'true' ||
    (rawAdult === '' && Boolean(tag && isAdultTag(tag)));

  if (mode === 'ADULT' || adultOptIn) {
    const ageStatus = await resolveServerAgeStatus(locals, cookies, platform?.env);
    if (!isAdultAccessAuthorized(ageStatus)) {
      return json(
        {
          error: mode === 'ADULT'
            ? 'Conteúdo restrito a maiores de 18 anos'
            : 'Confirmação de maioridade (+18) necessária',
          ...(adultOptIn && mode !== 'ADULT' ? { ageGateRequired: true } : {}),
          works: [],
          hasMore: false
        },
        {
          status: 403,
          headers: {
            'cache-control': 'private, no-store, no-cache, must-revalidate',
            vary: 'Cookie, Authorization'
          }
        }
      );
    }
  }

  const sort: CatalogSortOption =
    sortParam === 'most_read' || sortParam === 'popular' || sortParam === 'views'
      ? 'views'
      : sortParam === 'titulo'
        ? 'titulo'
        : sortParam === 'pub_desc'
          ? 'pub_desc'
          : sortParam === 'pub_asc'
            ? 'pub_asc'
            : sortParam === 'relevancia'
              ? 'relevancia'
              : mode && sortParam === 'latest'
                ? 'first_published'
                : 'recentes';

  const kind = (url.searchParams.get('kind') || url.searchParams.get('tipo') || '').trim().toUpperCase() || undefined;
  const rawStatus = (url.searchParams.get('status') || '').trim().toUpperCase();
  const status = ['ONGOING', 'COMPLETED', 'HIATUS', 'CANCELLED'].includes(rawStatus) ? rawStatus : undefined;
  const year = parseOptionalInt(url.searchParams.get('ano'), 1900, 2200);
  const yearMin = parseOptionalInt(url.searchParams.get('ano_min'), 1900, 2200);
  const yearMax = parseOptionalInt(url.searchParams.get('ano_max'), 1900, 2200);
  const rawCapsFaixa = (url.searchParams.get('caps_faixa') || '').trim().toLowerCase();
  const chaptersRange =
    rawCapsFaixa === 'curta' || rawCapsFaixa === 'media' || rawCapsFaixa === 'longa'
      ? rawCapsFaixa
      : undefined;
  const chaptersMin = parseOptionalInt(url.searchParams.get('caps_min'), 0, 100_000);
  const chaptersMax = parseOptionalInt(url.searchParams.get('caps_max'), 0, 100_000);

  const result = await fetchCatalogFromPostgres(
    {
      q: q || undefined,
      sort,
      limit,
      offset,
      includeTotal,
      ...(tag ? { tag } : {}),
      ...(kind ? { kind } : {}),
      ...(status ? { status } : {}),
      ...(year !== undefined ? { year } : {}),
      ...(yearMin !== undefined ? { yearMin } : {}),
      ...(yearMax !== undefined ? { yearMax } : {}),
      ...(chaptersRange ? { chaptersRange } : {}),
      ...(chaptersMin !== undefined ? { chaptersMin } : {}),
      ...(chaptersMax !== undefined ? { chaptersMax } : {}),
      ...(mode ? { audienceMode: mode } : adultOptIn ? { includeAdult: true } : {})
    },
    platform?.env
  );

  if (result.isDegraded) {
    return json(
      { error: 'Catálogo temporariamente indisponível' },
      {
        status: 503,
        headers: { 'cache-control': 'private, no-store' }
      }
    );
  }

  const isPrivateAdult = mode === 'ADULT' || adultOptIn;
  const headers: Record<string, string> = isPrivateAdult
    ? {
        'cache-control': 'private, no-cache, max-age=0, must-revalidate',
        vary: 'Cookie, Authorization'
      }
    : {
        'cache-control': 'public, max-age=30, s-maxage=60, stale-while-revalidate=120'
      };

  const suggestions = result.suggestions && result.suggestions.length > 0 ? result.suggestions : undefined;

  return json(
    {
      works: result.works,
      ...(includeTotal ? { total: result.total } : {}),
      hasMore: includeTotal ? offset + result.works.length < result.total : result.hasMore,
      ...(suggestions
        ? {
            suggestions,
            didYouMean: suggestions.map((s) => s.title)
          }
        : {})
    },
    { headers }
  );
};
