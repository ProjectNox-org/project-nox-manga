import { json } from '@sveltejs/kit';
import { parseOptionalHomeMode } from '$lib/adult-classification';
import { isAdultAccessAuthorized, resolveServerAgeStatus } from '$lib/server/age-access';
import { fetchCatalogFromYugabyte } from '$lib/server/yugabyte';

export const GET = async ({ url, locals, cookies, platform }: any) => {
  const sortParam = url.searchParams.get('sort') || 'latest';
  const q = (url.searchParams.get('q') || url.searchParams.get('search') || '').trim();
  const offset = Math.max(0, parseInt(url.searchParams.get('offset') || '0', 10));
  const limit = Math.min(24, Math.max(1, parseInt(url.searchParams.get('limit') || '8', 10)));
  const includeTotal = url.searchParams.get('include_total') !== 'false';
  const mode = parseOptionalHomeMode(url.searchParams.get('mode'));

  if (mode === 'ADULT') {
    const ageStatus = await resolveServerAgeStatus(locals, cookies, platform?.env);
    if (!isAdultAccessAuthorized(ageStatus)) {
      return json(
        { error: 'Conteúdo restrito a maiores de 18 anos', works: [], hasMore: false },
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

  const sort =
    sortParam === 'most_read' || sortParam === 'popular'
      ? 'views'
      : sortParam === 'titulo'
        ? 'titulo'
        : mode
          ? 'first_published'
          : 'recentes';

  const result = await fetchCatalogFromYugabyte(
    {
      q: q || undefined,
      sort,
      limit,
      offset,
      includeTotal,
      ...(mode ? { audienceMode: mode } : {})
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

  const headers: Record<string, string> =
    mode === 'ADULT'
      ? {
          'cache-control': 'private, no-cache, max-age=0, must-revalidate',
          vary: 'Cookie, Authorization'
        }
      : {
          'cache-control': 'public, max-age=30, s-maxage=60, stale-while-revalidate=120'
        };

  return json(
    {
      works: result.works,
      ...(includeTotal ? { total: result.total } : {}),
      hasMore: includeTotal ? offset + result.works.length < result.total : result.hasMore
    },
    { headers }
  );
};
