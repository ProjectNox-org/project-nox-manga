import { executeYugabyteSql, withYugabyteReadSession } from '$lib/server/yugabyte';

const YUGABYTE_BASE_ENV_SYMBOL = Symbol.for('nox.yugabyte.baseEnv');
function detachYugabyteReadSession<T = any>(platformEnv: T): T {
  return (platformEnv as any)?.[YUGABYTE_BASE_ENV_SYMBOL] ?? platformEnv;
}
import { invalidateAdminAuxPanelCache } from '$lib/server/admin-cache';
import { classifyEnabledSource } from '$lib/importer-sources';
import { computePriorityProgress, type PriorityProgressStats } from '$lib/importer-priority';

export function formatReadableChapterLabel(raw: string | null | undefined): string | null {
  const val = (raw || '').trim();
  if (!val) return null;
  if (val.includes('|')) {
    const parts = val.split('|');
    if (parts[0] === 'n' && /^\d+$/.test(parts[1] || '')) {
      const whole = String(Number(parts[1]));
      let fracRaw = '';
      if (parts[3]) {
        try {
          fracRaw = decodeURIComponent(parts[3]);
        } catch {
          fracRaw = parts[3];
        }
      }
      const frac =
        fracRaw ||
        (parts[2] && /^\d+$/.test(parts[2]) && Number(parts[2]) > 0 ? parts[2].replace(/0+$/, '') : '');
      return frac ? `${whole}.${frac}` : whole;
    }
    const last = parts.filter(Boolean).pop() || val;
    try {
      return decodeURIComponent(last);
    } catch {
      return last;
    }
  }
  try {
    return decodeURIComponent(val);
  } catch {
    return val;
  }
}

export interface PublicationRateTelemetry {
  rate1m: number;
  rate5m: number;
  rate10m: number;
  rate30m: number;
  visible1m: number;
  visible5m: number;
  visible10m: number;
  visible30m: number;
  fresh1m: number;
  fresh5m: number;
  fresh10m: number;
  fresh30m: number;
  completedRate5m: number;
  completedRate30m: number;
  completed5m: number;
  completed30m: number;
  latestPublishedAt: string | null;
}

export interface CanonicalPublicationSnapshot {
  bucketRows: Array<Record<string, any>>;
  latestPublishedAt: string | null;
  source: 'YSQL_CANONICAL' | 'UNAVAILABLE';
  exact?: { n1: number; n5: number; n10: number; n30: number } | null;
}

export function exactRates(exact: CanonicalPublicationSnapshot['exact']) {
  if (!exact) return {};
  const n = (v: unknown) => Number(v) || 0;
  return {
    rate1m: n(exact.n1),
    rate5m: Math.round((n(exact.n5) / 5) * 10) / 10,
    rate10m: Math.round((n(exact.n10) / 10) * 10) / 10,
    rate30m: Math.round((n(exact.n30) / 30) * 10) / 10,
    visible1m: n(exact.n1),
    visible5m: n(exact.n5),
    visible10m: n(exact.n10),
    visible30m: n(exact.n30),
  };
}

/** Calculate all rate windows from canonical visible publication counts only. */
export function calculatePublicationRateTelemetry(
  bucketRows: Array<Record<string, any>>,
  nowMs = Date.now(),
): PublicationRateTelemetry {
  const oneMinAgo = nowMs - 60_000;
  const fiveMinAgo = nowMs - 5 * 60_000;
  const tenMinAgo = nowMs - 10 * 60_000;
  const thirtyMinAgo = nowMs - 30 * 60_000;
  let visible1m = 0;
  let visible5m = 0;
  let visible10m = 0;
  let visible30m = 0;
  let fresh1m = 0;
  let fresh5m = 0;
  let fresh10m = 0;
  let fresh30m = 0;
  let completed5m = 0;
  let completed30m = 0;
  let latestPublishedAt: string | null = null;

  for (const bucket of bucketRows) {
    const timestamp = new Date(bucket.bucket_minute).getTime();
    const visible = Number(bucket.visible_published || 0);
    const fresh = Number(bucket.fresh_visible || 0);
    const completed = Number(bucket.completed_jobs || 0);
    const latest = bucket.latest_published_at || (visible > 0 ? bucket.bucket_minute : null);
    if (latest && (!latestPublishedAt || new Date(latest).getTime() > new Date(latestPublishedAt).getTime())) {
      latestPublishedAt = new Date(latest).toISOString();
    }
    if (timestamp >= oneMinAgo) {
      visible1m += visible;
      fresh1m += fresh;
    }
    if (timestamp >= fiveMinAgo) {
      visible5m += visible;
      fresh5m += fresh;
      completed5m += completed;
    }
    if (timestamp >= tenMinAgo) {
      visible10m += visible;
      fresh10m += fresh;
    }
    if (timestamp >= thirtyMinAgo) {
      visible30m += visible;
      fresh30m += fresh;
      completed30m += completed;
    }
  }

  return {
    rate1m: visible1m,
    rate5m: Math.round((visible5m / 5) * 10) / 10,
    rate10m: Math.round((visible10m / 10) * 10) / 10,
    rate30m: Math.round((visible30m / 30) * 10) / 10,
    visible1m,
    visible5m,
    visible10m,
    visible30m,
    fresh1m,
    fresh5m,
    fresh10m,
    fresh30m,
    completedRate5m: Math.round((completed5m / 5) * 10) / 10,
    completedRate30m: Math.round((completed30m / 30) * 10) / 10,
    completed5m,
    completed30m,
    latestPublishedAt,
  };
}

/**
 * Read the authoritative publication transition from Yugabyte. The importer
 * and the site must not use different database planes for this metric.
 */
export async function loadCanonicalPublicationSnapshot(platform: any, nowMs = Date.now()): Promise<CanonicalPublicationSnapshot> {
  const since = new Date(nowMs - 65 * 60_000).toISOString();
  try {
    const [publishedResult, pipelineResult, exactResult] = await Promise.allSettled([
      executeYugabyteSql(
        `SELECT date_trunc('minute', published_at) AS bucket_minute,
                MAX(published_at) AS latest_published_at,
                COUNT(*)::int AS visible_published,
                COUNT(*) FILTER (WHERE COALESCE(is_fresh_release, false))::int AS fresh_visible
         FROM public.chapters
         WHERE published_at >= $1::timestamptz
           -- B-087: Importer throughput only; panel/Scans chapters default to origin MANUAL (both casings exist)
           AND lower(origin) = 'importer'
         GROUP BY date_trunc('minute', published_at)
         ORDER BY bucket_minute DESC`,
        [since],
        platform?.env,
      ),
      executeYugabyteSql(
        `SELECT bucket_minute, completed_jobs
         FROM public.importer_rate_buckets
         WHERE bucket_minute >= $1::timestamptz
         ORDER BY bucket_minute DESC`,
        [since],
        platform?.env,
      ),
      // Exact windows: minute buckets only count a minute that started inside the window, so a chapter published 30 s ago
      // in the previous minute made "agora" read 0 (M11 harness, 2026-12-04).
      executeYugabyteSql(
        `SELECT count(*) FILTER (WHERE published_at >= now() - interval '1 minute')::int AS n1,
                count(*) FILTER (WHERE published_at >= now() - interval '5 minutes')::int AS n5,
                count(*) FILTER (WHERE published_at >= now() - interval '10 minutes')::int AS n10,
                count(*)::int AS n30
         FROM public.chapters
         WHERE published_at >= now() - interval '30 minutes' AND published_at <= now() AND lower(origin) = 'importer'`,
        [],
        platform?.env,
      ),
    ]);

    // Canonical publication is the source of truth for cap/min. A secondary
    // pipeline-bucket read must never turn a successful chapter publication
    // into an all-zero snapshot when that auxiliary table is unavailable.
    if (publishedResult.status === 'rejected') {
      throw publishedResult.reason;
    }
    const publishedRes = publishedResult.value;
    const pipelineRes = pipelineResult.status === 'fulfilled' ? pipelineResult.value : { rows: [] };
    if (pipelineResult.status === 'rejected') {
      console.warn('[PIPELINE_RATE_TELEMETRY_UNAVAILABLE]', pipelineResult.reason?.message || pipelineResult.reason);
    }

    const byMinute = new Map<string, Record<string, any>>();
    for (const row of publishedRes.rows || []) {
      const key = new Date(row.bucket_minute).toISOString();
      byMinute.set(key, {
        bucket_minute: key,
        latest_published_at: row.latest_published_at,
        visible_published: Number(row.visible_published || 0),
        fresh_visible: Number(row.fresh_visible || 0),
        completed_jobs: 0,
      });
    }
    for (const row of pipelineRes.rows || []) {
      const key = new Date(row.bucket_minute).toISOString();
      const bucket = byMinute.get(key) || {
        bucket_minute: key,
        latest_published_at: null,
        visible_published: 0,
        fresh_visible: 0,
        completed_jobs: 0,
      };
      bucket.completed_jobs = Number(row.completed_jobs || 0);
      byMinute.set(key, bucket);
    }
    return {
      bucketRows: [...byMinute.values()].sort((a, b) =>
        new Date(b.bucket_minute).getTime() - new Date(a.bucket_minute).getTime()),
      latestPublishedAt: publishedRes.rows?.[0]?.latest_published_at
        ? new Date(publishedRes.rows[0].latest_published_at).toISOString()
        : null,
      source: 'YSQL_CANONICAL',
      exact: exactResult.status === 'fulfilled' ? (exactResult.value?.rows?.[0] as any) ?? null : null,
    };
  } catch (error: any) {
    console.warn('[CANONICAL_PUBLICATION_TELEMETRY_UNAVAILABLE]', error?.message || error);
    return { bucketRows: [], latestPublishedAt: null, source: 'UNAVAILABLE' };
  }
}

export async function loadYsqlImporterHeartbeat(platform: any): Promise<any | null> {
  try {
    const result = await executeYugabyteSql(
      `SELECT value FROM public.settings WHERE key = 'importer_heartbeat' LIMIT 1`,
      [],
      platform?.env,
    );
    const value = result.rows?.[0]?.value;
    if (!value) return null;
    return typeof value === 'string' ? JSON.parse(value) : value;
  } catch (error: any) {
    console.warn('[YSQL_HEARTBEAT_FETCH_WARN]', error?.message || error);
    return null;
  }
}

const SNAPSHOT_FRESH_TTL_MS = 20_000;
const SNAPSHOT_STALE_TTL_MS = 120_000;
const AUX_METADATA_TTL_MS = 45_000;

let cachedSnapshotEntry: { at: number; data: any } | null = null;
let inFlightSnapshotPromise: Promise<any> | null = null;
let cachedAuxMetadataEntry: { at: number; data: any } | null = null;
let inFlightAuxMetadataPromise: Promise<any> | null = null;

export function invalidateImporterSnapshotCache(): void {
  cachedSnapshotEntry = null;
  cachedAuxMetadataEntry = null;
  invalidateAdminAuxPanelCache();
}

function parseJsonSafe(raw: unknown): Record<string, any> {
  if (!raw) return {};
  if (typeof raw === 'object') return raw as Record<string, any>;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function mapLitePriorityToUi(priority: unknown): number {
  const p = Number(priority);
  if (p === 0) return 1000;
  if (p === 1) return 500;
  if (p === 2) return 80;
  return 40;
}

function mapLiteTaskRow(
  row: Record<string, any>,
  statusOverride: string,
  workerByTaskId: Map<string, any>,
): Record<string, any> {
  const payloadObj = parseJsonSafe(row.payload);
  const checkpointObj = parseJsonSafe(row.checkpoint);
  const liveWorker = workerByTaskId.get(String(row.id));
  const workId = row.work_id || payloadObj.workId || null;
  const chapterSortKey =
    formatReadableChapterLabel(payloadObj.chapterNumber ?? row.chapter_key ?? payloadObj.orderKey ?? null) ??
    payloadObj.chapterNumber ??
    row.chapter_key ??
    null;
  const source = String(payloadObj.source || liveWorker?.source || 'unknown');

  return {
    id: row.id,
    task_type: row.task_type,
    status: statusOverride,
    source,
    chapter_sort_key: chapterSortKey,
    priority: mapLitePriorityToUi(row.priority),
    attempts: Number(row.attempts || 0),
    next_run_at: row.next_run_at || null,
    locked_by: row.lease_owner || liveWorker?.slotId || null,
    lease_expires_at: row.lease_until || null,
    last_error: row.reason || null,
    pause_reason: statusOverride === 'PAUSED_BY_STAFF' ? row.reason || null : null,
    progress_current: checkpointObj.uploadedPages ?? checkpointObj.downloadedPages ?? null,
    progress_total: checkpointObj.totalPages ?? payloadObj.pageCount ?? null,
    progress_stage:
      liveWorker?.stage ||
      checkpointObj.stage ||
      (row.task_type === 'PUBLISH' ? 'PUBLISHING' : 'UPLOADING'),
    updated_at: row.updated_at || row.created_at || null,
    created_at: row.created_at || null,
    payload: {
      ...payloadObj,
      workId,
      workTitle: payloadObj.workTitle || payloadObj.title || null,
      chapterNumber: payloadObj.chapterNumber ?? chapterSortKey,
    },
  };
}

async function loadAuxYsqlMetadata(platformEnv?: any, forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedAuxMetadataEntry && now - cachedAuxMetadataEntry.at < AUX_METADATA_TTL_MS) {
    return cachedAuxMetadataEntry.data;
  }
  if (!forceRefresh && inFlightAuxMetadataPromise) {
    return inFlightAuxMetadataPromise;
  }

  const promise = (async () => {
    try {
      const [staffRequestsRes, workHealthRes, staffAuditRes, recentManifestRes, stagedRes, stagedCountRes] = await Promise.all([
        executeYugabyteSql(
          `SELECT r.*,
                  json_build_object('id', w.id, 'title', w.title, 'slug', w.slug, 'cover_id', w.cover_id) AS works,
                  json_build_object('id', req.id, 'username', req.username, 'display_name', req.display_name) AS requester,
                  json_build_object('id', can.id, 'username', can.username, 'display_name', can.display_name) AS canceller
           FROM public.importer_staff_requests r
           LEFT JOIN public.works w ON w.id = r.work_id
           LEFT JOIN public.members req ON req.id = r.requested_by
           LEFT JOIN public.members can ON can.id = r.cancelled_by
           WHERE r.status <> 'CANCELLED'
           ORDER BY r.created_at DESC
           LIMIT 12;`,
          [],
          platformEnv
        ),
        executeYugabyteSql(
          `SELECT h.*,
                  json_build_object('id', w.id, 'title', w.title, 'slug', w.slug, 'cover_id', w.cover_id) AS works
           FROM public.importer_work_health h
           LEFT JOIN public.works w ON w.id = h.work_id
           ORDER BY h.last_reconciled_at DESC NULLS LAST
           LIMIT 36;`,
          [],
          platformEnv
        ),
        executeYugabyteSql(
          `SELECT a.*,
                  json_build_object('id', m.id, 'username', m.username, 'display_name', m.display_name) AS actor
           FROM public.importer_staff_audit a
           LEFT JOIN public.members m ON m.id = a.actor_id
           ORDER BY a.created_at DESC
           LIMIT 10;`,
          [],
          platformEnv
        ),
        executeYugabyteSql(
          `SELECT id, work_id, chapter_number, chapter_sort_key, status, selected_source, available_sources, page_count, last_checked_at
           FROM public.importer_chapter_manifest
           ORDER BY chapter_sort_key ASC
           LIMIT 40;`,
          [],
          platformEnv
        ),
        executeYugabyteSql(
          `SELECT m.*,
                  json_build_object('id', w.id, 'title', w.title, 'cover_id', w.cover_id) AS works
           FROM public.importer_chapter_mappings m
           LEFT JOIN public.works w ON w.id = m.work_id
           WHERE m.status = 'STAGED'
           ORDER BY m.chapter_sort_key ASC
           LIMIT 8;`,
          [],
          platformEnv
        ),
        executeYugabyteSql(
          `SELECT count(*)::int AS cnt FROM public.importer_chapter_mappings WHERE status = 'STAGED';`,
          [],
          platformEnv
        )
      ]);

      const data = {
        staffRequests: staffRequestsRes.rows || [],
        workHealthRaw: workHealthRes.rows || [],
        staffAudit: staffAuditRes.rows || [],
        chapterManifest: recentManifestRes.rows || [],
        stagedChapters: stagedRes.rows || [],
        stagedCount: stagedCountRes.rows[0]?.cnt || (stagedRes.rows || []).length,
      };
      cachedAuxMetadataEntry = { at: Date.now(), data };
      return data;
    } catch (err: any) {
      console.warn('[IMPORTER_AUX_YSQL_WARN]', err?.message || err);
      return {
        failed: true,
        staffRequests: [],
        workHealthRaw: [],
        staffAudit: [],
        chapterManifest: [],
        stagedChapters: [],
        stagedCount: 0
      };
    }
  })().finally(() => {
    if (inFlightAuxMetadataPromise === promise) {
      inFlightAuxMetadataPromise = null;
    }
  });

  inFlightAuxMetadataPromise = promise;
  return promise;
}


export function summarizeSourceHealth(rows: any[], nowMs = Date.now()) {
  const summary = {
    enabled: 0,
    healthy: 0,
    degraded: 0,
    rateLimited: 0,
    broken: 0,
    cooldown: 0,
    blocked: 0,
    unmeasured: 0,
    operational: 0,
    notEnabled: 0,
  };
  for (const row of rows) {
    if (row.enabled !== true) {
      summary.notEnabled += 1;
      continue;
    }
    summary.enabled += 1;
    summary[classifyEnabledSource(row, nowMs) as keyof typeof summary] += 1;
  }
  summary.operational = summary.healthy + summary.degraded;
  return summary;
}

export async function loadSnapshot(
  { locals, platform }: any,
  options?: { forceRefresh?: boolean },
) {
  const forceRefresh = Boolean(options?.forceRefresh);
  const isTestEnv =
    typeof process !== 'undefined' && (process.env?.VITEST === 'true' || process.env?.NODE_ENV === 'test');

  if (!isTestEnv && !forceRefresh) {
    const now = Date.now();
    if (cachedSnapshotEntry) {
      const ageMs = now - cachedSnapshotEntry.at;
      if (ageMs < SNAPSHOT_FRESH_TTL_MS) {
        return cachedSnapshotEntry.data;
      }
      if (ageMs < SNAPSHOT_STALE_TTL_MS) {
        if (!inFlightSnapshotPromise) {
          const detachedPlatform = platform ? { ...platform, env: detachYugabyteReadSession(platform?.env) } : platform;
          void buildSnapshot({ locals, platform: detachedPlatform }, false, isTestEnv).catch(() => {});
        }
        return cachedSnapshotEntry.data;
      }
    }
    if (inFlightSnapshotPromise) {
      return inFlightSnapshotPromise;
    }
  }

  return buildSnapshot({ locals, platform }, forceRefresh, isTestEnv);
}

async function buildSnapshot(
  { locals: _locals, platform }: any,
  forceRefresh = false,
  isTestEnv = false,
) {
  if (!isTestEnv && !forceRefresh && inFlightSnapshotPromise) {
    return inFlightSnapshotPromise;
  }

  const runSnapshot = async () => {
    const snapshotStartedAt = performance.now();
    const queryTimings: Record<string, number> = {};
    const profileEnabled =
      platform?.env?.IMPORTER_SNAPSHOT_PROFILE === '1' ||
      (typeof process !== 'undefined' && process.env?.IMPORTER_SNAPSHOT_PROFILE === '1');

    const timed = async <T>(name: string, query: () => Promise<T>): Promise<T> => {
      if (!profileEnabled) return query();
      const startedAt = performance.now();
      try {
        return await query();
      } finally {
        queryTimings[name] = Math.round(performance.now() - startedAt);
      }
    };

    // Execute all YugabyteDB reads on a single pinned session (maxConcurrency = 1)
    // in parallel with bounded, cached Supabase operational metadata. Never invoke
    // legacy 215k-row `importer_queue` or `admin_importer_queue_counts` scans.
    const detachedEnv = detachYugabyteReadSession(platform?.env);
    const [ysqlBundle, auxMeta] = await Promise.all([
      withYugabyteReadSession(
        detachedEnv,
        async (sessionEnv) => {
          const sessionPlatform = platform ? { ...platform, env: sessionEnv } : { env: sessionEnv };
          const sqlFailures = new Set<string>();
          const safeSql = async (name: string, sql: string, params: unknown[] = []) => {
            try {
              const res = await timed(name, () => executeYugabyteSql(sql, params, sessionEnv));
              return res.rows || [];
            } catch (err: any) {
              sqlFailures.add(name);
              console.warn(`[IMPORTER_SNAPSHOT_SQL_WARN:${name}]`, err?.message || err);
              return [];
            }
          };

          const [
            canonicalPublication,
            heartbeatData,
            runningRows,
            retryRows,
            readyRows,
            blockedRows,
            sourcesRows,
            catalogWorksRows,
            pendingNewWorksRows,
            pendingNewWorksTotalRows,
            reltuplesRows,
            taskCountRows,
          ] = await Promise.all([
            timed('canonical_publications', () => loadCanonicalPublicationSnapshot(sessionPlatform)),
            timed('ysql_heartbeat', () => loadYsqlImporterHeartbeat(sessionPlatform)),
            // Uses importer_lite_tasks_recovery_idx (WHERE state IN ('RUNNING', 'RETRY_WAIT'))
            safeSql(
              'running_tasks',
              `SELECT id, task_type, work_id, work_key, chapter_key, priority, state, attempts,
                      next_run_at, lease_owner, lease_until, reason, payload, checkpoint, created_at, updated_at
               FROM public.importer_lite_tasks
               WHERE state = 'RUNNING'
               ORDER BY lease_until DESC NULLS LAST
               LIMIT 24`,
            ),
            safeSql(
              'retry_tasks',
              `SELECT id, task_type, work_id, work_key, chapter_key, priority, state, attempts,
                      next_run_at, lease_owner, lease_until, reason, payload, checkpoint, created_at, updated_at
               FROM public.importer_lite_tasks
               WHERE state = 'RETRY_WAIT' AND (reason IS NOT NULL OR attempts > 0) -- B-093: not the monitoring schedule
               ORDER BY lease_until ASC NULLS LAST, next_run_at ASC NULLS LAST
               LIMIT 20`,
            ),
            // Uses importer_lite_tasks_work_pending_chapter_order_idx
            safeSql(
              'ready_tasks',
              `SELECT id, task_type, work_id, work_key, chapter_key, priority, state, attempts,
                      next_run_at, lease_owner, lease_until, reason, payload, checkpoint, created_at, updated_at
               FROM public.importer_lite_tasks
               WHERE task_type IN ('IMPORT_CHAPTER', 'PUBLISH') AND state = 'READY'
               -- Same order the Importer claims in (repository.ts: priority ASC, next_run_at ASC). It used to be
               -- work_key ASC, which listed alphabetically first works, not the next to run. ~140 ms on PG18
               -- (top-12 sort over ~310k READY rows, index-only scan), behind the 20 s snapshot cache.
               ORDER BY priority ASC, next_run_at ASC, work_key ASC, id ASC
               LIMIT 12`,
            ),
            // Uses importer_lite_tasks_blocked_work_idx (WHERE state = 'BLOCKED')
            safeSql(
              'blocked_tasks',
              `SELECT id, task_type, work_id, work_key, chapter_key, priority, state, attempts,
                      next_run_at, lease_owner, lease_until, reason, payload, checkpoint, created_at, updated_at
               FROM public.importer_lite_tasks
               WHERE state = 'BLOCKED'
               ORDER BY work_id ASC, updated_at DESC
               LIMIT 36`,
            ),
            safeSql(
              'ysql_sources',
              `SELECT s.*,
                      s.cooldown_until AS source_cooldown_until,
                      h.consecutive_failures,
                      h.cooldown_until,
                      h.health AS health_state,
                      h.last_error AS health_last_error,
                      -- The lite table has no last_success_at (that column made this query fail on PG18 since 9a544dc);
                      -- recordSourceSuccess refreshes updated_at, so it is the last success only while HEALTHY.
                      CASE WHEN h.health = 'HEALTHY' THEN h.updated_at END AS health_last_success_at,
                      h.updated_at AS health_updated_at
               FROM public.importer_sources s
               LEFT JOIN public.importer_lite_source_health h ON h.source = s.id
               ORDER BY s.name ASC`,
            ),
            safeSql(
              'catalog_works',
              `SELECT id, title, slug, cover_id
               FROM public.works
               WHERE published = true
               ORDER BY updated_at DESC NULLS LAST
               LIMIT 32`,
            ),
            // Works discovered upstream and not yet admitted (CATALOG READY, no work_id), oldest first: the
            // order of importer_lite_new_work_catalog_ready_idx. Both queries are index-only (<1 ms on PG18).
            safeSql(
              'pending_new_works',
              `SELECT id, work_key, priority, created_at, payload->>'source' AS source, payload->>'sourceWorkId' AS source_work_id
               FROM public.importer_lite_tasks
               WHERE state = 'READY' AND task_type = 'CATALOG' AND work_id IS NULL AND monitoring = false
               ORDER BY created_at ASC, id ASC
               LIMIT 32`,
            ),
            safeSql(
              'pending_new_works_total',
              `SELECT count(*)::int AS total FROM public.importer_lite_tasks
               WHERE state = 'READY' AND task_type = 'CATALOG' AND work_id IS NULL AND monitoring = false`,
            ),
            safeSql(
              'reltuples_estimates',
              `SELECT relname, GREATEST(0, reltuples::bigint)::int AS est
               FROM pg_class
               WHERE relname IN ('importer_lite_tasks', 'chapters')`,
            ),
            // B-092: retry = tasks that failed (monitoring CATALOG tasks wait in RETRY_WAIT with no reason as their schedule:
            // 65,113 of the 67,956 in production). B-089: the counters used to be lengths of the LIMITed lists above (retries ≤ 20, failures from 36 rows
            // ordered by work): production had 67,956 RETRY_WAIT and 279 BLOCKED in 24 h. ~110 ms on PG18 (2026-12-04).
            safeSql(
              'task_counts',
              `SELECT count(*) FILTER (WHERE state = 'RETRY_WAIT' AND (reason IS NOT NULL OR attempts > 0))::int AS retry,
                      count(*) FILTER (WHERE state = 'BLOCKED')::int AS blocked,
                      count(*) FILTER (WHERE state = 'BLOCKED' AND updated_at > now() - interval '1 hour')::int AS blocked_1h,
                      count(*) FILTER (WHERE state = 'BLOCKED' AND updated_at > now() - interval '24 hours')::int AS blocked_24h
               FROM public.importer_lite_tasks
               WHERE state IN ('RETRY_WAIT', 'BLOCKED')
                 AND NOT (
                   task_type = 'IMPORT_CHAPTER'
                   AND work_id IS NOT NULL
                   AND chapter_key IS NOT NULL
                   AND EXISTS (
                     SELECT 1 FROM public.chapters c
                     WHERE c.work_id = importer_lite_tasks.work_id
                       AND c.canonical_chapter_key = importer_lite_tasks.chapter_key
                       AND c.published_at IS NOT NULL
                       AND EXISTS (SELECT 1 FROM public.pages p WHERE p.chapter_id = c.id)
                   )
                 )`,
            ),
          ]);

          const neededWorkIds = Array.from(
            new Set(
              [...runningRows, ...retryRows, ...readyRows, ...blockedRows]
                .map((r: any) => r.work_id || parseJsonSafe(r.payload).workId)
                .filter((id: any) => typeof id === 'string' && id.length >= 32),
            ),
          );

          let jobWorksRows: Array<Record<string, any>> = [];
          if (neededWorkIds.length > 0) {
            jobWorksRows = await safeSql(
              'job_works',
              `SELECT id, title, cover_id, slug
               FROM public.works
               WHERE id = ANY($1::uuid[])`,
              [neededWorkIds],
            );
          }

          return {
            canonicalPublication,
            heartbeatData,
            runningRows,
            retryRows,
            readyRows,
            blockedRows,
            sourcesRows,
            catalogWorksRows,
            pendingNewWorksRows,
            pendingNewWorksTotalRows,
            reltuplesRows,
            taskCountRows,
            jobWorksRows,
            sqlFailures,
          };
        },
        3,
      ),
      timed('aux_ysql_meta', () => loadAuxYsqlMetadata(detachedEnv, forceRefresh)),
    ]);

    const {
      canonicalPublication,
      heartbeatData,
      runningRows,
      retryRows,
      readyRows,
      blockedRows,
      sourcesRows,
      catalogWorksRows,
      pendingNewWorksRows,
      pendingNewWorksTotalRows,
      reltuplesRows,
      taskCountRows,
      jobWorksRows,
      sqlFailures,
    } = ysqlBundle;
    // null when the count query failed: the page then shows "indisponível" and unavailableParts names it
    const taskCounts = (taskCountRows as any[])?.[0] ?? null;

    const sourcesList = sourcesRows || [];
    const catalogWorks = catalogWorksRows || [];

    const bucketRows = canonicalPublication.bucketRows;
    const rateTelemetry = {
      ...calculatePublicationRateTelemetry(bucketRows),
      ...exactRates(canonicalPublication.exact),
      source: canonicalPublication.source,
    };

    const workerByTaskId = new Map<string, any>();
    for (const slot of heartbeatData?.workers || []) {
      if (slot?.taskId) {
        workerByTaskId.set(String(slot.taskId), slot);
      }
    }

    const importingJobs = runningRows.map((r: any) => mapLiteTaskRow(r, 'IMPORTING', workerByTaskId));
    const retryJobs = retryRows.map((r: any) => mapLiteTaskRow(r, 'RETRY', workerByTaskId));
    const pausedJobs: Array<Record<string, any>> = [];
    const queuedJobs = readyRows.map((r: any) => mapLiteTaskRow(r, 'QUEUED', workerByTaskId));
    const blockedMapped = blockedRows.map((r: any) => mapLiteTaskRow(r, 'FAILED', workerByTaskId));

    const worksMap: Record<string, any> = {};
    for (const w of catalogWorks) {
      if (w?.id) worksMap[w.id] = w;
    }
    for (const w of jobWorksRows) {
      if (w?.id) worksMap[w.id] = w;
    }

    const reltuplesMap = Object.fromEntries(
      (reltuplesRows || []).map((r: any) => [String(r.relname), Number(r.est || 0)]),
    );

    const activeWorkersCount = Number(
      heartbeatData?.chapterAdmission?.active ??
        (Array.isArray(heartbeatData?.workers)
          ? heartbeatData.workers.filter((w: any) => Boolean(w?.taskId)).length
          : importingJobs.length),
    );
    // B-086: a field the heartbeat does not report stays null (shown as "não reportado"), never a made-up 0/20/GREEN
    const reported = (v: unknown) => (v == null || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));
    const configuredConcurrency = reported(
      heartbeatData?.chapterAdmission?.capacity ??
        heartbeatData?.adaptiveAdmission?.effectiveCap ??
        heartbeatData?.capacity?.concurrency ??
        heartbeatData?.chapterWorkers,
    );
    const manualStopActive = Boolean(heartbeatData?.manualProtectiveStop?.active);

    const telemetry = heartbeatData
      ? {
          worker_id: heartbeatData.runtimeInstanceId || 'importer-r842',
          rss_mb: reported(heartbeatData.memoryPressure?.rssMiB ?? heartbeatData.liveness?.memoryMiB?.rss),
          heap_used_mb: reported(heartbeatData.memoryPressure?.heapUsedMiB ?? heartbeatData.liveness?.memoryMiB?.heapUsed),
          heap_total_mb: reported(heartbeatData.memoryPressure?.heapTotalMiB ?? heartbeatData.liveness?.memoryMiB?.heapTotal),
          array_buffers_mb: reported(heartbeatData.memoryPressure?.arrayBuffersMiB ?? heartbeatData.liveness?.memoryMiB?.arrayBuffers),
          event_loop_lag_ms: reported(heartbeatData.liveness?.eventLoopLagMs ?? heartbeatData.eventLoopLagMs),
          concurrency: configuredConcurrency,
          active_jobs: activeWorkersCount,
          cycle_action:
            heartbeatData.adaptiveAdmission?.action ??
            heartbeatData.adaptiveAdmission?.mode ??
            (manualStopActive ? 'MANUAL_STOP' : 'ALWAYS_ON'),
          cycle_reason: heartbeatData.adaptiveAdmission?.reason ?? heartbeatData.capacity?.pressureReason ?? null,
          protective_stop: manualStopActive,
          protective_stop_reason: heartbeatData.manualProtectiveStop?.reason ?? null,
          // B-086: a heartbeat without observedAt used to get "now", so a dead worker always looked Online
          created_at: heartbeatData.observedAt || null,
        }
      : null;

    const adaptiveCapacity = {
      concurrency: heartbeatData?.capacity?.concurrency ?? configuredConcurrency,
      maxConcurrency:
        heartbeatData?.capacity?.maxConcurrency ??
        heartbeatData?.chapterWorkers ??
        configuredConcurrency,
      state:
        heartbeatData?.capacity?.state ??
        heartbeatData?.adaptiveAdmission?.state ??
        (manualStopActive ? 'MANUAL_STOP' : null),
      pressureScore: reported(heartbeatData?.capacity?.pressureScore ?? heartbeatData?.adaptiveAdmission?.pressureScore),
      siteHealth: heartbeatData?.capacity?.siteHealth ?? heartbeatData?.site?.status ?? null,
      reason: heartbeatData?.capacity?.pressureReason ?? heartbeatData?.adaptiveAdmission?.reason ?? telemetry?.cycle_reason ?? null,
      noProgressReason: heartbeatData?.noProgressReason ?? null,
      manualStopActive,
      // B-087: the production heartbeat has no 'capacity'; then these are the Importer's code defaults (core/concurrency.js)
      thresholdsReported: heartbeatData?.capacity?.targetFloor != null,
      targetFloor: heartbeatData?.capacity?.targetFloor ?? 5,
      optimalLow: heartbeatData?.capacity?.optimalLow ?? 7,
      optimalHigh: heartbeatData?.capacity?.optimalHigh ?? 9,
      preferredHigh: heartbeatData?.capacity?.preferredHigh ?? 10,
      ceiling: heartbeatData?.capacity?.ceiling ?? 12,
      limitingFactor:
        heartbeatData?.capacity?.limitingFactor ??
        heartbeatData?.throughput?.limitingFactor ??
        null,
      throughputStatus:
        heartbeatData?.capacity?.throughputStatus ??
        heartbeatData?.throughput?.status ??
        null,
      autoEmergencyPause: heartbeatData?.autoEmergencyPause ?? null,
    };

    const pipelineCapacity = heartbeatData?.pipelineCapacity ?? null;
    const eligibleBacklog = Number(
      heartbeatData?.eligibleJobs ??
        heartbeatData?.pipelineCapacity?.eligibleBacklog ??
        reltuplesMap.importer_lite_tasks ??
        queuedJobs.length,
    );

    const staffRequests = (auxMeta.staffRequests || []).filter((r: any) => r.status !== 'CANCELLED');
    const activePrioritiesCount = staffRequests.filter(
      (r: any) =>
        r.status === 'QUEUED' ||
        r.status === 'IMPORTING' ||
        r.status === 'RETRYING' ||
        r.status === 'BLOCKED',
    ).length;
    const activeFocus =
      staffRequests.find(
        (r: any) =>
          r.status === 'QUEUED' ||
          r.status === 'IMPORTING' ||
          r.status === 'RETRYING' ||
          r.status === 'BLOCKED',
      ) || null;

    let activeFocusStats: PriorityProgressStats | null = null;

    let activeFocusFailure: {
      lastError: string | null;
      source: string | null;
      chapterNumber: string | number | null;
      updatedAt: string | null;
      attempts: number;
    } | null = null;

    if (activeFocus) {
      const focusWorkId = activeFocus.work_id;
      const currentFocusJob =
        importingJobs.find((j) => j.payload?.workId === focusWorkId) || null;
      const failedFocusJob =
        [...retryJobs, ...blockedMapped].find((j) => j.payload?.workId === focusWorkId) || null;

      let catalogPublished = 0;
      let publishedSinceRequest = 0;
      let taskPending = 0;
      let taskRunning = 0;
      let taskRetryWait = 0;
      let taskBlocked = 0;
      let runningChapter: string | null = formatReadableChapterLabel(currentFocusJob?.chapter_sort_key);
      let taskErrorRow: any = null;

      try {
        const [pubRes, tasksRes] = await Promise.all([
          executeYugabyteSql(
            `SELECT
               COUNT(*)::int AS total_cnt,
               COUNT(*) FILTER (WHERE published_at >= $2::timestamptz)::int AS since_req_cnt
             FROM public.chapters
             WHERE work_id = $1::uuid AND published_at IS NOT NULL`,
            [focusWorkId, activeFocus.created_at],
            platform?.env,
          ),
          executeYugabyteSql(
            `SELECT
               COUNT(*) FILTER (WHERE t.state IN ('READY', 'RUNNING', 'RETRY_WAIT') AND NOT t.monitoring
                                  AND NOT (t.payload ? 'metadataEnrichmentVersion')
                                  AND coalesce(t.reason, '') <> 'PAUSED_FOR_V7_CODE_AUDIT')::int AS pending,
               COUNT(*) FILTER (WHERE t.state = 'RUNNING')::int AS running,
               COUNT(*) FILTER (WHERE t.state = 'RETRY_WAIT' AND NOT t.monitoring
                                  AND NOT (t.payload ? 'metadataEnrichmentVersion')
                                  AND coalesce(t.reason, '') <> 'PAUSED_FOR_V7_CODE_AUDIT')::int AS retry_wait,
               COUNT(*) FILTER (WHERE t.state = 'BLOCKED')::int AS blocked,
               (array_agg(coalesce(nullif(t.payload->>'displayNumber', ''), split_part(t.chapter_key, '|', 4)) ORDER BY t.updated_at DESC)
                  FILTER (WHERE t.state = 'RUNNING'))[1] AS running_ch,
               (array_agg(json_build_object(
                  'reason', left(regexp_replace(t.reason, 'https?://\\S+', '<url>', 'g'), 180),
                  'source', coalesce(t.checkpoint->>'selectedSource', t.payload->>'source'),
                  'ch', coalesce(nullif(t.payload->>'displayNumber', ''), split_part(t.chapter_key, '|', 4)),
                  'updated_at', t.updated_at,
                  'attempts', t.attempts
                ) ORDER BY t.updated_at DESC)
                  FILTER (WHERE t.reason IS NOT NULL AND t.state IN ('RETRY_WAIT', 'BLOCKED')
                          AND coalesce(t.reason, '') <> 'PAUSED_FOR_V7_CODE_AUDIT'))[1] AS latest_err
             FROM public.importer_lite_tasks t
             WHERE t.work_id = $1::uuid`,
            [focusWorkId],
            platform?.env,
          ),
        ]);
        catalogPublished = Number(pubRes.rows?.[0]?.total_cnt || 0);
        publishedSinceRequest = Number(pubRes.rows?.[0]?.since_req_cnt || 0);
        const tr = tasksRes.rows?.[0];
        if (tr) {
          taskPending = Number(tr.pending || 0);
          taskRunning = Number(tr.running || 0);
          taskRetryWait = Number(tr.retry_wait || 0);
          taskBlocked = Number(tr.blocked || 0);
          if (tr.running_ch) runningChapter = formatReadableChapterLabel(String(tr.running_ch)) || runningChapter;
          if (tr.latest_err) taskErrorRow = tr.latest_err;
        }
      } catch {
        // Keep safe zeros on fallback
      }

      activeFocusStats = computePriorityProgress({
        catalogPublished,
        publishedSinceRequest,
        pending: Math.max(taskPending, currentFocusJob ? 1 : 0),
        running: taskRunning,
        retryWait: taskRetryWait,
        blocked: taskBlocked,
        currentChapter: runningChapter,
      });

      if (failedFocusJob || taskErrorRow) {
        activeFocusFailure = {
          lastError: failedFocusJob?.last_error ?? taskErrorRow?.reason ?? null,
          source: failedFocusJob?.source ?? taskErrorRow?.source ?? null,
          chapterNumber: formatReadableChapterLabel(failedFocusJob?.chapter_sort_key ?? taskErrorRow?.ch ?? null),
          updatedAt: failedFocusJob?.updated_at ?? taskErrorRow?.updated_at ?? null,
          attempts: Number(failedFocusJob?.attempts ?? taskErrorRow?.attempts ?? 1),
        };
      }
    }

    const blockedCountBySource: Record<string, number> = {};
    for (const b of blockedMapped) {
      if (b.source) {
        blockedCountBySource[b.source] = (blockedCountBySource[b.source] || 0) + 1;
      }
    }

    // config is Importer-internal (API/CDN endpoints, audit notes): never sent to the browser
    const sourcesWithBlockedCounts = sourcesList.map(({ config: _config, ...s }: any) => ({
      ...s,
      last_sync_at: s.health_last_success_at || s.last_sync_at || null,
      blockedJobsCount: blockedCountBySource[s.id] || 0,
    }));

    const operationalSources = sourcesWithBlockedCounts.filter(
      (s: any) => s.enabled === true && (s.status === 'ACTIVE' || s.status === 'DEGRADED'),
    );
    const upstreamBlockedSources = sourcesWithBlockedCounts.filter(
      (s: any) => s.status === 'UPSTREAM_BLOCKED',
    );
    const excludedByPolicySources = sourcesWithBlockedCounts.filter(
      (s: any) => s.status === 'EXCLUDED_BY_POLICY',
    );

    const providerBlockers = upstreamBlockedSources.map((s: any) => ({
      sourceId: s.id,
      sourceName: s.name,
      reason: s.blocked_reason || 'CLOUDFLARE_DATACENTER_BLOCK',
      message:
        (s.blocked_details as any)?.message ||
        'Fonte bloqueada; diagnóstico detalhado indisponível.',
      affectedJobsCount: s.blockedJobsCount,
      localStatus: (s.blocked_details as any)?.local_status ?? null,
      remoteStatus: (s.blocked_details as any)?.discloud_status ?? null,
    }));

    const nowMs = Date.now();
    const cooldownSources = sourcesWithBlockedCounts.filter(
      (s: any) => s.enabled === true && classifyEnabledSource(s, nowMs) === 'cooldown',
    );
    const completedTotal = Number(
      heartbeatData?.ysqlTelemetry?.completedChapters ??
        reltuplesMap.chapters ??
        0,
    );

    const workHealthRaw = auxMeta.workHealthRaw || [];
    const snapshotDurationMs = Math.round(performance.now() - snapshotStartedAt);
    if (profileEnabled) {
      console.info(
        '[IMPORTER_SNAPSHOT_PROFILE]',
        JSON.stringify({
          durationMs: snapshotDurationMs,
          queries: queryTimings,
        }),
      );
    }

    return {
      snapshotMeta: {
        generatedAt: new Date().toISOString(),
        durationMs: snapshotDurationMs,
      },
      telemetry,
      rateTelemetry,
      rateBuckets: bucketRows,
      adaptiveCapacity,
      pipelineCapacity,
      eligibleBacklog,
      activeFocus: activeFocus
        ? { ...activeFocus, stats: activeFocusStats, failure: activeFocusFailure }
        : null,
      counts: {
        queued: eligibleBacklog,
        importing: Math.max(activeWorkersCount, importingJobs.length),
        retry: taskCounts ? Number(taskCounts.retry) : null,
        paused: pausedJobs.length,
        cancelled: 0,
        blockedByUpstream: blockedMapped.length,
        staged: auxMeta.stagedCount || 0,
        completed: completedTotal,
        // B-087: total since ever (not the active window); pg_class reltuples is an estimate, the heartbeat count is exact
        completedEstimated: heartbeatData?.ysqlTelemetry?.completedChapters == null,
        failed: taskCounts ? Number(taskCounts.blocked) : null,
        failed1h: taskCounts ? Number(taskCounts.blocked_1h) : null,
        failed24h: taskCounts ? Number(taskCounts.blocked_24h) : null,
      },
      providerBlockers,
      blockedCountBySource,
      sources: operationalSources,
      operationalSources,
      upstreamBlockedSources,
      excludedByPolicySources,
      activeSourcesCount: operationalSources.filter((s: any) => s.status === 'ACTIVE').length,
      operationalSourcesCount: operationalSources.length,
      upstreamBlockedSourcesCount: upstreamBlockedSources.length,
      excludedByPolicySourcesCount: excludedByPolicySources.length,
      totalSourcesCount: sourcesList.length,
      sourcesQueryFailed: sqlFailures.has('ysql_sources'),
      // B-005: every part that could not be read, so the page never presents a failure as a real zero.
      unavailableParts: [
        ...sqlFailures,
        ...(canonicalPublication?.source === 'UNAVAILABLE' ? ['cap_min'] : []),
        ...(heartbeatData ? [] : ['heartbeat']),
        ...((auxMeta as any)?.failed ? ['staff_aux'] : []),
      ],
      sourceHealthSummary: summarizeSourceHealth(sourcesList, nowMs),
      cooldownSources,
      recentFailures: blockedMapped.slice(0, 6),
      recentAudit: auxMeta.staffAudit || [],
      importingJobs: importingJobs.map((j: any) => ({
        ...j,
        work: j.payload?.workId ? worksMap[j.payload.workId] || null : null,
      })),
      retryJobs: retryJobs.map((j: any) => ({
        ...j,
        work: j.payload?.workId ? worksMap[j.payload.workId] || null : null,
      })),
      pausedJobs,
      activeJobs: [...importingJobs, ...retryJobs].map((j: any) => ({
        ...j,
        work: j.payload?.workId ? worksMap[j.payload.workId] || null : null,
      })),
      staffRequests,
      activePrioritiesCount,
      queuedJobs: queuedJobs.map((j: any) => ({
        ...j,
        work: j.payload?.workId ? worksMap[j.payload.workId] || null : null,
      })),
      stagedChapters: auxMeta.stagedChapters || [],
      catalogWorks,
      pendingNewWorks: pendingNewWorksRows || [],
      pendingNewWorksTotal: pendingNewWorksTotalRows?.[0]?.total ?? null,
      workHealth: workHealthRaw.map((h: any) => ({
        ...h,
        work: h.works,
        gapCount: Array.isArray(h.gaps) ? h.gaps.length : 0,
        unresolvedGapCount: Array.isArray(h.unresolved_gaps) ? h.unresolved_gaps.length : 0,
        gaps: Array.isArray(h.gaps) ? h.gaps.slice(0, 8) : [],
        unresolved_gaps: Array.isArray(h.unresolved_gaps) ? h.unresolved_gaps.slice(0, 3) : [],
      })),
      chapterManifest: auxMeta.chapterManifest || [],
      healthMetrics: {
        healthyCount: workHealthRaw.filter((h: any) => h.health_status === 'HEALTHY').length,
        incompleteCount: workHealthRaw.filter((h: any) => h.health_status === 'INCOMPLETE').length,
        reconcilingCount: workHealthRaw.filter((h: any) => h.health_status === 'RECONCILING').length,
        unverifiedCount: workHealthRaw.filter((h: any) => h.health_status === 'UNVERIFIED').length,
        totalGaps: workHealthRaw.reduce(
          (acc: number, h: any) => acc + (Array.isArray(h.gaps) ? h.gaps.length : 0),
          0,
        ),
        totalUnresolvedGaps: workHealthRaw.reduce(
          (acc: number, h: any) => acc + (Array.isArray(h.unresolved_gaps) ? h.unresolved_gaps.length : 0),
          0,
        ),
        totalKnownChapters: workHealthRaw.reduce(
          (acc: number, h: any) => acc + (h.total_known_chapters || 0),
          0,
        ),
        totalImportedChapters: workHealthRaw.reduce(
          (acc: number, h: any) => acc + (h.total_imported_chapters || 0),
          0,
        ),
      },
    };
  };

  if (isTestEnv) {
    return runSnapshot();
  }

  const flight = runSnapshot()
    .then((data) => {
      const prevUnavailable = cachedSnapshotEntry?.data?.unavailableParts?.length ?? 0;
      const nextUnavailable = data.unavailableParts?.length ?? 0;
      if (
        nextUnavailable >= 4
        && cachedSnapshotEntry
        && prevUnavailable === 0
        && Date.now() - cachedSnapshotEntry.at < 300_000
      ) {
        return cachedSnapshotEntry.data;
      }
      if (nextUnavailable === 0 || !cachedSnapshotEntry || nextUnavailable <= prevUnavailable) {
        cachedSnapshotEntry = { at: Date.now(), data };
      }
      return data;
    })
    .finally(() => {
      if (inFlightSnapshotPromise === flight) {
        inFlightSnapshotPromise = null;
      }
    });
  inFlightSnapshotPromise = flight;
  return flight;
}
