import { error, redirect } from '@sveltejs/kit';
import {
  adminChapterHref,
  adminWorkHref,
  buildChapterDisambiguationMap,
  isAdminUuid,
} from '$lib/admin-urls';
import { executePostgresSql } from '$lib/server/postgres';

const WORK_SELECT = `id,slug,title,aliases,synopsis,description,author,artist,kind,status,year,age_rating,published,featured,cover_id,updated_at,created_at,content_rating,views_total,metadata_provenance,editorial_version`;

export async function resolveAdminWork(
  param: string,
  urlSearch: string,
  platformEnv: any,
  options: { redirectNonCanonical?: boolean } = {},
): Promise<{ isNew: boolean; work: Record<string, any> | null }> {
  const clean = String(param || '').trim();
  const allowRedirect = options.redirectNonCanonical !== false;
  if (clean === 'nova') {
    return { isNew: true, work: null };
  }
  if (!clean) error(404, 'Obra não encontrada');

  const cleanLower = clean.toLowerCase();
  if (!isAdminUuid(clean)) {
    const bySlug = await executePostgresSql<Record<string, any>>(
      `SELECT ${WORK_SELECT} FROM public.works WHERE lower(slug) = $1 LIMIT 1;`,
      [cleanLower],
      platformEnv,
    );
    const work = bySlug.rows[0] || null;
    if (work) {
      if (allowRedirect && clean !== work.slug) {
        throw redirect(302, `${adminWorkHref(work.slug)}${urlSearch}`);
      }
      return { isNew: false, work };
    }

    // Legacy renamed slug -> redirect using audit_log.previous_slug (works for both published & draft works)
    const prev = await executePostgresSql<{ slug: string | null }>(
      `SELECT w.slug
         FROM public.audit_log al
         JOIN public.works w ON w.id = al.target_id
        WHERE al.action = 'work'
          AND lower(al.metadata->>'previous_slug') = $1
          AND w.slug IS NOT NULL
          AND lower(w.slug) <> $1
        ORDER BY al.created_at DESC
        LIMIT 1;`,
      [cleanLower],
      platformEnv,
    ).catch(() => ({ rows: [] as Array<{ slug: string | null }> }));
    if (prev.rows[0]?.slug) {
      throw redirect(302, `${adminWorkHref(prev.rows[0].slug)}${urlSearch}`);
    }
    error(404, 'Obra não encontrada');
  }

  const byId = await executePostgresSql<Record<string, any>>(
    `SELECT ${WORK_SELECT} FROM public.works WHERE id = $1::uuid LIMIT 1;`,
    [clean],
    platformEnv,
  );
  const work = byId.rows[0] || null;
  if (!work) error(404, 'Obra não encontrada');
  if (allowRedirect && work.slug) {
    throw redirect(302, `${adminWorkHref(work.slug)}${urlSearch}`);
  }
  return { isNew: false, work };
}

export async function resolveAdminChapter(
  work: { id: string; slug?: string | null },
  param: string,
  urlSearch: string,
  platformEnv: any,
  options: { redirectNonCanonical?: boolean } = {},
): Promise<{
  isNew: boolean;
  chapter: Record<string, any> | null;
  canonicalSlug: string | null;
  disambiguationMap: Map<string, { slug: string; baseSlug: string; disambiguated: boolean }>;
}> {
  const clean = String(param || '').trim();
  const allowRedirect = options.redirectNonCanonical !== false;

  if (clean === 'novo') {
    return { isNew: true, chapter: null, canonicalSlug: null, disambiguationMap: new Map() };
  }
  if (!clean) error(404, 'Capítulo não encontrado');

  if (isAdminUuid(clean)) {
    const singleRes = await executePostgresSql<Record<string, any>>(
      `SELECT id, number, display_number, canonical_chapter_key, chapter_order_key, chapter_kind, edition, language, title, published_at, created_at
         FROM public.chapters
        WHERE work_id = $1::uuid AND id = $2::uuid
        LIMIT 1;`,
      [work.id, clean],
      platformEnv,
    );
    const byId = singleRes.rows[0];
    if (byId) {
      const siblingsRes = await executePostgresSql<Record<string, any>>(
        `SELECT id, number, display_number, canonical_chapter_key, chapter_order_key, chapter_kind, edition, language, title
           FROM public.chapters
          WHERE work_id = $1::uuid
            AND id <> $2::uuid
            AND number IS NOT DISTINCT FROM $3
            AND chapter_kind IS NOT DISTINCT FROM $4;`,
        [work.id, byId.id, byId.number ?? null, byId.chapter_kind ?? null],
        platformEnv,
      ).catch(() => ({ rows: [] as Record<string, any>[] }));
      const disambiguationMap = buildChapterDisambiguationMap([byId, ...(siblingsRes.rows || [])]);
      const info = disambiguationMap.get(String(byId.id));
      if (allowRedirect && info?.slug && work.slug) {
        throw redirect(302, `${adminChapterHref(work.slug, info.slug)}${urlSearch}`);
      }
      return { isNew: false, chapter: byId, canonicalSlug: info?.slug ?? null, disambiguationMap };
    }
    const redir = await executePostgresSql<{ new_id: string | null }>(
      `SELECT new_id::text AS new_id FROM public.chapter_redirects WHERE old_id = $1::uuid LIMIT 1;`,
      [clean],
      platformEnv,
    ).catch(() => ({ rows: [] as Array<{ new_id: string | null }> }));
    const nextId = redir.rows[0]?.new_id;
    if (nextId) {
      const chapsRes = await executePostgresSql<Record<string, any>>(
        `SELECT id, number, display_number, canonical_chapter_key, chapter_order_key, chapter_kind, edition, language, title, published_at, created_at
           FROM public.chapters
          WHERE work_id = $1::uuid
          ORDER BY chapter_order_key DESC NULLS LAST, number DESC NULLS LAST, id DESC;`,
        [work.id],
        platformEnv,
      );
      const rows = chapsRes.rows || [];
      const disambiguationMap = buildChapterDisambiguationMap(rows);
      const target = rows.find((r) => String(r.id).toLowerCase() === nextId.toLowerCase());
      if (target) {
        const info = disambiguationMap.get(String(target.id));
        if (allowRedirect) {
          throw redirect(302, `${adminChapterHref(work.slug || work.id, info?.slug || target.id)}${urlSearch}`);
        }
        return { isNew: false, chapter: target, canonicalSlug: info?.slug ?? null, disambiguationMap };
      }
    }
    error(404, 'Capítulo não encontrado');
  }

  const chapsRes = await executePostgresSql<Record<string, any>>(
    `SELECT id, number, display_number, canonical_chapter_key, chapter_order_key, chapter_kind, edition, language, title, published_at, created_at
       FROM public.chapters
      WHERE work_id = $1::uuid
      ORDER BY chapter_order_key DESC NULLS LAST, number DESC NULLS LAST, id DESC;`,
    [work.id],
    platformEnv,
  );
  const rows = chapsRes.rows || [];
  const disambiguationMap = buildChapterDisambiguationMap(rows);

  const cleanLower = clean.toLowerCase();
  for (const row of rows) {
    const info = disambiguationMap.get(String(row.id));
    if (info && info.slug === cleanLower) {
      if (allowRedirect && clean !== info.slug) {
        throw redirect(302, `${adminChapterHref(work.slug || work.id, info.slug)}${urlSearch}`);
      }
      return { isNew: false, chapter: row, canonicalSlug: info.slug, disambiguationMap };
    }
  }
  for (const row of rows) {
    const info = disambiguationMap.get(String(row.id));
    if (info && info.baseSlug === cleanLower) {
      if (allowRedirect && info.slug !== clean) {
        throw redirect(302, `${adminChapterHref(work.slug || work.id, info.slug)}${urlSearch}`);
      }
      return { isNew: false, chapter: row, canonicalSlug: info.slug, disambiguationMap };
    }
  }
  const suffixMatch = cleanLower.match(/--([0-9a-f]{6})$/);
  if (suffixMatch) {
    const hex = suffixMatch[1];
    const matched = rows.find((r) => String(r.id).replace(/-/g, '').toLowerCase().startsWith(hex));
    if (matched) {
      const info = disambiguationMap.get(String(matched.id));
      if (allowRedirect && info?.slug) {
        throw redirect(302, `${adminChapterHref(work.slug || work.id, info.slug)}${urlSearch}`);
      }
      return { isNew: false, chapter: matched, canonicalSlug: info?.slug ?? null, disambiguationMap };
    }
  }

  error(404, 'Capítulo não encontrado');
}
