import {
  ADULT_TAG_EXACT_NAMES,
  ADULT_TAG_SLUGS,
  type HomeMode
} from '$lib/adult-classification';

const SAFE_SQL_ALIAS_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function assertSafeAlias(alias: string): string {
  if (!SAFE_SQL_ALIAS_RE.test(alias)) {
    throw new Error(`Unsafe SQL table alias: ${alias}`);
  }
  return alias;
}

const SLUG_SQL_LIST = ADULT_TAG_SLUGS.map((s) => `'${s.replace(/'/g, "''")}'`).join(',');
const EXACT_NAME_SQL_LIST = ADULT_TAG_EXACT_NAMES.map((s) => `'${s.replace(/'/g, "''")}'`).join(',');

/**
 * Predicado SQL reutilizável para detectar tags explicitamente adultas associadas a uma obra.
 */
export function workHasAdultTagSql(alias = 'w', useFlag = false): string {
  const a = assertSafeAlias(alias);
  if (useFlag) {
    return `${a}.has_adult_tag = true`;
  }
  return `EXISTS (
    SELECT 1
      FROM public.work_tags wt
      JOIN public.tags t ON t.id = wt.tag_id
     WHERE wt.work_id = ${a}.id
       AND (
         LOWER(t.slug) IN (${SLUG_SQL_LIST})
         OR t.name ILIKE '%+18%'
         OR t.name ILIKE '%18+%'
         OR t.name ILIKE '%hentai%'
         OR t.name ILIKE '%nsfw%'
         OR LOWER(BTRIM(t.name)) IN (${EXACT_NAME_SQL_LIST})
       )
  )`;
}

/**
 * Predicado SQL para obras +18: qualquer sinal explícito adulto (content_rating, age_rating >= 18 ou tag adulta).
 */
export function workIsAdultSql(alias = 'w', useFlag = false): string {
  const a = assertSafeAlias(alias);
  return `(
    UPPER(BTRIM(COALESCE(${a}.content_rating, ''))) IN ('ADULT_18', 'ADULT', '+18', '18+', 'NSFW', 'HENTAI', 'EXPLICIT', 'R18', 'MATURE_18')
    OR COALESCE(${a}.age_rating, 0) >= 18
    OR ${workHasAdultTagSql(a, useFlag)}
  )`;
}

/**
 * Predicado SQL conservador para obras normais: exige classificação GENERAL explícita, faixa < 18 e ausência de tags adultas.
 */
export function workIsNormalSql(alias = 'w', useFlag = false): string {
  const a = assertSafeAlias(alias);
  const noAdultTagClause = useFlag ? `${a}.has_adult_tag = false` : `NOT ${workHasAdultTagSql(a, false)}`;
  return `(
    UPPER(BTRIM(COALESCE(${a}.content_rating, ''))) = 'GENERAL'
    AND ${a}.age_rating IS NOT NULL
    AND ${a}.age_rating < 18
    AND ${noAdultTagClause}
  )`;
}

/**
 * Retorna o predicado SQL correspondente ao modo da Home (disjunto entre NORMAL e ADULT).
 */
export function workModeSql(mode: HomeMode, alias = 'w', useFlag = false): string {
  return mode === 'ADULT' ? workIsAdultSql(alias, useFlag) : workIsNormalSql(alias, useFlag);
}
