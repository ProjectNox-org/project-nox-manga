import { error } from '@sveltejs/kit';
import { resolveAdminChapter, resolveAdminWork } from '$lib/server/admin-urls';
import { executePostgresSql } from '$lib/server/postgres';
import { editor } from '$lib/server/db';
import {
  buildChapterProvenance,
  type ChapterMappingRecord,
  type SourceRecord
} from '$lib/server/admin-work-provenance';

export const load = async ({ locals, params, platform, url }: any) => {
  editor(locals); // had no role guard: any panel role (e.g. MODERATOR) opened pages and source provenance
  const platformEnv = platform?.env;

  const { isNew: isNewWork, work: resolvedWork } = await resolveAdminWork(params.id, url?.search || '', platformEnv);
  if (isNewWork || !resolvedWork) error(404);
  const work = { id: String(resolvedWork.id), title: String(resolvedWork.title || ''), slug: String(resolvedWork.slug || '') };

  const { chapter, canonicalSlug } = await resolveAdminChapter(work, params.chapter, url?.search || '', platformEnv);

  const [pagesRes, allScansRes, workScansRes, chapterScansRes, chapterMappingsRes, sourcesRes] = await Promise.all([
    chapter
      ? executePostgresSql(
          `SELECT media_id, position, width, height FROM public.pages WHERE chapter_id = $1 ORDER BY position;`,
          [chapter.id],
          platformEnv
        )
      : Promise.resolve({ rows: [] }),
    executePostgresSql(
      `SELECT id, name, slug, is_official, status FROM public.scans ORDER BY is_official DESC, name ASC;`,
      [],
      platformEnv
    ),
    executePostgresSql(
      `SELECT ws.scan_id, ws.is_primary,
              json_build_object('id', s.id, 'name', s.name, 'slug', s.slug, 'is_official', s.is_official) AS scans
       FROM public.work_scans ws
       JOIN public.scans s ON s.id = ws.scan_id
       WHERE ws.work_id = $1;`,
      [work.id],
      platformEnv
    ),
    chapter
      ? executePostgresSql(
          `SELECT cs.scan_id,
                  json_build_object('id', s.id, 'name', s.name, 'slug', s.slug, 'is_official', s.is_official) AS scans
           FROM public.chapter_scans cs
           JOIN public.scans s ON s.id = cs.scan_id
           WHERE cs.chapter_id = $1;`,
          [chapter.id],
          platformEnv
        )
      : Promise.resolve({ rows: [] }),
    chapter
      ? executePostgresSql(
          `SELECT id, chapter_id, work_id, work_mapping_id, source, source_chapter_id, status, is_page_provider, created_at, updated_at
           FROM public.importer_chapter_mappings
           WHERE chapter_id = $1 AND work_id = $2;`,
          [chapter.id, work.id],
          platformEnv
        )
      : Promise.resolve({ rows: [] }),
    chapter
      ? executePostgresSql(
          `SELECT id, name, base_url, enabled, status FROM public.importer_sources;`,
          [],
          platformEnv
        )
      : Promise.resolve({ rows: [] })
  ]);

  const pages = pagesRes.rows || [];
  const allScans = allScansRes.rows || [];
  const workScans = workScansRes.rows || [];
  const chapterScans = chapter
    ? chapterScansRes.rows || []
    : workScans.map((ws: any) => ({ scan_id: ws.scan_id, scans: ws.scans }));

  const chapterProvenance = chapter
    ? buildChapterProvenance(
        [chapter.id],
        (chapterMappingsRes.rows || []) as ChapterMappingRecord[],
        (sourcesRes.rows || []) as SourceRecord[]
      )[chapter.id] || null
    : null;

  return { work, chapter, chapterSlug: canonicalSlug, pages, allScans, workScans, chapterScans, chapterProvenance };
};
