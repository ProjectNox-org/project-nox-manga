import { adminWorkHref, buildChapterDisambiguationMap } from '$lib/admin-urls';
import { resolveAdminWork } from '$lib/server/admin-urls';
import { editor } from '$lib/server/db';
import { executePostgresSql } from '$lib/server/postgres';
import { buildWorkHistory } from '$lib/server/work-history';
import {
  buildChapterProvenance,
  buildWorkProvenance,
  type ChapterMappingRecord,
  type SourceRecord,
  type WorkMappingRecord
} from '$lib/server/admin-work-provenance';

export const load = async ({ locals, params, platform, url, depends }: any) => {
  depends?.('admin:work');
  editor(locals);
  const { isNew: isNova, work: resolvedWork } = await resolveAdminWork(params.id, url?.search || '', platform?.env);
  const workId = resolvedWork?.id ?? null;

  const [
    tagsRes,
    selectedRes,
    chaptersRes,
    allScansRes,
    workScansRes,
    workMappingsRes,
    sourcesRes,
    chapterMappingsRes,
    history
  ] = await Promise.all([
    executePostgresSql(`SELECT * FROM public.tags ORDER BY name;`, [], platform?.env).catch(() => ({ rows: [] })),
    isNova || !workId
      ? Promise.resolve({ rows: [] })
      : executePostgresSql(`SELECT tag_id FROM public.work_tags WHERE work_id = $1;`, [workId], platform?.env).catch(() => ({ rows: [] })),
    isNova || !workId
      ? Promise.resolve({ rows: [] })
      : executePostgresSql(
          `SELECT id,number,display_number,canonical_chapter_key,chapter_order_key,chapter_kind,edition,language,title,published_at
           FROM public.chapters
           WHERE work_id = $1
           ORDER BY chapter_order_key DESC NULLS LAST, number DESC NULLS LAST, id DESC;`,
          [workId],
          platform?.env
        ).catch(() => ({ rows: [] })),
    executePostgresSql(`SELECT id,name,slug,is_official,status FROM public.scans ORDER BY is_official DESC, name;`, [], platform?.env).catch(() => ({ rows: [] })),
    isNova || !workId
      ? Promise.resolve({ rows: [] })
      : executePostgresSql(
          `SELECT ws.scan_id, ws.is_primary, json_build_object('id', s.id, 'name', s.name, 'slug', s.slug, 'is_official', s.is_official) AS scans
           FROM public.work_scans ws
           JOIN public.scans s ON s.id = ws.scan_id
           WHERE ws.work_id = $1;`,
          [workId],
          platform?.env
        ).catch(() => ({ rows: [] })),
    isNova || !workId
      ? Promise.resolve({ rows: [] })
      : executePostgresSql(
          `SELECT id,source,source_work_id,source_slug,source_title,sync_status,last_synced_at,is_primary,metadata,updated_at
           FROM public.importer_work_mappings
           WHERE work_id = $1;`,
          [workId],
          platform?.env
        ).catch(() => ({ rows: [] })),
    isNova || !workId
      ? Promise.resolve({ rows: [] })
      : executePostgresSql(
          `SELECT id,name,base_url,enabled,status FROM public.importer_sources;`,
          [],
          platform?.env
        ).catch(() => ({ rows: [] })),
    isNova || !workId
      ? Promise.resolve({ rows: [] })
      : executePostgresSql(
          `SELECT id,chapter_id,work_id,work_mapping_id,source,source_chapter_id,status,is_page_provider,created_at,updated_at
           FROM public.importer_chapter_mappings
           WHERE work_id = $1;`,
          [workId],
          platform?.env
        ).catch(() => ({ rows: [] })),
    // A history failure must not block the editor; null tells the page it is unavailable.
    isNova || !workId
      ? Promise.resolve([])
      : executePostgresSql(
          `SELECT al.created_at, COALESCE(m.display_name, m.username) AS actor, al.metadata
             FROM public.audit_log al LEFT JOIN public.members m ON m.id = al.actor_id
            WHERE al.action = 'work' AND al.target_id = $1::uuid
            ORDER BY al.created_at DESC LIMIT 11`,
          [workId],
          platform?.env
        )
          .then((r) => buildWorkHistory(r.rows))
          .catch(() => null)
  ]);

  const workData = resolvedWork;

  const tagsData = tagsRes.rows || [];
  const selectedData = selectedRes.rows || [];
  const rawChapters = chaptersRes.rows || [];
  const disambigMap = buildChapterDisambiguationMap(rawChapters);
  const chaptersData = rawChapters.map((c: any) => ({
    ...c,
    chapterSlug: disambigMap.get(String(c.id))?.slug ?? c.id,
  }));
  const allScansData = allScansRes.rows || [];
  const workScansData = workScansRes.rows || [];
  const workMappingsData = workMappingsRes.rows || [];
  const sourcesData = (sourcesRes.rows || []) as SourceRecord[];
  const chapterMappingsData = (chapterMappingsRes.rows || []) as ChapterMappingRecord[];

  const chapterIds = chaptersData.map((chapter: any) => chapter.id);

  const provenance = workData
    ? buildWorkProvenance(
        workData.metadata_provenance,
        workMappingsData as WorkMappingRecord[],
        sourcesData
      )
    : null;

  return {
    work: workData,
    canonicalWorkHref: workData ? adminWorkHref(workData) : '/admin/obras/nova',
    tags: tagsData,
    selected: selectedData.map((t: any) => t.tag_id),
    chapters: chaptersData,
    allScans: allScansData,
    workScans: workScansData,
    provenance,
    history,
    metadataProvenanceAvailable: true,
    chapterProvenance: buildChapterProvenance(
      chapterIds,
      chapterMappingsData,
      sourcesData
    )
  };
};
