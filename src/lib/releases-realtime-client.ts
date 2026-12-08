import { compareChapterIdentity } from '$lib/chapter-identity';
import type { HomeMode } from '$lib/adult-classification';

export type RealtimeChapterLike = {
  id: string;
  number?: number | string | null;
  display_number?: string | null;
  canonical_chapter_key?: string | null;
  chapter_order_key?: string | null;
  chapter_kind?: string | null;
  edition?: string | null;
  language?: string | null;
  title?: string | null;
  publishedAt: string;
};

export type RealtimeReleaseLike<C extends RealtimeChapterLike = RealtimeChapterLike> = {
  workId: string;
  workSlug: string;
  workTitle: string;
  coverId: string | null;
  kind: string;
  contentRating?: string | null;
  ageRating?: number | string | null;
  isAdult?: boolean;
  latestPublishedAt: string;
  chapters: C[];
};

function parseTs(value: string | null | undefined): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Merges freshly fetched release rows onto currently rendered rows incrementally,
 * deduplicating by workId and chapter.id while keeping newest timestamps first.
 */
export function mergeIncrementalReleases<T extends RealtimeReleaseLike>(
  current: T[],
  incoming: T[],
  maxItems = 24
): T[] {
  if (!Array.isArray(incoming) || incoming.length === 0) {
    return Array.isArray(current) ? current.slice(0, maxItems) : [];
  }

  const byWork = new Map<string, T>();

  const upsertWork = (item: T, preferMeta: boolean) => {
    if (!item?.workId) return;
    const prev = byWork.get(item.workId);
    if (!prev) {
      const chapMap = new Map<string, any>();
      for (const ch of item.chapters || []) {
        if (ch?.id && !chapMap.has(ch.id)) chapMap.set(ch.id, ch);
      }
      const chapters = Array.from(chapMap.values()).sort((a, b) => compareChapterIdentity(b, a)).slice(0, 4);
      byWork.set(item.workId, {
        ...item,
        chapters
      });
      return;
    }

    const chapMap = new Map<string, any>();
    for (const ch of item.chapters || []) {
      if (ch?.id) chapMap.set(ch.id, ch);
    }
    for (const ch of prev.chapters || []) {
      if (ch?.id && !chapMap.has(ch.id)) chapMap.set(ch.id, ch);
    }
    const chapters = Array.from(chapMap.values()).sort((a, b) => compareChapterIdentity(b, a)).slice(0, 4);
    const prevTs = parseTs(prev.latestPublishedAt);
    const incTs = parseTs(item.latestPublishedAt);
    const latestPublishedAt = incTs >= prevTs ? (item.latestPublishedAt || prev.latestPublishedAt) : prev.latestPublishedAt;
    const base = preferMeta ? { ...prev, ...item } : { ...item, ...prev };
    byWork.set(item.workId, {
      ...base,
      latestPublishedAt,
      chapters
    });
  };

  for (const item of current || []) upsertWork(item, false);
  for (const item of incoming || []) upsertWork(item, true);

  return Array.from(byWork.values())
    .sort((a, b) => {
      const diff = parseTs(b.latestPublishedAt) - parseTs(a.latestPublishedAt);
      if (diff !== 0) return diff;
      return String(b.workId).localeCompare(String(a.workId));
    })
    .slice(0, maxItems);
}

export type ReleasesRealtimeSubscriptionOptions = {
  mode: HomeMode;
  getCurrentTopTimestamp: () => string | null | undefined;
  onRefreshNeeded: () => void | Promise<void>;
  debounceMs?: number;
  hiddenPauseMs?: number;
};

/**
 * Connects to `/api/releases/stream` via SSE with automatic catch-up on `ready`,
 * burst coalescing, tab visibility throttling after 60s hidden, and clean unmount teardown.
 */
export function connectReleasesRealtime({
  mode,
  getCurrentTopTimestamp,
  onRefreshNeeded,
  debounceMs = 250,
  hiddenPauseMs = 60_000
}: ReleasesRealtimeSubscriptionOptions): () => void {
  if (typeof window === 'undefined' || typeof EventSource === 'undefined') {
    return () => {};
  }

  let destroyed = false;
  let source: EventSource | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let hiddenTimer: ReturnType<typeof setTimeout> | null = null;
  let refreshInFlight = false;
  let refreshQueued = false;

  const triggerRefresh = async () => {
    if (destroyed) return;
    if (refreshInFlight) {
      refreshQueued = true;
      return;
    }
    refreshInFlight = true;
    try {
      await onRefreshNeeded();
    } catch {
      // Non-fatal network hiccup; next SSE ping/event or visibility change recovers
    } finally {
      refreshInFlight = false;
      if (refreshQueued && !destroyed) {
        refreshQueued = false;
        void triggerRefresh();
      }
    }
  };

  const scheduleRefresh = () => {
    if (destroyed) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void triggerRefresh();
    }, debounceMs);
  };

  const closeSource = () => {
    if (source) {
      source.close();
      source = null;
    }
  };

  const openSource = () => {
    if (destroyed || source) return;
    const url = `/api/releases/stream?mode=${encodeURIComponent(mode)}`;
    const es = new EventSource(url);
    source = es;

    es.addEventListener('ready', (ev) => {
      try {
        const data = JSON.parse(String((ev as MessageEvent).data || '{}'));
        const serverTs = parseTs(data?.latestPublishedAt);
        const clientTs = parseTs(getCurrentTopTimestamp());
        if (serverTs > 0 && serverTs > clientTs) {
          scheduleRefresh();
        }
      } catch {
        // Ignore malformed ready frame
      }
    });

    es.addEventListener('release', () => {
      scheduleRefresh();
    });
  };

  const onVisibilityChange = () => {
    if (destroyed) return;
    if (document.visibilityState === 'hidden') {
      if (hiddenTimer) clearTimeout(hiddenTimer);
      hiddenTimer = setTimeout(() => {
        hiddenTimer = null;
        closeSource();
      }, hiddenPauseMs);
    } else {
      if (hiddenTimer) {
        clearTimeout(hiddenTimer);
        hiddenTimer = null;
      }
      if (!source) {
        openSource();
        scheduleRefresh();
      }
    }
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  openSource();

  return () => {
    destroyed = true;
    if (debounceTimer) clearTimeout(debounceTimer);
    if (hiddenTimer) clearTimeout(hiddenTimer);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    closeSource();
  };
}
