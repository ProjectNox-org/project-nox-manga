import { json } from '@sveltejs/kit';
import { executeYugabyteSql } from '$lib/server/yugabyte';
import { isSiteStaffRole } from '$lib/role-labels';
import { looksLikeUrl, parsePriorityLink } from '$lib/importer-priority-url';
import { loadSupportedSources } from '$lib/server/importer-supported-sources';

// M16 "Priorizar obra" lookup: only works that exist in the catalog, by title (accents, aliases and typos via
// works.search_text, which holds the accent-free title and the aliases, with its trigram index) or by a pasted link
// matched against the Importer's mappings. Nothing is created here.
const WORK_FIELDS = `w.id, w.title, w.slug, w.cover_id,
  w.aliases, left(coalesce(w.synopsis, ''), 220) AS synopsis, w.kind, w.status, w.release_year, w.age_rating,
  (SELECT count(*)::int FROM public.chapters c WHERE c.work_id = w.id AND c.published_at IS NOT NULL) AS chapters,
  (SELECT count(*)::int FROM public.importer_lite_tasks t
   WHERE t.work_id = w.id AND t.state IN ('READY', 'RUNNING', 'RETRY_WAIT') AND NOT t.monitoring
     AND NOT (t.payload ? 'metadataEnrichmentVersion') AND coalesce(t.reason, '') <> 'PAUSED_FOR_V7_CODE_AUDIT') AS pending_tasks,
  EXISTS (SELECT 1 FROM public.importer_lite_tasks t WHERE t.work_id = w.id) AS tracked,
  (SELECT coalesce(json_agg(DISTINCT m.source), '[]') FROM public.importer_work_mappings m WHERE m.work_id = w.id) AS sources,
  (SELECT coalesce(json_agg(sl ORDER BY sl.name), '[]') FROM (
     SELECT DISTINCT ON (m.source)
            m.source AS id, coalesce(s.name, m.source) AS name,
            CASE WHEN s.base_url ~ '^https://[^\\s"<>]+$' THEN s.base_url END AS base_url,
            m.source_work_id, m.source_slug,
            CASE
              WHEN split_part(m.source_work_id, '|', 1) ~ '^https://[^\\s"<>]+$' THEN split_part(m.source_work_id, '|', 1)
              WHEN s.base_url ~ '^https://[^\\s"<>]+$' AND coalesce(nullif(m.source_slug, ''), nullif(split_part(m.source_work_id, '|', 1), '')) IS NOT NULL
                THEN regexp_replace(s.base_url, '/+$', '') || '/obra/' || coalesce(nullif(m.source_slug, ''), split_part(m.source_work_id, '|', 1))
              WHEN s.base_url ~ '^https://[^\\s"<>]+$' THEN s.base_url
            END AS url
     FROM public.importer_work_mappings m
     LEFT JOIN public.importer_sources s ON s.id = m.source
     WHERE m.work_id = w.id
     ORDER BY m.source, m.updated_at DESC
  ) sl) AS source_links,
  EXISTS (SELECT 1 FROM public.importer_staff_requests r WHERE r.work_id = w.id AND r.status IN ('QUEUED', 'IMPORTING', 'RETRYING')) AS prioritized`;

const toCandidate = (w: any, extra: Record<string, unknown> = {}) => ({
  workId: w.id,
  title: w.title,
  slug: w.slug,
  coverId: w.cover_id,
  aliases: Array.isArray(w.aliases) ? w.aliases.slice(0, 4) : [],
  synopsis: w.synopsis || '',
  kind: w.kind || null,
  status: w.status || null,
  releaseYear: w.release_year || null,
  ageRating: Number(w.age_rating ?? 0),
  chapters: Number(w.chapters || 0),
  pendingTasks: Number(w.pending_tasks || 0),
  tracked: w.tracked ?? true,
  sources: w.sources || [],
  sourceLinks: w.source_links || [],
  prioritized: Boolean(w.prioritized),
  ...extra,
});

export const GET = async ({ url, locals, platform }: any) => {
  if (!locals.user || !isSiteStaffRole(locals.role)) {
    return json({ error: 'Seu cargo não tem acesso à priorização do Importer.' }, { status: 403 });
  }
  const q = (url.searchParams.get('q') || '').trim().slice(0, 300);
  if (q.length < 2) return json({ candidates: [], isUrl: false });
  try {
    return json(looksLikeUrl(q) ? await byLink(q, url.host, platform?.env) : await byTitle(q, platform?.env));
  } catch (err: any) {
    // a failed lookup must not read as "no matching work"
    console.error('[IMPORTER_SEARCH_FAIL]', err?.message || err);
    return json({ error: 'Falha ao consultar o catálogo. Tente novamente.', candidates: [] }, { status: 500 });
  }
};

async function byLink(q: string, ownHost: string, env: any) {
  const known = await loadSupportedSources(env);
  const link = parsePriorityLink(q, ownHost, Object.fromEntries(known.map((s) => [s.host, s.id])));
  if (link.kind === 'error') return { isUrl: true, candidates: [], error: link.error };
  if (link.kind === 'site') {
    const { rows } = await executeYugabyteSql(`SELECT ${WORK_FIELDS} FROM public.works w WHERE w.slug = $1`, [link.slug], env);
    if (!rows.length) return { isUrl: true, candidates: [], error: `Nenhuma obra do Project Nox com o endereço /obra/${link.slug}.` };
    return { isUrl: true, candidates: rows.map((w: any) => toCandidate(w, { matchedBy: 'link do Project Nox' })) };
  }
  const src = known.find((s) => s.id === link.provider);
  if (!src?.enabled) {
    return { isUrl: true, candidates: [], error: `A fonte ${src?.name || link.provider} está desativada no Importer; links dela não podem ser priorizados. Busque a obra pelo título ou use o link de outra fonte.` };
  }
  // first path segment (from the end) that a mapping knows; supports composite "id|slug" and full-URL source_work_id
  const matchTokens = [...new Set([...link.segments, link.cleanUrl, link.cleanUrl.replace(/\/+$/, '')])];
  const { rows } = await executeYugabyteSql(
    `SELECT DISTINCT ON (w.id) ${WORK_FIELDS}, m.source_work_id, array_position($2::text[], s.seg) AS rank
     FROM unnest($2::text[]) AS s(seg)
     JOIN public.importer_work_mappings m
       ON m.source = $1
      AND (m.source_slug = s.seg OR m.source_work_id = s.seg OR split_part(m.source_work_id, '|', 1) = s.seg)
     JOIN public.works w ON w.id = m.work_id
     ORDER BY w.id, rank`,
    [link.provider, matchTokens],
    env
  );
  if (!rows.length) {
    return {
      isUrl: true,
      candidates: [],
      error: `Nenhuma obra do catálogo está ligada a este link da fonte ${link.provider}. Busque pelo título; se a obra ainda não existe, ela precisa ser descoberta pelo Importer antes.`,
    };
  }
  const best = Math.min(...rows.map((r: any) => r.rank));
  const notes = [
    link.chapter ? 'Link de capítulo: convertido para a obra; confirme a obra antes de priorizar.' : '',
    link.upgraded ? 'Endereço http lido como https.' : '',
  ].filter(Boolean).join(' ');
  return {
    isUrl: true,
    note: notes || null,
    candidates: rows
      .filter((r: any) => r.rank === best)
      .map((w: any) => toCandidate(w, { matchedBy: `${link.provider} · id ${w.source_work_id}`, sourceUrl: link.cleanUrl })),
  };
}

async function byTitle(q: string, env: any) {
  const { rows } = await executeYugabyteSql(
    // $3: lower-case, accent-free (production has no unaccent extension; search_text already holds that form)
    `SELECT ${WORK_FIELDS}
     FROM public.works w
     WHERE w.search_text ILIKE '%' || $3 || '%' OR w.title ILIKE '%' || $1 || '%' OR w.slug ILIKE '%' || $2 || '%'
     ORDER BY (lower(w.title) = lower($1) OR w.slug = $2) DESC,
              (w.slug LIKE $2 || '%') DESC,
              word_similarity($3, w.search_text) DESC, w.title
     LIMIT 10`,
    [q, slugify(q), plain(q)],
    env
  );
  if (rows.length) return { isUrl: false, candidates: rows.map((w: any) => toCandidate(w)) };
  // typo: nearest titles by trigram word similarity (pg_trgm, index on search_text)
  const near = await executeYugabyteSql(
    `SELECT ${WORK_FIELDS}, word_similarity($1, w.search_text) AS score
     FROM public.works w
     WHERE $1 <% w.search_text
     ORDER BY score DESC, w.title
     LIMIT 5`,
    [plain(q)],
    env
  );
  return {
    isUrl: false,
    didYouMean: near.rows.length > 0,
    candidates: near.rows.map((w: any) => toCandidate(w, { suggestion: true })),
    error: near.rows.length ? null : `Nenhuma obra do catálogo corresponde a "${q}". Confira o nome ou cole o link da obra numa fonte suportada.`,
  };
}

const plain = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

function slugify(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}
