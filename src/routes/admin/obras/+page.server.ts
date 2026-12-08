import { executePostgresSql } from '$lib/server/postgres';
import { detectHasAdultTagColumn, workIsAdultSql } from '$lib/server/adult-classification';

const WORK_STATUSES = ['ONGOING', 'COMPLETED', 'HIATUS', 'CANCELLED', 'UNKNOWN'];
// Explicit orders; without one, a search ranks by relevance and the plain list by recency.
const ORDERS: Record<string, string> = {
  recentes: 'w.updated_at DESC, w.id DESC',
  antigas: 'w.updated_at ASC, w.id ASC',
  az: 'w.title COLLATE "pt-BR-x-icu" ASC, w.id ASC',
  za: 'w.title COLLATE "pt-BR-x-icu" DESC, w.id DESC'
};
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
  const situacaoRaw = (url.searchParams.get('situacao') || '').trim().toUpperCase();
  const situacao = WORK_STATUSES.includes(situacaoRaw) ? situacaoRaw : 'ALL';
  const idadeRaw = (url.searchParams.get('idade') || '').trim().toLowerCase();
  const idade = idadeRaw === 'adulto' || idadeRaw === 'livre' ? idadeRaw : 'ALL';
  const ordemRaw = (url.searchParams.get('ordem') || '').trim().toLowerCase();
  const ordem = ordemRaw in ORDERS ? ordemRaw : '';
  const page = Math.max(
    1,
    parseInt(url.searchParams.get('pagina') || url.searchParams.get('page') || '1', 10) || 1
  );
  const perPage = Math.min(
    100,
    Math.max(10, parseInt(url.searchParams.get('limite') || '25', 10) || 25)
  );

  const cacheKey = `admin:obras:${search}:${kind}:${status}:${situacao}:${idade}:${ordem}:${page}:${perPage}`;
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
        baseClauses.push(`w.kind = $${baseParams.length}`);
      }
      if (status === 'PUBLISHED') {
        baseClauses.push(`w.published = true`);
      } else if (status === 'DRAFT') {
        baseClauses.push(`(w.published IS NULL OR w.published = false)`);
      }
      if (situacao !== 'ALL') {
        baseParams.push(situacao);
        baseClauses.push(`w.status = $${baseParams.length}`);
      }
      // Same +18 rule as the public site (content_rating, age_rating >= 18 or an adult tag).
      if (idade === 'adulto' || idade === 'livre') {
        const useFlag = await detectHasAdultTagColumn(executePostgresSql, platform?.env);
        if (idade === 'adulto') baseClauses.push(workIsAdultSql('w', useFlag));
        else baseClauses.push(`NOT ${workIsAdultSql('w', useFlag)}`);
      }

      // A failed query must not look like "0 obras" (B-056): errors propagate, so nothing is cached either.
      // orderParams are numbered after the match params and sent only with the page query:
      // Postgres rejects a parameter the count query does not use ("could not determine data type").
      const runList = async (match: string | null, extra: any[], orderSql: string, orderParams: any[] = []) => {
        const params = [...baseParams, ...extra];
        const whereSql = [...baseClauses, ...(match ? [match] : [])].join(' AND ');
        const [countRes, dataRes] = await Promise.all([
          executePostgresSql<{ cnt: number }>(
            `SELECT COUNT(*)::int AS cnt FROM public.works w WHERE ${whereSql};`,
            params,
            platform?.env
          ),
          executePostgresSql(
            `SELECT w.id, w.slug, w.title, w.aliases, w.synopsis, w.description, w.author, w.artist, w.kind, w.status, w.year, w.age_rating, w.published, w.featured, w.cover_id, w.updated_at, w.created_at, w.content_rating, w.views_total
             FROM public.works w
             WHERE ${whereSql}
             ORDER BY ${orderSql}
             LIMIT $${params.length + orderParams.length + 1} OFFSET $${params.length + orderParams.length + 2};`,
            [...params, ...orderParams, perPage, (page - 1) * perPage],
            platform?.env
          ),
        ]);
        return { total: countRes.rows[0]?.cnt || 0, works: dataRes.rows || [] };
      };

      // id breaks updated_at ties so pages never repeat or skip a work (B03-012/014).
      let result;
      let fuzzy = false;
      if (!search) {
        result = await runList(null, [], ORDERS[ordem || 'recentes']);
      } else {
        const n = baseParams.length;
        // search_text also carries the accent-folded form (index_work_search), so 'cronicas' finds 'Crônicas'.
        // Relevance: exact title/slug first, then title prefix, then recency.
        // An exact source id or source slug (Importer mapping) also finds the canonical work (B03-008).
        const match =
          `(w.search_text ILIKE $${n + 1} OR w.title ILIKE $${n + 1} OR w.slug ILIKE $${n + 1} OR w.author ILIKE $${n + 1}` +
          ` OR w.id IN (SELECT m.work_id FROM public.importer_work_mappings m WHERE m.source_work_id = $${n + 2} OR m.source_slug = $${n + 2}))`;
        result = ordem
          ? await runList(match, [`%${search}%`, search], ORDERS[ordem])
          : await runList(
              match,
              [`%${search}%`, search],
              `(lower(w.title) = lower($${n + 2}) OR w.slug = lower($${n + 2})) DESC, w.title ILIKE ($${n + 2} || '%') DESC, w.updated_at DESC, w.id DESC`
            );
        // Nothing matched: offer close spellings (pg_trgm word similarity, served by the GIN index on search_text).
        // Only as a labelled fallback: in the main OR it forced a full scan (~1 s on 33k works vs ~40 ms here).
        if (result.total === 0 && search.length >= 4) {
          result = await runList(
            `$${n + 1} <% w.search_text`,
            [search],
            ordem ? ORDERS[ordem] : `word_similarity($${n + 1}, w.search_text) DESC, w.updated_at DESC, w.id DESC`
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
        selectedSituacao: situacao,
        selectedIdade: idade,
        selectedOrdem: ordem,
        fuzzy,
        listFailed: false
      };
    }
  ).catch((err: unknown) => {
    console.error('[admin/obras] listagem falhou:', err instanceof Error ? err.message : err);
    return { works: [], total: null, page, perPage, totalPages: 1, search, selectedKind: kind, selectedStatus: status, selectedSituacao: situacao, selectedIdade: idade, selectedOrdem: ordem, fuzzy: false, listFailed: true };
  });
};
