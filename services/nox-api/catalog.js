// Rotas de catálogo (somente leitura) — consumidas pelo Astro SSR.
import {
  buildTitleAliasSearchCondition,
  buildWorkSearchCondition,
  buildWorkSearchRelevanceOrder,
  escapeLike,
  normalizeSearchTokens,
} from './search-helper.js';

const LIM_MAX = 100;

/**
 * @typedef {{ query: Record<string, any>, params: Record<string, string>, cookies?: Record<string, string | undefined> }} CatalogRequest
 * @typedef {{ code: (status: number) => { send: (body: any) => any }, header?: (name: string, value: string) => any }} CatalogReply
 * @typedef {{ query: (sql: string, params?: any[]) => Promise<{ rows: any[] }> }} CatalogPool
 * @typedef {{ get: (path: string, opts: any, handler: (req: CatalogRequest, reply: CatalogReply) => Promise<any>) => void }} CatalogApp
 */

/**
 * @param {any} v
 * @param {number} d
 * @param {number} min
 * @param {number} max
 */
function intOr(v, d, min, max) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return d;
  return Math.min(Math.max(n, min), max);
}

/**
 * @param {any} v
 * @param {number} min
 * @param {number} max
 */
function optInt(v, min, max) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number.parseInt(String(v).trim(), 10);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

const NORMAL_WORK_SQL = "w.content_rating::text <> 'ADULT_18' AND COALESCE(w.age_rating, 0) < 18";

/**
 * @param {CatalogRequest} req
 * @param {CatalogPool} pool
 */
async function isAdultAuthorized(req, pool) {
  const tok = req.cookies?.['nox-auth-token'];
  if (tok) {
    try {
      const { rows } = await pool.query(
        `SELECT m.age_status
           FROM public.api_session s
           JOIN public.members m ON m.id = s.user_id
          WHERE s.token = $1 AND s.expires_at > now()
          LIMIT 1`,
        [tok]
      );
      return rows[0]?.age_status === 'ADULT';
    } catch {
      return false;
    }
  }
  return req.cookies?.['nox-age-status'] === 'ADULT';
}

/**
 * @param {CatalogApp} app
 * @param {CatalogPool} pool
 */
export default async function catalog(app, pool) {
  // lista com busca opcional, paginação por offset
  // nox:filtros-v2
  app.get('/api/obras', { config: { rateLimit: { max: 2000, timeWindow: '1 minute' } } }, async (req, reply) => {
    const limit = intOr(req.query.limit, 20, 1, LIM_MAX);
    const offset = intOr(req.query.offset, 0, 0, 1_000_000);
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const kind = typeof req.query.kind === 'string' ? req.query.kind.toUpperCase() : '';
    const status = typeof req.query.status === 'string' ? req.query.status.toUpperCase() : '';
    const allowedSorts = ['recentes', 'populares', 'az', 'pub_desc', 'pub_asc', 'relevancia'];
    const sort = allowedSorts.includes(String(req.query.sort)) ? String(req.query.sort) : 'recentes';

    const ano = optInt(req.query.ano, 1900, 2200);
    const anoMin = optInt(req.query.ano_min, 1900, 2200);
    const anoMax = optInt(req.query.ano_max, 1900, 2200);
    const capsFaixa = ['curta', 'media', 'longa'].includes(String(req.query.caps_faixa))
      ? String(req.query.caps_faixa)
      : '';
    let capsMin = optInt(req.query.caps_min, 0, 100_000);
    let capsMax = optInt(req.query.caps_max, 0, 100_000);
    if (capsFaixa === 'curta') {
      if (capsMin === null) capsMin = 1;
      if (capsMax === null) capsMax = 20;
    } else if (capsFaixa === 'media') {
      if (capsMin === null) capsMin = 21;
      if (capsMax === null) capsMax = 80;
    } else if (capsFaixa === 'longa') {
      if (capsMin === null) capsMin = 81;
    }

    const adultRequested = req.query.adult === '1' || req.query.incluir_adulto === '1';
    const allowAdult = adultRequested && (await isAdultAuthorized(req, pool));

    // placeholders da lista começam em $3 (1 = limit, 2 = offset)
    // Unpublished works/chapters never leave this public API (B-064, same rule as mihon.js / B-029).
    const cond = ['w.published IS NOT FALSE'];
    if (!allowAdult) {
      cond.push(NORMAL_WORK_SQL);
    }
    /** @type {any[]} */
    const fp = [];
    if (q) {
      const parsed = normalizeSearchTokens(q);
      if (parsed && parsed.tokens.length <= 1) {
        const s = buildWorkSearchCondition('w.', q, fp.length + 3);
        const ta = buildTitleAliasSearchCondition('w.', q, fp.length + 3 + s.params.length);
        if (s.clause && ta.clause) {
          fp.push(...s.params, ...ta.params);
          cond.push(`(${s.clause} AND ${ta.clause})`);
        }
      } else {
        const ta = buildTitleAliasSearchCondition('w.', q, fp.length + 3);
        if (ta.clause) {
          fp.push(...ta.params);
          cond.push(ta.clause);
        }
      }
    }
    if (kind) { fp.push(kind); cond.push('w.kind::text = $' + (fp.length + 2)); }
    if (status) { fp.push(status); cond.push('w.status::text = $' + (fp.length + 2)); }
    if (ano !== null) { fp.push(ano); cond.push('w.year = $' + (fp.length + 2)); }
    if (anoMin !== null) { fp.push(anoMin); cond.push('w.year >= $' + (fp.length + 2)); }
    if (anoMax !== null) { fp.push(anoMax); cond.push('w.year <= $' + (fp.length + 2)); }
    if (capsMin !== null) {
      fp.push(capsMin);
      cond.push('(SELECT count(*)::int FROM chapters c WHERE c.work_id = w.id AND c.published_at IS NOT NULL) >= $' + (fp.length + 2));
    }
    if (capsMax !== null) {
      fp.push(capsMax);
      cond.push('(SELECT count(*)::int FROM chapters c WHERE c.work_id = w.id AND c.published_at IS NOT NULL) <= $' + (fp.length + 2));
    }

    const filtro = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
    const filtroTot = filtro.replace(/\$(\d+)/g, (_, d) => '$' + (Number(d) - 2));
    const ordem = sort === 'populares' ? 'w.views_total DESC NULLS LAST, w.id ASC'
      : sort === 'az' ? 'w.title ASC, w.id ASC'
      : sort === 'pub_desc' ? 'w.year DESC NULLS LAST, w.id ASC'
      : sort === 'pub_asc' ? 'w.year ASC NULLS LAST, w.id ASC'
      : 'w.updated_at DESC NULLS LAST, w.id ASC';
    const rank = q && (sort === 'recentes' || sort === 'relevancia')
      ? buildWorkSearchRelevanceOrder('w.', q, fp.length + 3)
      : { orderPrefix: '', params: [] };
    const ordemFinal = rank.orderPrefix ? `${rank.orderPrefix}${ordem}` : ordem;

    const { rows } = await pool.query(
      `SELECT w.id, w.slug, w.title, w.kind, w.status, w.year, w.cover_id,
              w.latest_chapter_published_at, w.views_total,
              (SELECT count(*) FROM chapters c WHERE c.work_id = w.id AND c.published_at IS NOT NULL) AS capitulos
         FROM works w
         ${filtro}
        ORDER BY ${ordemFinal}
        LIMIT $1 OFFSET $2`,
      [limit, offset, ...fp, ...rank.params]
    );
    const tot = await pool.query(
      `SELECT count(*)::int AS n FROM works w ${filtroTot}`,
      fp
    );

    let suggestions;
    if (rows.length === 0 && q.length >= 3) {
      const parsed = normalizeSearchTokens(q);
      if (parsed) {
        try {
          const sugCond = ['w.published IS NOT FALSE'];
          if (!allowAdult) sugCond.push(NORMAL_WORK_SQL);
          const sugRes = await pool.query(
            `SELECT w.id, w.slug, w.title,
                    GREATEST(
                      word_similarity($1, lower(w.title)),
                      similarity($1, lower(w.title)),
                      word_similarity($1, lower(COALESCE(array_to_string(w.aliases, ' '), '')))
                    ) AS sim
               FROM works w
              WHERE ${sugCond.join(' AND ')}
                AND (w.title % $2 OR $2 <% w.title OR w.search_text % $1 OR $1 <% w.search_text OR w.search_text ILIKE $3 OR w.search_text ILIKE $4)
                AND GREATEST(
                  word_similarity($1, lower(w.title)),
                  similarity($1, lower(w.title)),
                  word_similarity($1, lower(COALESCE(array_to_string(w.aliases, ' '), '')))
                ) >= 0.35
              ORDER BY sim DESC, w.views_total DESC NULLS LAST, w.id ASC
              LIMIT 5`,
            [
              parsed.normPhrase,
              parsed.clean,
              `%${escapeLike(parsed.normPhrase.slice(0, 3))}%`,
              `%${escapeLike(parsed.normPhrase.slice(-3))}%`,
            ]
          );
          if (sugRes.rows?.length) {
            suggestions = sugRes.rows.map((r) => ({ id: r.id, slug: r.slug, title: r.title }));
          }
        } catch {
          /* ignore if pg_trgm is unavailable */
        }
      }
    }

    if (allowAdult && typeof reply?.header === 'function') {
      reply.header('cache-control', 'private, no-store');
    }

    return {
      total: tot.rows[0].n,
      limit,
      offset,
      kind,
      status,
      sort,
      itens: rows,
      ...(suggestions ? { suggestions } : {}),
    };
  });

  app.get('/api/filtros', { config: { rateLimit: { max: 2000, timeWindow: '1 minute' } } }, async () => {
    const kinds = await pool.query(
      `SELECT kind AS valor, count(*)::int AS n FROM works w WHERE w.published IS NOT FALSE AND ${NORMAL_WORK_SQL} AND w.kind IS NOT NULL AND w.kind <> '' GROUP BY kind ORDER BY n DESC`
    );
    const status = await pool.query(
      `SELECT status AS valor, count(*)::int AS n FROM works w WHERE w.published IS NOT FALSE AND ${NORMAL_WORK_SQL} AND w.status IS NOT NULL AND w.status <> '' GROUP BY status ORDER BY n DESC`
    );
    return { kinds: kinds.rows, status: status.rows };
  });

  app.get('/api/obras/:slug', { config: { rateLimit: { max: 2000, timeWindow: '1 minute' } } }, async (req, reply) => {
    const allowAdult = await isAdultAuthorized(req, pool);
    const { rows } = await pool.query(
      `SELECT w.id, w.slug, w.title, w.aliases, w.synopsis, w.description, w.author, w.artist,
              w.kind, w.status, w.year, w.age_rating, w.content_rating, w.published, w.cover_id, w.views_total,
              w.latest_chapter_published_at,
              (SELECT count(*) FROM chapters c WHERE c.work_id = w.id AND c.published_at IS NOT NULL) AS capitulos
         FROM works w WHERE w.slug = $1 AND w.published IS NOT FALSE LIMIT 1`,
      [req.params.slug]
    );
    const work = rows[0];
    if (!work || (!allowAdult && (work.content_rating === 'ADULT_18' || Number(work.age_rating || 0) >= 18))) {
      return reply.code(404).send({ error: 'obra_nao_encontrada' });
    }
    return work;
  });

  // capítulos publicados da obra, ordem de leitura
  app.get('/api/obras/:slug/capitulos', { config: { rateLimit: { max: 2000, timeWindow: '1 minute' } } }, async (req, reply) => {
    const allowAdult = await isAdultAuthorized(req, pool);
    const limit = intOr(req.query.limit, 50, 1, LIM_MAX);
    const offset = intOr(req.query.offset, 0, 0, 1_000_000);
    const obra = await pool.query(
      'SELECT id, content_rating, age_rating FROM works WHERE slug = $1 AND published IS NOT FALSE LIMIT 1',
      [req.params.slug]
    );
    const w = obra.rows[0];
    if (!w || (!allowAdult && (w.content_rating === 'ADULT_18' || Number(w.age_rating || 0) >= 18))) {
      return reply.code(404).send({ error: 'obra_nao_encontrada' });
    }
    const { rows } = await pool.query(
      `SELECT c.id, c.number, c.display_number, c.title, c.published_at, c.views_total,
              (SELECT count(*) FROM pages p WHERE p.chapter_id = c.id) AS paginas
         FROM chapters c
        WHERE c.work_id = $1 AND c.published_at IS NOT NULL
        ORDER BY c.number ASC NULLS LAST
        LIMIT $2 OFFSET $3`,
      [w.id, limit, offset]
    );
    return { total: rows.length, limit, offset, itens: rows };
  });

  // capítulo isolado (cabeçalho do leitor)
  app.get('/api/capitulos/:id', { config: { rateLimit: { max: 2000, timeWindow: '1 minute' } } }, async (req, reply) => {
    const allowAdult = await isAdultAuthorized(req, pool);
    const { rows } = await pool.query(
      `SELECT c.id, c.number, c.display_number, c.title, c.published_at, c.language,
              w.slug AS obra_slug, w.title AS obra_titulo, w.content_rating, w.age_rating,
              (SELECT count(*) FROM pages p WHERE p.chapter_id = c.id) AS paginas,
              (SELECT c2.id FROM chapters c2
                WHERE c2.work_id = c.work_id AND c2.published_at IS NOT NULL
                  AND c2.number < c.number
                ORDER BY c2.number DESC LIMIT 1) AS prev_id,
              (SELECT c2.id FROM chapters c2
                WHERE c2.work_id = c.work_id AND c2.published_at IS NOT NULL
                  AND c2.number > c.number
                ORDER BY c2.number ASC LIMIT 1) AS next_id
         FROM chapters c JOIN works w ON w.id = c.work_id
        WHERE c.id = $1 AND c.published_at IS NOT NULL AND w.published IS NOT FALSE LIMIT 1`,
      [req.params.id]
    );
    const ch = rows[0];
    if (!ch || (!allowAdult && (ch.content_rating === 'ADULT_18' || Number(ch.age_rating || 0) >= 18))) {
      return reply.code(404).send({ error: 'capitulo_nao_encontrado' });
    }
    return ch;
  });

  // páginas na ordem de leitura, com metadados de mídia (a mídia em si vem pelo gateway)
  app.get('/api/capitulos/:id/paginas', { config: { rateLimit: { max: 2000, timeWindow: '1 minute' } } }, async (req, reply) => {
    const allowAdult = await isAdultAuthorized(req, pool);
    const cap = await pool.query(
      `SELECT c.id, w.content_rating, w.age_rating FROM chapters c JOIN works w ON w.id = c.work_id
        WHERE c.id = $1 AND c.published_at IS NOT NULL AND w.published IS NOT FALSE LIMIT 1`,
      [req.params.id]
    );
    const c = cap.rows[0];
    if (!c || (!allowAdult && (c.content_rating === 'ADULT_18' || Number(c.age_rating || 0) >= 18))) {
      return reply.code(404).send({ error: 'capitulo_nao_encontrado' });
    }
    const { rows } = await pool.query(
      `SELECT p.position, p.media_id, p.width, p.height,
              m.mime, m.bytes, m.storage_ready, m.access_class
         FROM pages p LEFT JOIN media m ON m.id = p.media_id
        WHERE p.chapter_id = $1
        ORDER BY p.position ASC`,
      [req.params.id]
    );
    return { capitulo: req.params.id, paginas: rows.length, itens: rows };
  });
}
