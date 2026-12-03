import { executeYugabyteSql } from '$lib/server/yugabyte';
import {
  adminAuxPanelCache,
  adminAuxPanelFlights,
  withSingleFlightCache
} from '$lib/server/admin-cache';

export const load = async ({ url, platform }: any) => {
  const search = (url.searchParams.get('q') || '').trim();
  const kind = (
    url.searchParams.get('tipo') ||
    url.searchParams.get('kind') ||
    url.searchParams.get('formato') ||
    'ALL'
  ).trim();
  const status = (url.searchParams.get('status') || 'ALL').trim();
  const page = Math.max(
    1,
    parseInt(url.searchParams.get('pagina') || url.searchParams.get('page') || '1', 10) || 1
  );
  const perPage = Math.min(
    100,
    Math.max(10, parseInt(url.searchParams.get('limite') || '25', 10) || 25)
  );

  const cacheKey = `admin:obras:${search}:${kind}:${status}:${page}:${perPage}`;
  return withSingleFlightCache(
    adminAuxPanelCache,
    adminAuxPanelFlights,
    cacheKey,
    20_000,
    async () => {
      const baseClauses: string[] = ['1=1'];
      const baseParams: any[] = [];

      if (kind !== 'ALL') {
        baseParams.push(kind);
        baseClauses.push(`kind = $${baseParams.length}`);
      }
      if (status === 'PUBLISHED') {
        baseClauses.push(`published = true`);
      } else if (status === 'DRAFT') {
        baseClauses.push(`(published IS NULL OR published = false)`);
      }

      // A failed query must not look like "0 obras" (B-056): errors propagate, so nothing is cached either.
      // orderParams are numbered after the match params and sent only with the page query:
      // Postgres rejects a parameter the count query does not use ("could not determine data type").
      const runList = async (match: string | null, extra: any[], orderSql: string, orderParams: any[] = []) => {
        const params = [...baseParams, ...extra];
        const whereSql = [...baseClauses, ...(match ? [match] : [])].join(' AND ');
        const countRes = await executeYugabyteSql<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt FROM public.works WHERE ${whereSql};`,
          params,
          platform?.env
        );
        const dataRes = await executeYugabyteSql(
          `SELECT id, slug, title, aliases, synopsis, description, author, artist, kind, status, year, age_rating, published, featured, cover_id, updated_at, created_at, content_rating, views_total
           FROM public.works
           WHERE ${whereSql}
           ORDER BY ${orderSql}
           LIMIT $${params.length + orderParams.length + 1} OFFSET $${params.length + orderParams.length + 2};`,
          [...params, ...orderParams, perPage, (page - 1) * perPage],
          platform?.env
        );
        return { total: countRes.rows[0]?.cnt || 0, works: dataRes.rows || [] };
      };

      // id breaks updated_at ties so pages never repeat or skip a work (B03-012/014).
      let result;
      let fuzzy = false;
      if (!search) {
        result = await runList(null, [], 'updated_at DESC, id DESC');
      } else {
        const n = baseParams.length;
        // search_text also carries the accent-folded form (index_work_search), so 'cronicas' finds 'Crônicas'.
        // Relevance: exact title/slug first, then title prefix, then recency.
        result = await runList(
          `(search_text ILIKE $${n + 1} OR title ILIKE $${n + 1} OR slug ILIKE $${n + 1} OR author ILIKE $${n + 1})`,
          [`%${search}%`],
          `(lower(title) = lower($${n + 2}) OR slug = lower($${n + 2})) DESC, title ILIKE ($${n + 2} || '%') DESC, updated_at DESC, id DESC`,
          [search]
        );
        // Nothing matched: offer close spellings (pg_trgm word similarity, served by the GIN index on search_text).
        // Only as a labelled fallback: in the main OR it forced a full scan (~1 s on 33k works vs ~40 ms here).
        if (result.total === 0 && search.length >= 4) {
          result = await runList(
            `$${n + 1} <% search_text`,
            [search],
            `word_similarity($${n + 1}, search_text) DESC, updated_at DESC, id DESC`
          );
          fuzzy = result.total > 0;
        }
      }
      const { works, total } = result;
      const totalPages = Math.ceil(total / perPage) || 1;

      return {
        works,
        total,
        page,
        perPage,
        totalPages,
        search,
        selectedKind: kind,
        selectedStatus: status,
        fuzzy,
        listFailed: false
      };
    }
  ).catch((err: unknown) => {
    console.error('[admin/obras] listagem falhou:', err instanceof Error ? err.message : err);
    return { works: [], total: null, page, perPage, totalPages: 1, search, selectedKind: kind, selectedStatus: status, fuzzy: false, listFailed: true };
  });
};
