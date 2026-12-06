import { executeYugabyteSql, withYugabyteTransaction } from '$lib/server/yugabyte';
import { invalidateImporterSnapshotCache } from '$lib/server/importer-snapshot';

export interface RecoveryRunScope {
  source?: string | null;
  workId?: string | null;
  pattern?: string | null;
  estado?: string | null;
  tipo?: string | null;
}

export interface RecoveryRunRecord {
  id: string;
  trigger_type: string;
  scope: RecoveryRunScope;
  requested_by: string | null;
  status: 'PENDING' | 'RUNNING' | 'DISPATCHED' | 'COMPLETED' | 'FAILED';
  analyzed_count: number;
  eligible_count: number;
  dispatched_count: number;
  closed_resolved_count: number;
  orphans_requeued_count: number;
  cross_source_queued_count: number;
  human_review_count: number;
  external_blocked_count: number;
  completed_recovered_count: number;
  in_processing_count: number;
  tracked_task_ids: string[];
  summary: Record<string, unknown>;
  error: string | null;
  created_at: string;
  started_at: string | null;
  dispatched_at: string | null;
  finished_at: string | null;
  updated_at: string;
}

const DISPATCH_BATCH_LIMIT = 200;
const CROSS_SOURCE_LIMIT = 20;
const ORPHAN_LIMIT = 150;

const RECOVERABLE_PATTERNS = [
  'UPLOAD_OUTCOME_UNKNOWN%',
  'LEASE_EXPIRED%',
  'ALL_ROUTES_UNHEALTHY%',
  'SOURCE_NOT_READY%',
  'MAX_ATTEMPTS_EXHAUSTED%',
  'CHAPTER_MANIFEST_TIMEOUT%',
  'CATALOG_SOURCE_TIMEOUT%',
  'fetch failed%',
  'The operation was aborted due to timeout%',
  'MANHASTRO_INVALID_CHAPTER_RESPONSE%',
  'Imagens animadas%',
  'UNSUPPORTED_ANIMATED_MEDIA%',
  'PAGE_HTTP_403%',
  'INVALID_PAGE_MANIFEST%',
  'PAGE_HTTP_404%',
];

const RESOLVED_CHAPTER_EXISTS_SQL = `(
  t.task_type = 'IMPORT_CHAPTER'
  AND t.work_id IS NOT NULL
  AND t.chapter_key IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM public.chapters c
    WHERE c.work_id = t.work_id
      AND c.canonical_chapter_key = t.chapter_key
      AND c.published_at IS NOT NULL
      AND EXISTS (SELECT 1 FROM public.pages p WHERE p.chapter_id = c.id)
  )
)`;

/** Returns latest recovery run with live progress counts against tracked tasks. */
export async function getLatestRecoveryRun(env: any): Promise<RecoveryRunRecord | null> {
  const { rows } = await executeYugabyteSql<any>(
    `SELECT r.*,
            COALESCE((
              SELECT count(*)::int
              FROM unnest(r.tracked_task_ids) AS tid
              JOIN public.importer_lite_tasks t ON t.id = tid
              WHERE t.state IN ('READY', 'RUNNING', 'RETRY_WAIT')
            ), 0) AS in_processing_count,
            COALESCE((
              SELECT count(*)::int
              FROM unnest(r.tracked_task_ids) AS tid
              JOIN public.importer_lite_tasks t ON t.id = tid
              WHERE t.state = 'DONE'
                AND (
                  t.task_type <> 'IMPORT_CHAPTER'
                  OR EXISTS (
                    SELECT 1 FROM public.chapters c
                    WHERE c.work_id = t.work_id
                      AND c.canonical_chapter_key = t.chapter_key
                      AND c.published_at IS NOT NULL
                      AND EXISTS (SELECT 1 FROM public.pages p WHERE p.chapter_id = c.id)
                  )
                )
            ), r.completed_recovered_count) AS live_completed_count
       FROM public.importer_recovery_runs r
      ORDER BY r.created_at DESC
      LIMIT 1;`,
    [],
    env,
  ).catch(() => ({ rows: [] as any[] }));

  const row = rows[0];
  if (!row) return null;

  const inProcessing = Number(row.in_processing_count || 0);
  const completedCount = Number(row.live_completed_count ?? row.completed_recovered_count ?? 0);
  const status =
    row.status === 'DISPATCHED' && (row.tracked_task_ids?.length || 0) > 0 && inProcessing === 0
      ? 'COMPLETED'
      : row.status;

  if (status === 'COMPLETED' && row.status === 'DISPATCHED') {
    await executeYugabyteSql(
      `UPDATE public.importer_recovery_runs
          SET status = 'COMPLETED',
              completed_recovered_count = $2,
              finished_at = COALESCE(finished_at, now()),
              updated_at = now()
        WHERE id = $1::uuid;`,
      [row.id, completedCount],
      env,
    ).catch(() => {});
  }

  return {
    ...row,
    status,
    completed_recovered_count: completedCount,
    in_processing_count: inProcessing,
  };
}

export async function triggerRecoveryRun(
  env: any,
  input: {
    triggerType: 'MANUAL_GLOBAL' | 'MANUAL_CONTEXTUAL';
    scope?: RecoveryRunScope;
    actorId: string;
  },
): Promise<{ alreadyRunning: boolean; run: RecoveryRunRecord }> {
  const scope = input.scope || {};
  const triggerType = input.triggerType;

  // Enforce atomic concurrency lock for global manual trigger (also guarded by DB unique index)
  if (triggerType === 'MANUAL_GLOBAL') {
    const active = await executeYugabyteSql<{ id: string }>(
      `SELECT id::text AS id FROM public.importer_recovery_runs
        WHERE trigger_type = 'MANUAL_GLOBAL'
          AND (
            status IN ('PENDING', 'RUNNING')
            OR (
              status = 'DISPATCHED'
              AND dispatched_at > now() - interval '60 seconds'
              AND EXISTS (
                SELECT 1
                FROM unnest(tracked_task_ids) AS tid
                JOIN public.importer_lite_tasks t ON t.id = tid
                WHERE t.state IN ('READY', 'RUNNING', 'RETRY_WAIT')
              )
            )
          )
        ORDER BY created_at DESC LIMIT 1;`,
      [],
      env,
    );
    if (active.rows[0]?.id) {
      const latest = await getLatestRecoveryRun(env);
      if (latest) return { alreadyRunning: true, run: latest };
    }
  }

  const touchedWorkKeys = new Set<string>();
  let runId = '';
  try {
    const created = await executeYugabyteSql<{ id: string }>(
      `INSERT INTO public.importer_recovery_runs (trigger_type, scope, requested_by, status, started_at)
       VALUES ($1, $2::jsonb, $3::uuid, 'RUNNING', now())
       RETURNING id::text AS id;`,
      [triggerType, JSON.stringify(scope), input.actorId],
      env,
    );
    runId = created.rows[0]?.id || '';
  } catch (err: any) {
    if (err?.code === '23505') {
      const latest = await getLatestRecoveryRun(env);
      if (latest) return { alreadyRunning: true, run: latest };
    }
    throw err;
  }

  try {
    const stats = await withYugabyteTransaction(env, async (client) => {
      const scopeSource = scope.source?.trim() || null;
      const scopeWorkId = scope.workId?.trim() || null;
      const scopeEstado = scope.estado?.trim() || null;
      const scopePattern = scope.pattern?.trim() || null;

      // 1) Analyze active scope count + genuinely external/human counts
      const diag = await client.query<{
        analyzed: number;
        human_review: number;
        external_blocked: number;
      }>(
        `WITH scoped AS (
           SELECT t.id, t.state, t.reason
           FROM public.importer_lite_tasks t
           WHERE (t.state = 'BLOCKED' OR (t.state = 'RETRY_WAIT' AND (t.reason IS NOT NULL OR t.attempts > 0)))
             AND NOT ${RESOLVED_CHAPTER_EXISTS_SQL}
             AND ($1::text IS NULL OR coalesce(t.payload->>'source', t.checkpoint->>'rateLimitedSource', t.checkpoint->>'lastFailedSource', t.checkpoint->>'selectedSource') = $1)
             AND ($2::uuid IS NULL OR t.work_id = $2::uuid)
             AND ($3::text IS NULL OR t.state = $3)
             AND ($4::text IS NULL OR left(regexp_replace(regexp_replace(coalesce(t.reason, '(sem motivo)'), 'https?://\\S+', '<url>', 'g'), '\\d+', 'N', 'g'), 90) = $4)
         )
         SELECT count(*)::int AS analyzed,
                count(*) FILTER (WHERE coalesce(reason,'') ~* 'Conflict or low confidence|CHAPTER_NUMBER_COLLISION|CHAPTER_DISPLAY_NUMBER|METADATA_SOURCE_MAPPING_CONFLICT|CHAPTER_OWNED_BY_OTHER_ORIGIN')::int AS human_review,
                count(*) FILTER (WHERE coalesce(reason,'') ~* 'CLIENT_SIDE_ANTI_SCRAPE_BLOCKED|WORK_PROSE_NOVEL|CHAPTER_CONTENT_INVALID_PLACEHOLDER|LICENSED|WORK_PRESENTATION_INCOMPLETE|INVALID_EDITORIAL_TITLE')::int AS external_blocked
         FROM scoped;`,
        [scopeSource, scopeWorkId, scopeEstado, scopePattern],
      );

      // 2) Close genuinely already-published resolved tasks
      const closed = await client.query<{ work_key: string }>(
        `WITH resolved AS (
           SELECT t.id, t.work_key
           FROM public.importer_lite_tasks t
           WHERE t.task_type = 'IMPORT_CHAPTER'
             AND t.state IN ('BLOCKED', 'RETRY_WAIT')
             AND ${RESOLVED_CHAPTER_EXISTS_SQL}
             AND ($1::text IS NULL OR coalesce(t.payload->>'source', t.checkpoint->>'rateLimitedSource', t.checkpoint->>'lastFailedSource', t.checkpoint->>'selectedSource') = $1)
             AND ($2::uuid IS NULL OR t.work_id = $2::uuid)
           LIMIT 500
           FOR UPDATE OF t SKIP LOCKED
         )
         UPDATE public.importer_lite_tasks t
            SET state = 'DONE',
                reason = NULL,
                lease_owner = NULL,
                lease_until = NULL,
                checkpoint = t.checkpoint || '{"autoClosedResolved":true}'::jsonb,
                updated_at = now()
           FROM resolved
          WHERE t.id = resolved.id
         RETURNING resolved.work_key;`,
        [scopeSource, scopeWorkId],
      );
      for (const r of closed.rows) touchedWorkKeys.add(r.work_key);

      // 3) Re-queue eligible BLOCKED/RETRY_WAIT tasks whose routes/sources are healthy or have alternatives
      // Respects cooldowns (source_waiting_until <= now()), skips human/external locks, staggers next_run_at
      const eligible = await client.query<{ id: string; work_key: string }>(
        `WITH picked_raw AS MATERIALIZED (
           SELECT t.id, t.work_key, COALESCE((t.checkpoint->>'autoRecoveryRounds')::int, 0) AS prev_rounds
           FROM public.importer_lite_tasks t
           LEFT JOIN public.importer_sources s ON s.id = coalesce(t.payload->>'source', t.checkpoint->>'rateLimitedSource', t.checkpoint->>'lastFailedSource', t.checkpoint->>'selectedSource')
           LEFT JOIN public.importer_lite_source_health h ON h.source = s.id
           WHERE (t.state = 'BLOCKED' OR (t.state = 'RETRY_WAIT' AND (t.reason IS NOT NULL OR t.attempts > 0)))
             AND t.monitoring = false
             AND NOT ${RESOLVED_CHAPTER_EXISTS_SQL}
             AND ($1::text IS NULL OR coalesce(t.payload->>'source', t.checkpoint->>'rateLimitedSource', t.checkpoint->>'lastFailedSource', t.checkpoint->>'selectedSource') = $1)
             AND ($2::uuid IS NULL OR t.work_id = $2::uuid)
             AND ($3::text IS NULL OR t.state = $3)
             AND ($4::text IS NULL OR left(regexp_replace(regexp_replace(coalesce(t.reason, '(sem motivo)'), 'https?://\\S+', '<url>', 'g'), '\\d+', 'N', 'g'), 90) = $4)
             AND coalesce(t.reason, '') NOT LIKE 'CHAPTER_OWNED_BY_OTHER_ORIGIN%'
             AND coalesce(t.reason, '') NOT LIKE 'CHAPTER_DISPLAY_NUMBER%'
             AND coalesce(t.reason, '') NOT LIKE 'CHAPTER_NUMBER_COLLISION%'
             AND coalesce(t.reason, '') NOT LIKE 'Conflict or low confidence%'
             AND coalesce(t.reason, '') NOT LIKE 'WORK_PROSE_NOVEL%'
             AND coalesce(t.reason, '') NOT LIKE 'CHAPTER_CONTENT_INVALID_PLACEHOLDER%'
             AND coalesce(t.reason, '') NOT LIKE '%LICENSED%'
             AND (coalesce(t.reason, '') LIKE ANY($5::text[]) OR t.state = 'BLOCKED')
             AND coalesce(greatest(s.cooldown_until, h.cooldown_until), now() - interval '1 second') <= now()
             AND NOT (t.state = 'RETRY_WAIT' AND t.next_run_at <= now())
             AND (
               t.task_type <> 'IMPORT_CHAPTER'
               OR NOT EXISTS (SELECT 1 FROM public.importer_lite_chapter_sources cs0 WHERE cs0.work_id = t.work_id AND cs0.canonical_chapter_key = t.chapter_key)
               OR EXISTS (
                 SELECT 1 FROM public.importer_lite_chapter_sources cs
                 JOIN public.importer_sources src ON src.id = cs.source
                 LEFT JOIN public.importer_lite_source_health sh ON sh.source = cs.source
                 WHERE cs.work_id = t.work_id AND cs.canonical_chapter_key = t.chapter_key
                   AND cs.confirmed = true AND coalesce(cs.has_chapter, true) = true
                   AND src.enabled = true AND coalesce(src.status, 'ACTIVE') <> 'DISABLED'
                   AND coalesce(src.chapter_ingestion_enabled, true) = true
                   AND coalesce(sh.health, 'HEALTHY') NOT IN ('BROKEN', 'DISABLED')
                   AND (src.cooldown_until IS NULL OR src.cooldown_until <= now())
                   AND (sh.cooldown_until IS NULL OR sh.cooldown_until <= now())
               )
             )
           ORDER BY t.priority ASC, t.updated_at ASC
           LIMIT $6
           FOR UPDATE OF t SKIP LOCKED
         ),
         numbered AS (
           SELECT id, work_key, prev_rounds, row_number() OVER () AS rn FROM picked_raw
         ),
         cleaned AS (
           DELETE FROM public.importer_lite_uploads u
           USING numbered n
           WHERE u.task_id = n.id
             AND u.state IN ('UNKNOWN', 'INTENT', 'RETRYABLE')
             AND u.updated_at < now() - interval '5 minutes'
             AND NOT EXISTS (SELECT 1 FROM public.media m WHERE m.id = u.media_id)
         ),
         updated AS (
           UPDATE public.importer_lite_tasks t
              SET state = 'READY',
                  attempts = 0,
                  reason = NULL,
                  lease_owner = NULL,
                  lease_until = NULL,
                  priority = LEAST(t.priority, 2),
                  next_run_at = now() + (n.rn * interval '1 second'),
                  checkpoint = (t.checkpoint - 'selectedSource' - 'sourceChapterId') || jsonb_build_object(
                    'manualRecoveryRunId', $7::text,
                    'autoRecoveryRounds', LEAST(n.prev_rounds + 1, 2)
                  ),
                  updated_at = now()
             FROM numbered n
            WHERE t.id = n.id
           RETURNING t.id::text AS id, t.work_key
         )
         SELECT id, work_key FROM updated;`,
        [scopeSource, scopeWorkId, scopeEstado, scopePattern, RECOVERABLE_PATTERNS, DISPATCH_BATCH_LIMIT, runId],
      );
      for (const r of eligible.rows) touchedWorkKeys.add(r.work_key);

      // 4) Re-queue empty IMPORTER orphan drafts (only origin='IMPORTER', never MANUAL/SCAN)
      const orphans = await client.query<{ id: string; work_key: string }>(
        `WITH orphan_drafts AS (
           SELECT c.work_id, c.canonical_chapter_key,
                  min(c.display_number) AS display_number, min(c.chapter_order_key) AS order_key,
                  min(c.chapter_kind) AS chapter_kind, min(c.edition) AS edition,
                  min(c.language) AS language, min(c.title) AS title
           FROM public.chapters c
           WHERE c.origin = 'IMPORTER'
             AND c.published_at IS NULL
             AND c.canonical_chapter_key IS NOT NULL
             AND ($1::uuid IS NULL OR c.work_id = $1::uuid)
             AND NOT EXISTS (SELECT 1 FROM public.pages p WHERE p.chapter_id = c.id)
             AND EXISTS (
               SELECT 1 FROM public.importer_lite_chapter_sources cs
               JOIN public.importer_sources src ON src.id = cs.source
               LEFT JOIN public.importer_lite_source_health h ON h.source = cs.source
               WHERE cs.work_id = c.work_id AND cs.canonical_chapter_key = c.canonical_chapter_key
                 AND cs.confirmed = true AND coalesce(cs.has_chapter, true) = true
                 AND src.enabled = true AND coalesce(src.status, 'ACTIVE') <> 'DISABLED'
                 AND coalesce(src.chapter_ingestion_enabled, true) = true
                 AND coalesce(h.health, 'HEALTHY') NOT IN ('BROKEN', 'DISABLED')
                 AND (h.cooldown_until IS NULL OR h.cooldown_until <= now())
             )
             AND NOT EXISTS (
               SELECT 1 FROM public.importer_lite_tasks ot
               WHERE ot.work_id = c.work_id AND ot.chapter_key = c.canonical_chapter_key
                 AND ot.task_type = 'IMPORT_CHAPTER' AND ot.state IN ('READY', 'RUNNING', 'RETRY_WAIT')
             )
           GROUP BY c.work_id, c.canonical_chapter_key
           LIMIT $2
         ),
         inserted AS (
           INSERT INTO public.importer_lite_tasks (
             task_type, work_id, work_key, chapter_key, priority, base_priority, idempotency_key, payload, checkpoint
           )
           SELECT 'IMPORT_CHAPTER', od.work_id, 'work:' || od.work_id::text, od.canonical_chapter_key,
                  2, 2, 'lite:chapter:' || od.work_id::text || ':' || od.canonical_chapter_key,
                  jsonb_build_object(
                    'workId', od.work_id::text,
                    'displayNumber', coalesce(od.display_number, '0'),
                    'orderKey', coalesce(od.order_key, 'n|0|0000000000'),
                    'chapterKind', coalesce(od.chapter_kind, 'chapter'),
                    'edition', coalesce(od.edition, 'default'),
                    'language', coalesce(od.language, 'pt-BR'),
                    'chapterTitle', coalesce(od.title, ''),
                    'orphanRecovery', true
                  ),
                  jsonb_build_object('manualRecoveryRunId', $3::text, 'orphanRequeued', true)
           FROM orphan_drafts od
           ON CONFLICT (idempotency_key) DO NOTHING
           RETURNING id::text AS id, work_key
         )
         SELECT id, work_key FROM inserted;`,
        [scopeWorkId, ORPHAN_LIMIT, runId],
      );
      for (const r of orphans.rows) touchedWorkKeys.add(r.work_key);

      // 5) Queue bounded cross-source discovery for single-source BLOCKED works
      const crossSource = await client.query<{ id: string; work_key: string }>(
        `WITH target_works AS (
           SELECT DISTINCT t.work_id
           FROM public.importer_lite_tasks t
           WHERE t.task_type = 'IMPORT_CHAPTER'
             AND t.state = 'BLOCKED'
             AND t.work_id IS NOT NULL
             AND ($1::uuid IS NULL OR t.work_id = $1::uuid)
             AND NOT EXISTS (
               SELECT 1 FROM public.importer_lite_tasks dt
               WHERE dt.idempotency_key = 'lite:metadata:cross-source:v7:' || t.work_id::text
                 AND dt.state IN ('READY', 'RUNNING', 'RETRY_WAIT')
             )
             AND (
               SELECT count(DISTINCT m.source) FROM public.importer_work_mappings m
               JOIN public.importer_sources s ON s.id = m.source
               WHERE m.work_id = t.work_id AND s.enabled = true AND coalesce(s.status, 'ACTIVE') <> 'DISABLED'
             ) < 2
           LIMIT $2
         ),
         queued AS (
           INSERT INTO public.importer_lite_tasks (
             task_type, work_id, work_key, priority, base_priority, idempotency_key, max_attempts, payload, checkpoint
           )
           SELECT 'CATALOG', tw.work_id, 'work:' || tw.work_id::text, 2, 2,
                  'lite:metadata:cross-source:v7:' || tw.work_id::text, 16,
                  jsonb_build_object('workId', tw.work_id::text, 'metadataEnrichment', true, 'metadataEnrichmentVersion', 7, 'metadataCrossSourceDiscovery', true),
                  jsonb_build_object('manualRecoveryRunId', $3::text)
           FROM target_works tw
           ON CONFLICT (idempotency_key) DO UPDATE
             SET state = 'READY', priority = LEAST(importer_lite_tasks.priority, 2), reason = NULL, next_run_at = now(), updated_at = now()
           WHERE importer_lite_tasks.state = 'DONE' AND importer_lite_tasks.updated_at < now() - interval '1 hour'
           RETURNING id::text AS id, work_key
         )
         SELECT id, work_key FROM queued;`,
        [scopeWorkId, CROSS_SOURCE_LIMIT, runId],
      );
      for (const r of crossSource.rows) touchedWorkKeys.add(r.work_key);

      const trackedIds = [...new Set([...eligible.rows.map((r) => r.id), ...orphans.rows.map((r) => r.id)])].slice(0, 500);
      const dispatchedCount = eligible.rows.length + orphans.rows.length;
      const d = diag.rows[0] || { analyzed: 0, human_review: 0, external_blocked: 0 };

      await client.query(
        `UPDATE public.importer_recovery_runs
            SET status = CASE WHEN $2::int > 0 THEN 'DISPATCHED' ELSE 'COMPLETED' END,
                analyzed_count = $3,
                eligible_count = $2,
                dispatched_count = $2,
                closed_resolved_count = $4,
                orphans_requeued_count = $5,
                cross_source_queued_count = $6,
                human_review_count = $7,
                external_blocked_count = $8,
                tracked_task_ids = $9::uuid[],
                dispatched_at = now(),
                finished_at = CASE WHEN $2::int = 0 THEN now() ELSE NULL END,
                updated_at = now()
          WHERE id = $1::uuid;`,
        [
          runId,
          dispatchedCount,
          Number(d.analyzed || 0),
          closed.rows.length,
          orphans.rows.length,
          crossSource.rows.length,
          Number(d.human_review || 0),
          Number(d.external_blocked || 0),
          trackedIds,
        ],
      );

      await client.query(
        `INSERT INTO public.audit_log (actor_id, action, target_id, metadata)
         VALUES ($1::uuid, 'importer_auto_recovery_run', $2::uuid, $3::jsonb);`,
        [
          input.actorId,
          runId,
          JSON.stringify({
            triggerType,
            scope,
            analyzed: Number(d.analyzed || 0),
            dispatched: dispatchedCount,
            closedResolved: closed.rows.length,
            orphansRequeued: orphans.rows.length,
            crossSourceQueued: crossSource.rows.length,
          }),
        ],
      );

      return { runId };
    });
    void stats;

    // Outside TX: refresh importer_lite_ready_works for every touched work
    if (touchedWorkKeys.size > 0) {
      await executeYugabyteSql(
        `SELECT public.importer_lite_refresh_ready_work(wk) FROM unnest($1::text[]) AS wk;`,
        [[...touchedWorkKeys]],
        env,
      ).catch(() => {});
    }
    invalidateImporterSnapshotCache();

    const run = (await getLatestRecoveryRun(env))!;
    return { alreadyRunning: false, run };
  } catch (err: any) {
    if (runId) {
      await executeYugabyteSql(
        `UPDATE public.importer_recovery_runs SET status = 'FAILED', error = $2, finished_at = now(), updated_at = now() WHERE id = $1::uuid;`,
        [runId, String(err?.message || 'RECOVERY_FAILED').slice(0, 400)],
        env,
      ).catch(() => {});
    }
    throw err;
  }
}
