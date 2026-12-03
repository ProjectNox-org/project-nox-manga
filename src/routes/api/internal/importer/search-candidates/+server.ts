import { json } from '@sveltejs/kit';
import { executeYugabyteSql } from '$lib/server/yugabyte';
import { isSiteStaffRole } from '$lib/role-labels';

export const GET = async ({ url, locals, platform }: any) => {
  if (!locals.user || !isSiteStaffRole(locals.role)) {
    return json({ error: 'Não autorizado' }, { status: 403 });
  }
  try {
    return await searchCandidates(url.searchParams.get('q')?.trim() || '', platform);
  } catch (err: any) {
    // A failed lookup must not render as "no matching work" in the panel.
    console.error('[IMPORTER_SEARCH_FAIL]', err?.message || err);
    return json({ error: 'Falha ao consultar o catálogo', candidates: [] }, { status: 500 });
  }
};

async function searchCandidates(q: string, platform: any) {
  if (!q || q.length < 2) {
    return json({ candidates: [], isUrl: false });
  }

  // 1. Detect if query is a URL
  const urlMatch = detectProviderFromUrl(q);
  if (urlMatch) {
    const { provider, slug, cleanUrl } = urlMatch;

    // Check if we already have this work mapped in our database
    const mapRes = await executeYugabyteSql(`
      SELECT m.work_id, m.source, m.source_work_id, m.source_slug, m.source_title, m.metadata,
             w.id AS w_id, w.title AS w_title, w.slug AS w_slug, w.cover_id AS w_cover_id
      FROM importer_work_mappings m
      LEFT JOIN works w ON w.id = m.work_id
      WHERE m.source = $1 AND (m.source_slug = $2 OR m.source_work_id = $2)
      LIMIT 5;
    `, [provider, slug], platform?.env);

    const mappings = mapRes.rows || [];
    if (mappings.length > 0) {
      const candidates = mappings.map((m: any) => ({
        workId: m.work_id,
        title: m.w_title || m.source_title || cleanSlugTitle(slug),
        slug: m.w_slug || slug,
        coverId: m.w_cover_id || null,
        provider: m.source || provider,
        sourceWorkId: m.source_work_id || slug,
        sourceUrl: cleanUrl,
        existsInNox: Boolean(m.work_id),
        chapterCount: m.metadata?.totalChapters || null
      }));

      return json({ isUrl: true, candidates });
    }

    // New work not yet in Nox database
    const fallbackTitle = cleanSlugTitle(slug);
    return json({
      isUrl: true,
      candidates: [
        {
          workId: null,
          title: fallbackTitle,
          slug,
          coverId: null,
          provider,
          sourceWorkId: slug,
          sourceUrl: cleanUrl,
          existsInNox: false,
          chapterCount: null
        }
      ]
    });
  }

  // 2. Query by Title / Name
  const results: any[] = [];
  const seenKeys = new Set<string>();
  const searchPattern = `%${q}%`;
  // Slugs are accent-free, so matching the slugified query covers accents/punctuation without unaccent.
  const querySlug = slugify(q);

  // A. Search in existing works
  const worksRes = await executeYugabyteSql(`
    SELECT w.id, w.title, w.slug, w.cover_id, w.kind,
           (SELECT json_agg(json_build_object('source', m.source, 'source_work_id', m.source_work_id, 'source_slug', m.source_slug, 'metadata', m.metadata))
            FROM importer_work_mappings m WHERE m.work_id = w.id) AS importer_work_mappings
    FROM works w
    WHERE w.search_text ILIKE $1 OR w.title ILIKE $1 OR w.slug ILIKE $1 OR w.slug ILIKE $2
    ORDER BY (lower(w.slug) = $3 OR lower(w.title) = lower($4)) DESC,
             (w.slug ILIKE $5) DESC,
             similarity(coalesce(w.search_text, w.title), $4) DESC,
             w.title ASC
    LIMIT 10;
  `, [searchPattern, `%${querySlug || q}%`, querySlug, q, `${querySlug || q}%`], platform?.env);

  for (const w of (worksRes.rows || []) as any[]) {
    const primaryMapping = w.importer_work_mappings?.[0];
    const key = `nox:${w.id}`;
    seenKeys.add(key);

    results.push({
      workId: w.id,
      title: w.title,
      slug: w.slug,
      coverId: w.cover_id,
      provider: primaryMapping?.source || 'nexus',
      sourceWorkId: primaryMapping?.source_work_id || w.slug,
      sourceUrl: null,
      existsInNox: true,
      chapterCount: primaryMapping?.metadata?.totalChapters || null
    });
  }

  // B. Search in existing importer_work_mappings
  const mappingsRes = await executeYugabyteSql(`
    SELECT m.work_id, m.source, m.source_work_id, m.source_slug, m.source_title, m.metadata,
           w.id AS w_id, w.title AS w_title, w.slug AS w_slug, w.cover_id AS w_cover_id
    FROM importer_work_mappings m
    LEFT JOIN works w ON w.id = m.work_id
    WHERE m.source_title ILIKE $1 OR m.source_slug ILIKE $1
    LIMIT 10;
  `, [searchPattern], platform?.env);

  for (const m of (mappingsRes.rows || []) as any[]) {
    const key = m.work_id ? `nox:${m.work_id}` : `src:${m.source}:${m.source_work_id}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      results.push({
        workId: m.work_id,
        title: m.w_title || m.source_title || cleanSlugTitle(m.source_slug),
        slug: m.w_slug || m.source_slug,
        coverId: m.w_cover_id || null,
        provider: m.source,
        sourceWorkId: m.source_work_id || m.source_slug,
        sourceUrl: null,
        existsInNox: Boolean(m.work_id),
        chapterCount: m.metadata?.totalChapters || null
      });
    }
  }

  // C. If staff searched for something not in the catalog, also suggest importing as a new work across sources
  if (results.length < 3) {
    const searchSlug = slugify(q);
    const supportedProviders = Object.values(PROVIDER_HOSTS);
    for (const prov of supportedProviders) {
      const key = `new:${prov}:${searchSlug}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        results.push({
          workId: null,
          title: q,
          slug: searchSlug,
          coverId: null,
          provider: prov,
          sourceWorkId: searchSlug,
          sourceUrl: null,
          existsInNox: false,
          chapterCount: null,
          isExternalCandidate: true
        });
      }
    }
  }

  return json({ isUrl: false, candidates: results.slice(0, 10) });
}

// Exact hosts of the Importer adapters (project-nox-importer src/sources/*); Kuro was retired on 2026-10-18.
const PROVIDER_HOSTS: Record<string, string> = {
  'nexusmangas.com': 'nexus',
  'mangaflix.net': 'mangaflix',
  'manhastro.net': 'manhastro',
  'mangotoons.com': 'mangotoons',
};

function detectProviderFromUrl(rawUrl: string): { provider: string; slug: string; cleanUrl: string } | null {
  try {
    const formatted = rawUrl.startsWith('http://') || rawUrl.startsWith('https://') ? rawUrl : `https://${rawUrl}`;
    const u = new URL(formatted);
    const host = u.hostname.toLowerCase();
    const path = u.pathname;

    const provider = PROVIDER_HOSTS[host.replace(/^www\./, '')] || '';

    if (!provider) return null;

    const segments = path.split('/').filter(Boolean);
    const slug = segments[segments.length - 1] || '';
    if (!slug) return null;

    return { provider, slug, cleanUrl: u.toString() };
  } catch {
    return null;
  }
}

function cleanSlugTitle(slug: string): string {
  return slug
    .replace(/[-_]+/g, ' ')
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function slugify(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}
