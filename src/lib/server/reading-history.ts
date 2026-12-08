import { executePostgresSql } from '$lib/server/postgres';
import { detectHasAdultTagColumn, workIsAdultSql } from '$lib/server/adult-classification';
import { withTimeout } from '$lib/server/resilience';

export interface EnrichedChapterWork {
  id: string;
  slug: string;
  title: string;
  cover_id: string | null;
  kind?: string | null;
  status?: string | null;
  published?: boolean;
  content_rating?: string | null;
  age_rating?: number | string | null;
  is_adult?: boolean;
}

export interface EnrichedReadingChapter {
  id: string;
  number: number | string | null;
  display_number?: string | null;
  canonical_chapter_key?: string | null;
  chapter_order_key?: string | null;
  title: string | null;
  work_id: string;
  published_at: string | null;
  works: EnrichedChapterWork;
}

/**
 * Resolves `chapters` + `works` metadata for Supabase `reading` rows without
 * relying on a PostgREST foreign key between `reading` and `chapters` (which
 * was removed when catalog chapters moved to YugabyteDB and previously caused
 * PGRST200 / HTTP 400 on `/historico`).
 *
 * Executes ZERO queries when rows already include catalog metadata from a
 * Yugabyte join. Legacy rows without it use one indexed `ANY($1::uuid[])`
 * query as a compatibility fallback.
 */
export async function enrichReadingRowsWithCatalog<T extends Record<string, any>>(
  readingRows: T[] | null | undefined,
  db: any,
  env?: any
): Promise<Array<T & { chapters: EnrichedReadingChapter }>> {
  if (!Array.isArray(readingRows) || readingRows.length === 0) {
    return [];
  }

  try {
    const toIso = (value: any): string | null => {
      if (!value) return null;
      const d = value instanceof Date ? value : new Date(value);
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    };
    const isAdultFlag = (workObj: Record<string, any> | null | undefined, prefix = ''): boolean => {
      if (!workObj) return false;
      if (workObj[`${prefix}is_adult`] === true) return true;
      const rating = String(workObj[`${prefix}content_rating`] || '').trim().toUpperCase();
      if (rating === 'ADULT_18') return true;
      const age = Number(workObj[`${prefix}age_rating`]);
      return Number.isFinite(age) && age >= 18;
    };
    const inlineChapter = (row: T): EnrichedReadingChapter | null => {
      if (!row || typeof row !== 'object') return null;
      const nested = row.chapters;
      if (nested?.works?.id) {
        const work = nested.works;
        return {
          id: nested.id || row.chapter_id,
          number: nested.number ?? null,
          display_number: nested.display_number ?? null,
          canonical_chapter_key: nested.canonical_chapter_key ?? null,
          chapter_order_key: nested.chapter_order_key ?? null,
          title: nested.title ?? null,
          work_id: nested.work_id || work.id,
          published_at: toIso(nested.published_at),
          works: {
            id: work.id,
            slug: work.slug,
            title: work.title,
            cover_id: work.cover_id || null,
            kind: work.kind || null,
            status: work.status || null,
            published: Boolean(work.published),
            content_rating: work.content_rating || null,
            age_rating: work.age_rating ?? null,
            is_adult: isAdultFlag(work)
          }
        };
      }

      const workId = row.work_catalog_id || row.chapter_work_id || row.work_id;
      if (!row.chapter_id || !workId || typeof row.work_slug !== 'string' || typeof row.work_title !== 'string') {
        return null;
      }
      return {
        id: row.chapter_catalog_id || row.chapter_id,
        number: row.chapter_number ?? null,
        display_number: row.chapter_display_number ?? null,
        canonical_chapter_key: row.canonical_chapter_key ?? null,
        chapter_order_key: row.chapter_order_key ?? null,
        title: row.chapter_title ?? null,
        work_id: row.chapter_work_id || workId,
        published_at: toIso(row.chapter_published_at),
        works: {
          id: workId,
          slug: row.work_slug,
          title: row.work_title,
          cover_id: row.work_cover_id || null,
          kind: row.work_kind || null,
          status: row.work_status || null,
          published: Boolean(row.work_published),
          content_rating: row.work_content_rating || null,
          age_rating: row.work_age_rating ?? null,
          is_adult: isAdultFlag(row, 'work_')
        }
      };
    };

    const byChapterId = new Map<string, EnrichedReadingChapter>();
    const rowsMissingCatalog: T[] = [];
    for (const row of readingRows) {
      const chapter = inlineChapter(row);
      if (chapter) {
        byChapterId.set(row.chapter_id, chapter);
      } else {
        rowsMissingCatalog.push(row);
      }
    }

    const chapterIds = Array.from(
      new Set(
        rowsMissingCatalog
          .map((r) => (typeof r?.chapter_id === 'string' ? r.chapter_id.trim() : ''))
          .filter((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
      )
    );

    if (chapterIds.length > 0) {
      try {
        const useFlag = await detectHasAdultTagColumn(executePostgresSql, env);
        const ysqlRes = await withTimeout(
          executePostgresSql<any>(
            `SELECT
             c.id,
             c.number,
             c.display_number,
             c.canonical_chapter_key,
             c.chapter_order_key,
             c.title,
             c.work_id,
             c.published_at,
             w.slug AS work_slug,
             w.title AS work_title,
             w.cover_id AS work_cover_id,
             w.kind AS work_kind,
             w.status AS work_status,
             w.published AS work_published,
             w.content_rating AS work_content_rating,
             w.age_rating AS work_age_rating,
             (${workIsAdultSql('w', useFlag)}) AS work_is_adult
           FROM public.chapters c
           JOIN public.works w ON w.id = c.work_id
           WHERE c.id = ANY($1::uuid[])
             AND (w.published = true OR w.published IS NULL)`,
            [chapterIds],
            env
          ),
          2000,
          null,
          'reading_enrich_yugabyte',
          'YUGABYTE'
        );

        for (const row of ysqlRes?.rows || []) {
          byChapterId.set(row.id, {
            id: row.id,
            number: row.number,
            display_number: row.display_number,
            canonical_chapter_key: row.canonical_chapter_key,
            chapter_order_key: row.chapter_order_key,
            title: row.title,
            work_id: row.work_id,
            published_at: toIso(row.published_at),
            works: {
              id: row.work_id,
              slug: row.work_slug,
              title: row.work_title,
              cover_id: row.work_cover_id || null,
              kind: row.work_kind || null,
              status: row.work_status || null,
              published: Boolean(row.work_published),
              content_rating: row.work_content_rating || null,
              age_rating: row.work_age_rating ?? null,
              is_adult: isAdultFlag(row, 'work_')
            }
          });
        }
      } catch (err) {
        console.warn('[READING_HISTORY_POSTGRES_WARN]', err);
      }
    }

    const enriched: Array<T & { chapters: EnrichedReadingChapter }> = [];
    for (const row of readingRows) {
      const ch = byChapterId.get(row?.chapter_id);
      if (ch) {
        enriched.push({
          ...row,
          chapters: ch
        });
      }
    }
    return enriched;
  } catch (err) {
    console.error('[READING_HISTORY_ENRICH_ERROR]', err);
    return [];
  }
}
