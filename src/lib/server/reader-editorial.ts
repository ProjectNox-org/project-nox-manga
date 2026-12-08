import { executePostgresSql } from './postgres';
import { chapterUrlSlug } from '$lib/chapter-identity';


const EDITORIAL_CACHE_TTL_MS = 60_000;
const SLUG_RESOLVE_TTL_MS = 120_000;
const MAX_SLUG_RESOLVE_ENTRIES = 500;
const MAX_FLIGHT_AGE_MS = 4_000;
const chapterMemCache = new Map<string, { at: number; value: any }>();
const chapterFlights = new Map<string, { promise: Promise<any>; startedAt: number }>();
const contentMemCache = new Map<string, { at: number; value: any }>();
const contentFlights = new Map<string, { promise: Promise<any>; startedAt: number }>();
type ResolvedChapterSlug = { chapterId: string; workSlug: string; canonicalSlug: string; disambiguated: boolean };
const slugMemCache = new Map<string, { at: number; value: ResolvedChapterSlug }>();
const slugFlights = new Map<string, { promise: Promise<ResolvedChapterSlug | null>; startedAt: number }>();

function isTestRuntime(): boolean {
  return typeof process !== 'undefined' && (process.env?.VITEST === 'true' || process.env?.NODE_ENV === 'test');
}

export function firstPagePreloadHeader(pages: Array<{ media_id?: string | null }>, mediaBaseUrl = ''): string | undefined {
  const prefix = mediaBaseUrl ? mediaBaseUrl.replace(/\/+$/, '') : '';
  const links = pages
    .slice(0, 2)
    .map((page) => page.media_id)
    .filter((mediaId): mediaId is string => Boolean(mediaId && /^[0-9a-f-]{36}$/i.test(mediaId)))
    .map((mediaId) => `<${prefix}/media/${mediaId}>; rel=preload; as=image; fetchpriority=high`);
  return links.length ? links.join(', ') : undefined;
}

// Editorial reads never fall back to the legacy Supabase catalogue.
export async function readerChapter(id: string, preview: boolean, platformEnv: any) {
  const query = async () => {
    const result = await executePostgresSql(`
      SELECT c.id,c.number,c.display_number,c.canonical_chapter_key,c.chapter_order_key,
        c.chapter_kind,c.edition,c.language,c.title,c.work_id,c.published_at,
        json_build_object('id',w.id,'title',w.title,'slug',w.slug,'kind',w.kind,
          'published',w.published,'content_rating',w.content_rating) AS works
      FROM chapters c JOIN works w ON w.id=c.work_id
      WHERE c.id=$1 AND ($2::boolean OR c.published_at IS NOT NULL)
      LIMIT 1`, [id, preview], platformEnv);
    return { data: result.rows[0] || null };
  };
  if (preview || isTestRuntime()) {
    return query();
  }
  const cached = chapterMemCache.get(id);
  if (cached && Date.now() - cached.at < EDITORIAL_CACHE_TTL_MS) {
    return cached.value;
  }
  const existing = chapterFlights.get(id);
  if (existing && Date.now() - existing.startedAt < MAX_FLIGHT_AGE_MS) return existing.promise;
  const flight = query()
    .then((res) => {
      if (res.data) {
        if (chapterMemCache.size >= 200) {
          const oldest = chapterMemCache.keys().next().value;
          if (oldest) chapterMemCache.delete(oldest);
        }
        chapterMemCache.set(id, { at: Date.now(), value: res });
      }
      return res;
    })
    .finally(() => {
      if (chapterFlights.get(id)?.promise === flight) chapterFlights.delete(id);
    });
  chapterFlights.set(id, { promise: flight, startedAt: Date.now() });
  return flight;
}

export async function readerContent(chapterId: string, workId: string, platformEnv: any) {
  const query = async () => {
    const result = await executePostgresSql(`
      SELECT
        COALESCE((SELECT json_agg(p ORDER BY p.position) FROM
          (SELECT position,media_id,width,height FROM pages WHERE chapter_id=$1) p),'[]'::json) AS pages,
        COALESCE((SELECT json_agg(c ORDER BY c.chapter_order_key, c.canonical_chapter_key, c.id) FROM
          (SELECT id,number,display_number,canonical_chapter_key,chapter_order_key,chapter_kind,edition,language,title
           FROM chapters WHERE work_id=$2 AND published_at IS NOT NULL) c),'[]'::json) AS siblings`,
      [chapterId, workId], platformEnv);
    return { data: result.rows[0] || { pages: [], siblings: [] } };
  };
  if (isTestRuntime()) {
    return query();
  }
  const cached = contentMemCache.get(chapterId);
  if (cached && Date.now() - cached.at < EDITORIAL_CACHE_TTL_MS) {
    return cached.value;
  }
  const existing = contentFlights.get(chapterId);
  if (existing && Date.now() - existing.startedAt < MAX_FLIGHT_AGE_MS) return existing.promise;
  const flight = query()
    .then((res) => {
      if (res.data?.pages?.length > 0) {
        if (contentMemCache.size >= 150) {
          const oldest = contentMemCache.keys().next().value;
          if (oldest) contentMemCache.delete(oldest);
        }
        contentMemCache.set(chapterId, { at: Date.now(), value: res });
      }
      return res;
    })
    .finally(() => {
      if (contentFlights.get(idOrChap(chapterId))?.promise === flight) contentFlights.delete(chapterId);
    });
  contentFlights.set(chapterId, { promise: flight, startedAt: Date.now() });
  return flight;
}

function idOrChap(c: string): string {
  return c;
}

export async function readerPreviewTarget(workId: string, displayNumber: string | number, platformEnv: any) {
  // A production-stage number is only a display label. Never resolve it via
  // numeric equality: YSQL considers 12.1 and 12.10 equal. A target id is
  // preferred; this fallback is intentionally an exact textual match.
  const result = await executePostgresSql(
    'SELECT id FROM chapters WHERE work_id=$1 AND display_number=$2::text ORDER BY chapter_order_key, canonical_chapter_key, id LIMIT 1',
    [workId, String(displayNumber).trim()],
    platformEnv,
  );
  return result.rows[0] ? readerChapter(result.rows[0].id, true, platformEnv) : { data: null };
}

export async function readerPreviewWork(workId: string, platformEnv: any) {
  const result = await executePostgresSql('SELECT id,title,slug,kind,published,content_rating FROM works WHERE id=$1 LIMIT 1', [workId], platformEnv);
  return { data: result.rows[0] || null };
}

export async function resolveChapterIdByWorkAndSlug(
  workSlug: string,
  chapterSlug: string,
  preview: boolean,
  platformEnv: any
): Promise<ResolvedChapterSlug | null> {
  const cleanWork = String(workSlug || '').trim().toLowerCase();
  const cleanChap = String(chapterSlug || '').trim().toLowerCase();
  if (!cleanWork || !cleanChap) return null;

  const cacheKey = `${cleanWork}:${cleanChap}`;
  const useCache = !preview && !isTestRuntime();

  if (useCache) {
    const cached = slugMemCache.get(cacheKey);
    if (cached && Date.now() - cached.at < SLUG_RESOLVE_TTL_MS) {
      return cached.value;
    }
    const existingFlight = slugFlights.get(cacheKey);
    if (existingFlight && Date.now() - existingFlight.startedAt < MAX_FLIGHT_AGE_MS) {
      return existingFlight.promise;
    }
  }

  const query = async (): Promise<ResolvedChapterSlug | null> => {
    const chapsRes = await executePostgresSql<any>(
      `SELECT w.slug AS work_slug, c.id, c.number, c.display_number, c.canonical_chapter_key,
              c.chapter_order_key, c.chapter_kind, c.edition, c.language, c.title, c.published_at
       FROM public.works w
       JOIN public.chapters c ON c.work_id = w.id
       WHERE w.slug = $1 AND ($2::boolean OR c.published_at IS NOT NULL)
       ORDER BY c.chapter_order_key ASC, c.canonical_chapter_key ASC, c.id ASC`,
      [cleanWork, preview],
      platformEnv
    );
    const rows = chapsRes.rows || [];
    if (!rows.length) return null;
    const resolvedWorkSlug = rows[0].work_slug as string;

    // Detect any colliding base slugs within the work
    const baseCounts = new Map<string, number>();
    for (const row of rows) {
      const base = chapterUrlSlug(row, false);
      baseCounts.set(base, (baseCounts.get(base) || 0) + 1);
    }

    // 1. Exact match against canonical (possibly disambiguated) slug
    for (const row of rows) {
      const base = chapterUrlSlug(row, false);
      const disambiguated = (baseCounts.get(base) || 0) > 1;
      const canonicalSlug = chapterUrlSlug(row, disambiguated);
      if (canonicalSlug === cleanChap || base === cleanChap) {
        return { chapterId: row.id, workSlug: resolvedWorkSlug, canonicalSlug, disambiguated };
      }
    }

    // 2. Fallback: explicit --<shortId> suffix match
    const suffixMatch = cleanChap.match(/--([0-9a-f]{6})$/);
    if (suffixMatch) {
      const hex = suffixMatch[1];
      const matched = rows.find((r) => String(r.id).replace(/-/g, '').toLowerCase().startsWith(hex));
      if (matched) {
        const base = chapterUrlSlug(matched, false);
        const disambiguated = (baseCounts.get(base) || 0) > 1;
        return {
          chapterId: matched.id,
          workSlug: resolvedWorkSlug,
          canonicalSlug: chapterUrlSlug(matched, disambiguated),
          disambiguated
        };
      }
    }

    return null;
  };

  if (!useCache) {
    return query();
  }

  const flight = query()
    .then((res) => {
      if (res) {
        if (!slugMemCache.has(cacheKey) && slugMemCache.size >= MAX_SLUG_RESOLVE_ENTRIES) {
          const oldest = slugMemCache.keys().next().value;
          if (oldest) slugMemCache.delete(oldest);
        }
        slugMemCache.set(cacheKey, { at: Date.now(), value: res });
      }
      return res;
    })
    .finally(() => {
      if (slugFlights.get(cacheKey)?.promise === flight) {
        slugFlights.delete(cacheKey);
      }
    });
  slugFlights.set(cacheKey, { promise: flight, startedAt: Date.now() });
  return flight;
}

export async function isChapterSlugDuplicateInWork(
  workId: string,
  chapter: any,
  preview: boolean,
  platformEnv: any
): Promise<boolean> {
  if (!workId || !chapter) return false;
  const targetBase = chapterUrlSlug(chapter, false);
  const res = await executePostgresSql<any>(
    `SELECT id, number, display_number, chapter_kind, edition, language, title
     FROM public.chapters
     WHERE work_id = $1 AND ($2::boolean OR published_at IS NOT NULL)`,
    [workId, preview],
    platformEnv
  );
  let count = 0;
  for (const row of res.rows || []) {
    if (chapterUrlSlug(row, false) === targetBase) {
      count += 1;
      if (count > 1) return true;
    }
  }
  return false;
}
