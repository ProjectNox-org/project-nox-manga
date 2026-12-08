import { broadcastClusterInvalidation, registerClusterInvalidator } from '$lib/server/cluster-ipc';
import { invalidateHomePublicCacheLocal } from '$lib/server/home-cache';
import { invalidateLancamentosCacheLocal } from '$lib/server/lancamentos-cache';
import { invalidateObraAuxCacheLocal } from '$lib/server/obra-cache';
import * as postgresServer from '$lib/server/postgres';
import { invalidateReleasesApiCache, type ReleaseCacheMode } from '$lib/server/releases-api-cache';

export type ReleaseChangeEvent = {
  seq: number;
  op: string;
  mode: ReleaseCacheMode;
  workId?: string;
  workSlug?: string;
  kind?: string;
  chapterId?: string | null;
  publishedAt?: string | null;
  receivedAt: number;
};

type ReleaseEventInput = {
  op?: string;
  mode?: string;
  workId?: string;
  workSlug?: string;
  kind?: string;
  chapterId?: string | null;
  publishedAt?: string | null;
};

type Subscriber = (event: ReleaseChangeEvent) => void;

export const MAX_RELEASE_SSE_SUBSCRIBERS = 500;

const modeSeq: Record<ReleaseCacheMode, number> = {
  NORMAL: 0,
  ADULT: 0
};

const latestPublishedAtByMode: Record<ReleaseCacheMode, string | null> = {
  NORMAL: null,
  ADULT: null
};

const subscribersByMode: Record<ReleaseCacheMode, Set<Subscriber>> = {
  NORMAL: new Set(),
  ADULT: new Set()
};

function normalizeMode(raw: unknown): ReleaseCacheMode {
  return String(raw || '').trim().toUpperCase() === 'ADULT' ? 'ADULT' : 'NORMAL';
}

export function parseReleaseEventPayload(rawOrObj: string | ReleaseEventInput | undefined): Omit<ReleaseChangeEvent, 'seq' | 'receivedAt'> {
  let obj: ReleaseEventInput = {};
  if (typeof rawOrObj === 'string') {
    const trimmed = rawOrObj.trim();
    if (trimmed.startsWith('{')) {
      try {
        obj = JSON.parse(trimmed);
      } catch {
        obj = {};
      }
    } else if (trimmed === 'ADULT' || trimmed === 'NORMAL') {
      obj = { mode: trimmed };
    }
  } else if (rawOrObj && typeof rawOrObj === 'object') {
    obj = rawOrObj;
  }

  return {
    op: String(obj.op || 'PUBLISH').toUpperCase(),
    mode: normalizeMode(obj.mode),
    workId: obj.workId ? String(obj.workId) : undefined,
    workSlug: obj.workSlug ? String(obj.workSlug) : undefined,
    kind: obj.kind ? String(obj.kind).toUpperCase() : undefined,
    chapterId: obj.chapterId ? String(obj.chapterId) : null,
    publishedAt: obj.publishedAt ? String(obj.publishedAt) : null
  };
}

function shouldEvictPostgresKeyForEvent(
  key: string,
  mode: ReleaseCacheMode,
  workId?: string,
  workSlug?: string
): boolean {
  if (workSlug && key.startsWith(`work_full_base_${workSlug}_`)) return true;
  if (workId && key.startsWith(`work_full_base_${workId}_`)) return true;

  if (mode === 'ADULT') {
    return (
      key.startsWith('home_bundle_adult') ||
      (key.startsWith('recent_releases_') && key.endsWith('_adult')) ||
      (key.startsWith('recent_release_timeline_') && key.endsWith('_adult'))
    );
  }

  return (
    key.startsWith('paginated_releases_') ||
    key.startsWith('home_bundle_normal') ||
    (key.startsWith('recent_releases_') && !key.endsWith('_adult')) ||
    (key.startsWith('recent_release_timeline_') && !key.endsWith('_adult'))
  );
}

export function applySelectiveReleaseInvalidation(event: Omit<ReleaseChangeEvent, 'seq' | 'receivedAt'>): void {
  const { mode, workId, workSlug } = event;
  invalidateReleasesApiCache(mode);
  invalidateHomePublicCacheLocal(mode);

  if (mode === 'NORMAL') {
    invalidateLancamentosCacheLocal();
    const invCount = (postgresServer as Record<string, any>).invalidateReleasesCountCacheLocal;
    if (typeof invCount === 'function') {
      invCount();
    }
  }

  if (workId) {
    invalidateObraAuxCacheLocal(workId);
  }

  const invFilter = (postgresServer as Record<string, any>).invalidatePostgresLkgByFilterLocal;
  if (typeof invFilter === 'function') {
    invFilter((key: string) => shouldEvictPostgresKeyForEvent(key, mode, workId, workSlug));
  }
}

const warmedWorkCoverCache = new Map<string, number>();

function scheduleOnPublishCoverWarm(workId?: string): void {
  if (!workId || typeof process === 'undefined' || !process.versions?.node) return;
  if (process.env.VITEST || process.env.NOX_DISABLE_PUBLISH_COVER_WARM === '1') return;
  const workerIdx = process.env.NODE_APP_INSTANCE;
  if (workerIdx && workerIdx !== '0') return;

  const now = Date.now();
  const prev = warmedWorkCoverCache.get(workId);
  if (prev && now - prev < 180_000) return;
  if (warmedWorkCoverCache.size >= 500) {
    const oldest = warmedWorkCoverCache.keys().next().value;
    if (oldest !== undefined) warmedWorkCoverCache.delete(oldest);
  }
  warmedWorkCoverCache.set(workId, now);

  setTimeout(() => {
    const execSql = (postgresServer as Record<string, any>).executePostgresSql;
    if (typeof execSql !== 'function') return;
    execSql(
      `SELECT cover_id::text AS cover_id FROM public.works WHERE id = $1::uuid AND cover_id IS NOT NULL LIMIT 1`,
      [workId]
    )
      .then((res: any) => {
        const coverId = res?.rows?.[0]?.cover_id;
        if (!coverId || typeof coverId !== 'string') return;
        const warmUrl = process.env.NOX_INTERNAL_MEDIA_WARM_URL || 'http://127.0.0.1:3000/internal/warm-media';
        const hdrs: Record<string, string> = { 'content-type': 'application/json' };
        if (process.env.NOX_SERVICO_SECRET) hdrs['x-nox-token'] = process.env.NOX_SERVICO_SECRET;
        return fetch(warmUrl, {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({ ids: [coverId], widths: [192, 325, 650] }),
          signal: AbortSignal.timeout(2000)
        });
      })
      .catch(() => {});
  }, 50);
}

export function handleReleaseChangeEvent(
  rawOrObj?: string | ReleaseEventInput,
  options?: { broadcast?: boolean }
): ReleaseChangeEvent {
  if (typeof rawOrObj === 'string' && rawOrObj.includes('"ALL"') && rawOrObj.includes('"RESYNC"')) {
    const evNorm = handleReleaseChangeEvent({ op: 'RESYNC', mode: 'NORMAL' }, { broadcast: false });
    handleReleaseChangeEvent({ op: 'RESYNC', mode: 'ADULT' }, { broadcast: false });
    if (options?.broadcast) {
      broadcastClusterInvalidation('releases_event', JSON.stringify({ op: 'RESYNC', mode: 'ALL' }));
    }
    return evNorm;
  }
  const parsed = parseReleaseEventPayload(rawOrObj);
  applySelectiveReleaseInvalidation(parsed);
  if (parsed.workId && parsed.op !== 'PROBE' && parsed.op !== 'PROBE2' && parsed.op !== 'DELETE') {
    scheduleOnPublishCoverWarm(parsed.workId);
  }

  const mode = parsed.mode;
  modeSeq[mode] += 1;

  if (parsed.publishedAt) {
    const cur = latestPublishedAtByMode[mode];
    if (!cur || Date.parse(parsed.publishedAt) >= Date.parse(cur)) {
      latestPublishedAtByMode[mode] = parsed.publishedAt;
    }
  }

  const event: ReleaseChangeEvent = {
    ...parsed,
    seq: modeSeq[mode],
    receivedAt: Date.now()
  };

  for (const listener of subscribersByMode[mode]) {
    try {
      listener(event);
    } catch {
      // Isolate individual closed or broken SSE writers
    }
  }

  if (options?.broadcast) {
    broadcastClusterInvalidation('releases_event', JSON.stringify(parsed));
  }

  return event;
}

export function publishReleaseChangeEvent(input?: ReleaseEventInput): ReleaseChangeEvent {
  return handleReleaseChangeEvent(input, { broadcast: true });
}

export function subscribeReleaseEvents(mode: ReleaseCacheMode, listener: Subscriber): (() => void) | null {
  const totalCount = subscribersByMode.NORMAL.size + subscribersByMode.ADULT.size;
  if (totalCount >= MAX_RELEASE_SSE_SUBSCRIBERS) {
    return null;
  }
  const bucket = subscribersByMode[mode];
  bucket.add(listener);
  return () => {
    bucket.delete(listener);
  };
}

export function getReleaseRealtimeState(mode: ReleaseCacheMode = 'NORMAL'): {
  mode: ReleaseCacheMode;
  seq: number;
  latestPublishedAt: string | null;
  subscribers: number;
} {
  return {
    mode,
    seq: modeSeq[mode],
    latestPublishedAt: latestPublishedAtByMode[mode],
    subscribers: subscribersByMode[mode].size
  };
}

export function noteObservedReleaseTimestamp(mode: ReleaseCacheMode, publishedAt: string | null | undefined): void {
  if (!publishedAt) return;
  const ts = Date.parse(publishedAt);
  if (!Number.isFinite(ts)) return;
  const cur = latestPublishedAtByMode[mode];
  if (!cur || ts > Date.parse(cur)) {
    latestPublishedAtByMode[mode] = publishedAt;
  }
}

export function resetReleasesRealtimeForTests(): void {
  modeSeq.NORMAL = 0;
  modeSeq.ADULT = 0;
  latestPublishedAtByMode.NORMAL = null;
  latestPublishedAtByMode.ADULT = null;
  subscribersByMode.NORMAL.clear();
  subscribersByMode.ADULT.clear();
}

registerClusterInvalidator('releases_event', (raw) => {
  handleReleaseChangeEvent(raw, { broadcast: false });
});
