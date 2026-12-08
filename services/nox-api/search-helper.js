/** @type {Record<string, string>} */
const ACCENT_MAP = {
  á: 'a', à: 'a', â: 'a', ã: 'a', ä: 'a', å: 'a',
  é: 'e', è: 'e', ê: 'e', ë: 'e',
  í: 'i', ì: 'i', î: 'i', ï: 'i',
  ó: 'o', ò: 'o', ô: 'o', õ: 'o', ö: 'o', ø: 'o',
  ú: 'u', ù: 'u', û: 'u', ü: 'u',
  ý: 'y', ÿ: 'y',
  ç: 'c', ñ: 'n',
};

/** @param {unknown} value */
export function foldAccents(value) {
  return String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[áàâãäåéèêëíìîïóòôõöøúùûüýÿçñ]/g, (ch) => ACCENT_MAP[ch] || ch)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC');
}

/** @param {unknown} value */
export function escapeLike(value) {
  return String(value || '').replace(/[\\%_]/g, '\\$&');
}

/** @param {unknown} rawQuery */
export function normalizeSearchTokens(rawQuery) {
  const clean = String(rawQuery || '').trim().slice(0, 100).replace(/[%_\\]/g, '').replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  const folded = foldAccents(clean);
  const punctFolded = folded.replace(/[\p{P}\p{S}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  const tokens = (punctFolded || folded).split(/\s+/).filter(Boolean).slice(0, 8);
  const slugExact = folded.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const anchor = tokens.length > 1
    ? tokens.reduce((longest, term) => (term.length > longest.length ? term : longest))
    : (tokens[0] || folded);
  return {
    clean,
    exactLower: clean.toLowerCase(),
    folded,
    normPhrase: punctFolded || folded,
    tokens,
    slugExact,
    anchor,
  };
}

/**
 * Builds a parameterized SQL condition matching PT-BR primary titles,
 * English/foreign aliases (KO/JA/ZH/Romaji), accent-folded and case-folded
 * variants, partial substrings, and exact canonical slugs without 1:N JOINs.
 * @param {string} aliasPrefix
 * @param {unknown} rawQuery
 * @param {number} startParamIndex
 */
export function buildWorkSearchCondition(aliasPrefix, rawQuery, startParamIndex) {
  const clean = String(rawQuery || '').trim().replace(/\s+/g, ' ');
  if (!clean) return { clause: '', params: [] };

  const folded = foldAccents(clean);
  const rawPat = '%' + escapeLike(clean) + '%';
  const foldedPat = '%' + escapeLike(folded) + '%';
  const slugExact = folded
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  const params = [rawPat];
  const parts = [`${aliasPrefix}search_text ILIKE $${startParamIndex}`];

  if (folded !== clean.toLowerCase()) {
    params.push(foldedPat);
    parts.push(`${aliasPrefix}search_text ILIKE $${startParamIndex + params.length - 1}`);
  }

  if (slugExact) {
    params.push(slugExact);
    parts.push(`${aliasPrefix}slug = $${startParamIndex + params.length - 1}`);
  }

  return {
    clause: '(' + parts.join(' OR ') + ')',
    params,
  };
}

/** @param {string} col */
const sqlNormExpr = (col) =>
  `btrim(regexp_replace(regexp_replace(translate(lower(COALESCE(${col}, '')), 'áàâãäåéèêëíìîïóòôõöøúùûüýÿçñ', 'aaaaaaeeeeiiiioooooouuuuyycn'), '[[:punct:]“”‘’«»—–…¡¿·•・。、「」『』【】！？]+', ' ', 'g'), '\\s+', ' ', 'g'))`;

/**
 * Strict title + alias + slug search condition with multi-token per-field matching
 * (so non-adjacent words in one title/alias match, while cross-alias/author/synopsis leaks are prevented).
 * @param {string} aliasPrefix
 * @param {unknown} rawQuery
 * @param {number} startParamIndex
 */
export function buildTitleAliasSearchCondition(aliasPrefix, rawQuery, startParamIndex) {
  const parsed = normalizeSearchTokens(rawQuery);
  if (!parsed) return { clause: '', params: /** @type {string[]} */ ([]) };

  /** @type {string[]} */
  const params = [];
  const rawPatIdx = startParamIndex;
  params.push('%' + escapeLike(parsed.clean) + '%');

  /** @type {number[]} */
  const tokIndices = [];
  for (const tok of parsed.tokens) {
    params.push(escapeLike(tok));
    tokIndices.push(startParamIndex + params.length - 1);
  }

  let slugIdx = null;
  if (parsed.slugExact) {
    params.push(parsed.slugExact);
    slugIdx = startParamIndex + params.length - 1;
  }

  const titleNorm = sqlNormExpr(`${aliasPrefix}title`);
  const aliasNorm = sqlNormExpr('_wa._a');
  const titleTokenAnd = tokIndices.map((i) => `${titleNorm} LIKE ('%' || $${i} || '%')`).join(' AND ');
  const aliasTokenAnd = tokIndices.map((i) => `${aliasNorm} LIKE ('%' || $${i} || '%')`).join(' AND ');
  const slugCond = slugIdx
    ? ` OR ${aliasPrefix}slug = $${slugIdx} OR (${tokIndices.map((i) => `replace(${aliasPrefix}slug, '-', ' ') LIKE ('%' || $${i} || '%')`).join(' AND ')})`
    : '';

  const clause = `(${aliasPrefix}title ILIKE $${rawPatIdx} OR (${titleTokenAnd}) OR EXISTS (SELECT 1 FROM unnest(COALESCE(${aliasPrefix}aliases, ARRAY[]::text[])) AS _wa(_a) WHERE _wa._a ILIKE $${rawPatIdx} OR (${aliasTokenAnd}))${slugCond})`;

  return { clause, params };
}

/**
 * Builds a parameterized CASE relevance prefix so exact title/slug/alias matches
 * outrank prefix, whole-word, and partial substring matches while preserving tie-breakers.
 * @param {string} aliasPrefix
 * @param {unknown} rawQuery
 * @param {number} startParamIndex
 */
export function buildWorkSearchRelevanceOrder(aliasPrefix, rawQuery, startParamIndex) {
  const clean = String(rawQuery || '').trim().replace(/\s+/g, ' ');
  if (!clean) return { orderPrefix: '', params: /** @type {string[]} */ ([]) };

  const exactLower = clean.toLowerCase();
  const folded = foldAccents(clean);
  const slugExact = folded
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const prefixPat = escapeLike(clean) + '%';

  const params = [exactLower, prefixPat];
  const exactIdx = startParamIndex;
  const prefixIdx = startParamIndex + 1;

  let tier0 = `lower(${aliasPrefix}title) = $${exactIdx}`;
  if (slugExact) {
    params.push(slugExact);
    const slugIdx = startParamIndex + params.length - 1;
    tier0 = `(${tier0} OR ${aliasPrefix}slug = $${slugIdx})`;
  }

  const tier1 = `EXISTS (SELECT 1 FROM unnest(COALESCE(${aliasPrefix}aliases, ARRAY[]::text[])) _a WHERE lower(_a) = $${exactIdx})`;
  const tier2 = `(${aliasPrefix}title ILIKE $${prefixIdx} OR EXISTS (SELECT 1 FROM unnest(COALESCE(${aliasPrefix}aliases, ARRAY[]::text[])) _a WHERE _a ILIKE $${prefixIdx}))`;
  const tier3 = `((' ' || ${sqlNormExpr(`${aliasPrefix}title`)} || ' ') LIKE ('% ' || $${exactIdx} || ' %') OR EXISTS (SELECT 1 FROM unnest(COALESCE(${aliasPrefix}aliases, ARRAY[]::text[])) _a WHERE (' ' || ${sqlNormExpr('_a')} || ' ') LIKE ('% ' || $${exactIdx} || ' %')))`;

  return {
    orderPrefix: `CASE WHEN ${tier0} THEN 0 WHEN ${tier1} THEN 1 WHEN ${tier2} THEN 2 WHEN ${tier3} THEN 3 ELSE 4 END ASC, `,
    params,
  };
}
