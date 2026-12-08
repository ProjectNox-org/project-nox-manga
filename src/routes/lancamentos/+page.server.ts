import { fetchPaginatedReleasesFromPostgres } from "$lib/server/postgres";
import {
  getOrRunLancamentosFlight,
  readLancamentosCache,
  writeLancamentosCache
} from "$lib/server/lancamentos-cache";
import { getReleaseRealtimeState, noteObservedReleaseTimestamp } from "$lib/server/releases-realtime";

const LANCAMENTOS_HTML_CACHE_CONTROL = "private, no-cache, max-age=0, must-revalidate";

export const load = async ({ url, platform, setHeaders }: any) => {
  const rawPage = url.searchParams.get("page");
  const parsedPage = rawPage ? parseInt(rawPage, 10) : 1;

  const rawKind = url.searchParams.get("kind");
  const kind = rawKind && rawKind.toUpperCase() !== "ALL" ? rawKind.toUpperCase() : null;

  const PAGE_SIZE = 24;
  const CHAPTERS_PER_WORK = 4;

  // Out-of-bounds guard: protects against automated scrapers querying astronomical page numbers.
  // The database currently contains ~761 pages (18,254 works / 24 per page).
  // Pages beyond safe ceiling (> 1000) normalize to canonical page 1001 with 1h edge cache without querying DB.
  if (parsedPage > 1000) {
    if (setHeaders) {
      setHeaders({
        "cache-control": "public, max-age=3600, s-maxage=3600"
      });
    }
    return {
      releases: [],
      totalWorks: 0,
      totalPages: 761,
      currentPage: 1001,
      pageSize: PAGE_SIZE,
      selectedKind: kind || "ALL",
      loadError: false
    };
  }

  const currentPage = isNaN(parsedPage) || parsedPage < 1 ? 1 : parsedPage;
  const cacheKey = `${currentPage}_${kind || 'ALL'}`;

  const cached = readLancamentosCache(cacheKey, currentPage);
  if (cached) {
    if (setHeaders) {
      setHeaders({
        "cache-control": LANCAMENTOS_HTML_CACHE_CONTROL
      });
    }
    return {
      releases: cached.releases,
      totalWorks: cached.totalWorks,
      totalPages: cached.totalPages,
      currentPage: cached.currentPage,
      pageSize: cached.pageSize,
      selectedKind: kind || "ALL",
      realtimeSeq: getReleaseRealtimeState('NORMAL').seq,
      loadError: false
    };
  }

  try {
    const result = await getOrRunLancamentosFlight(cacheKey, async (generation) => {
      // Pass cacheTtlMs=0 so we do not stack an inner LKG TTL on top of lancamentos-cache,
      // while keeping LKG error fallback inside withPostgresLkg.
      const fresh = await fetchPaginatedReleasesFromPostgres(
        currentPage,
        PAGE_SIZE,
        CHAPTERS_PER_WORK,
        platform?.env,
        kind,
        0
      );
      if (currentPage <= 5 && fresh.releases.length > 0) {
        writeLancamentosCache(cacheKey, fresh, generation);
      }
      if (currentPage === 1 && !kind && fresh.releases[0]?.latestPublishedAt) {
        noteObservedReleaseTimestamp('NORMAL', fresh.releases[0].latestPublishedAt);
      }
      return fresh;
    });

    if (setHeaders) {
      setHeaders({
        "cache-control": LANCAMENTOS_HTML_CACHE_CONTROL
      });
    }

    return {
      releases: result.releases,
      totalWorks: result.totalWorks,
      totalPages: result.totalPages,
      currentPage: result.currentPage,
      pageSize: result.pageSize,
      selectedKind: kind || "ALL",
      realtimeSeq: getReleaseRealtimeState('NORMAL').seq,
      loadError: false
    };
  } catch (err) {
    console.error("[LANCAMENTOS SERVER LOAD ERROR]:", err);
    if (setHeaders) {
      setHeaders({
        "cache-control": "private, no-store"
      });
    }
    return {
      releases: [],
      totalWorks: 0,
      totalPages: 1,
      currentPage,
      pageSize: PAGE_SIZE,
      selectedKind: kind || "ALL",
      loadError: true
    };
  }
};
