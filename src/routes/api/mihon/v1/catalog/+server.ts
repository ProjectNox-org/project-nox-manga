import { json } from '@sveltejs/kit';
import { verifyMihonAuth } from '$lib/server/mihon';
import { fetchCatalogFromPostgres, type CatalogSortOption } from '$lib/server/postgres';
import { isAdultTag, isAdultWork } from '$lib/adult-classification';

const VALID_KINDS = new Set(['MANGA', 'MANHWA', 'MANHUA', 'WEBTOON', 'ONE_SHOT', 'DOUJINSHI', 'COMIC']);
const VALID_STATUSES = new Set(['ONGOING', 'COMPLETED', 'HIATUS', 'CANCELLED']);

export const GET = async ({ request, url, platform }: any) => {
  const rawMode = (url.searchParams.get('mode') || 'NORMAL').trim().toUpperCase();
  const mode: 'NORMAL' | 'ADULT' | 'ALL' =
    rawMode === 'ADULT' ? 'ADULT' : rawMode === 'ALL' ? 'ALL' : 'NORMAL';

  const tag = (url.searchParams.get('tag') || '').trim().toLowerCase() || undefined;
  const requiresAdult = mode === 'ADULT' || mode === 'ALL' || Boolean(tag && isAdultTag(tag));

  if (requiresAdult) {
    const auth = await verifyMihonAuth(request, platform?.env);
    if (!auth.authenticated || auth.ageStatus !== 'ADULT') {
      return json(
        {
          error: 'Conteúdo adulto (+18) requer conta Project Nox conectada e elegível.',
          works: [],
          has_more: false
        },
        {
          status: 403,
          headers: {
            'Cache-Control': 'private, no-store, no-cache, must-revalidate',
            Vary: 'Authorization'
          }
        }
      );
    }
  }

  const page = Math.max(1, Number.parseInt(url.searchParams.get('page') || '1', 10) || 1);
  const limit = Math.min(50, Math.max(1, Number.parseInt(url.searchParams.get('limit') || '24', 10) || 24));
  const offset = (page - 1) * limit;
  const q = (url.searchParams.get('query') || url.searchParams.get('q') || '').trim() || undefined;

  const rawSort = (url.searchParams.get('sort') || 'views').trim().toLowerCase();
  const sort: CatalogSortOption =
    rawSort === 'popular' || rawSort === 'views' || rawSort === 'most_read'
      ? 'views'
      : rawSort === 'titulo' || rawSort === 'title' || rawSort === 'az'
        ? 'titulo'
        : rawSort === 'pub_desc'
          ? 'pub_desc'
          : rawSort === 'pub_asc'
            ? 'pub_asc'
            : rawSort === 'first_published'
              ? 'first_published'
              : rawSort === 'relevancia' || rawSort === 'relevance'
                ? 'relevancia'
                : 'recentes';

  const rawKind = (url.searchParams.get('kind') || '').trim().toUpperCase();
  const kind = VALID_KINDS.has(rawKind) ? rawKind : undefined;

  const rawStatus = (url.searchParams.get('status') || '').trim().toUpperCase();
  const status = VALID_STATUSES.has(rawStatus) ? rawStatus : undefined;

  const catalogRes = await fetchCatalogFromPostgres(
    {
      q,
      sort,
      limit,
      offset,
      includeTotal: true,
      ...(tag ? { tag } : {}),
      ...(kind ? { kind } : {}),
      ...(status ? { status } : {}),
      ...(mode === 'ADULT'
        ? { audienceMode: 'ADULT' as const }
        : mode === 'ALL'
          ? { includeAdult: true }
          : { audienceMode: 'NORMAL' as const })
    },
    platform?.env
  );

  if (catalogRes.isDegraded) {
    return json(
      { error: 'Catálogo temporariamente indisponível.' },
      { status: 503, headers: { 'Cache-Control': 'private, no-store' } }
    );
  }

  let works = catalogRes.works || [];
  if (!requiresAdult) {
    works = works.filter((w) => !isAdultWork(w));
  }

  const mediaBaseUrl = (platform?.env?.MEDIA_CDN_URL || '').replace(/\/+$/, '') || url.origin;
  const items = works.map((w) => ({
    id: w.id,
    title: w.title,
    alternative_titles: w.aliases || [],
    slug: w.slug,
    kind: w.kind,
    status: w.status,
    year: w.year ?? null,
    age_rating: w.age_rating ?? null,
    content_rating: w.content_rating || 'GENERAL',
    author: w.author || null,
    artist: w.artist || null,
    synopsis: w.synopsis || w.description || null,
    cover_url: w.cover_id ? `${mediaBaseUrl}/media/${w.cover_id}` : null,
    updated_at: w.updated_at
  }));

  const total = catalogRes.total;
  const headers: Record<string, string> = requiresAdult
    ? {
        'Cache-Control': 'private, no-cache, no-store, must-revalidate',
        Vary: 'Authorization'
      }
    : {
        'Cache-Control': 'public, max-age=60, s-maxage=300, stale-while-revalidate=600'
      };

  return json(
    {
      ok: true,
      mode: requiresAdult ? mode : 'NORMAL',
      page,
      limit,
      total,
      has_more: offset + items.length < total,
      works: items
    },
    { headers }
  );
};
