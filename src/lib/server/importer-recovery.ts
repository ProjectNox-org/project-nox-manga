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
  continuous: boolean;
  batches_dispatched: number;
  executed_count: number;
  rescheduled_count: number;
  new_routes_discovered: number;
  temporary_external_count: number;
  next_evaluation_at: string | null;
  last_batch_at: string | null;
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
  retrying_count?: number;
  recurring_blocked_count?: number;
  remaining_eligible_count?: number;
  tracked_task_ids: string[];
  summary: Record<string, unknown>;
  error: string | null;
  created_at: string;
  started_at: string | null;
  dispatched_at: string | null;
  finished_at: string | null;
  updated_at: string;
}

const DISPATCH_BATCH_LIMIT = 300;
const CROSS_SOURCE_LIMIT = 40;
const ORPHAN_LIMIT = 200;

const RECOVERABLE_PATTERNS = [
  'UPLOAD_OUTCOME_UNKNOWN%',
  'LEASE_EXPIRED%',
  'ALL_ROUTES_UNHEALTHY%',
  'SOURCE_NOT_READY%',
  'SOURCE_MAINTENANCE_BLOCKED%',
  'MAX_ATTEMPTS_EXHAUSTED%',
  'CHAPTER_MANIFEST_TIMEOUT%',
  'CATALOG_SOURCE_TIMEOUT%',
  'CROSS_SOURCE%',
  'METADATA_SOURCE_UNAVAILABLE_AFTER_RECHECK%',
  'METADATA_SOURCE_PARSER_ERROR%',
  'CLIENT_SIDE_ANTI_SCRAPE_BLOCKED%',
  'NO_CONFIRMED_ROUTE%',
  'fetch failed%',
  'The operation was aborted due to timeout%',
  'MANHASTRO_INVALID_CHAPTER_RESPONSE%',
  'Imagens animadas%',
  'Cada página deve ter%',
  'Dimensões inválidas%',
  'Formato não permitido%',
  'UNSUPPORTED_ANIMATED_MEDIA%',
  'PAGE_NON_IMAGE_RESPONSE%',
  'PAGE_HTTP_403%',
  'PAGE_HTTP_404%',
  'PAGE_HTTP_429%',
  'PAGE_HTTP_5%',
  'INVALID_PAGE_MANIFEST%',
  'CATALOG_METADATA_PARSER_ERROR%',
  'WORK_PRESENTATION_INCOMPLETE%',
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

/** Returns latest recovery run with live progress counts against all run-tagged tasks. */
export async function getLatestRecoveryRun(env: any): Promise<RecoveryRunRecord | null> {
  const { rows } = await executeYugabyteSql<any>(
    `SELECT r.*,
            COALESCE((
              SELECT count(*)::int
              FROM public.importer_lite_tasks t
              WHERE (
                (t.checkpoint ? 'manualRecoveryRunId' AND t.checkpoint->>'manualRecoveryRunId' = r.id::text)
                OR t.id = ANY(r.tracked_task_ids)
              )
                AND t.state IN ('READY', 'RUNNING')
            ), 0) AS in_processing_count,
            COALESCE((
              SELECT count(*)::int
              FROM public.importer_lite_tasks t
              WHERE (
                (t.checkpoint ? 'manualRecoveryRunId' AND t.checkpoint->>'manualRecoveryRunId' = r.id::text)
                OR t.id = ANY(r.tracked_task_ids)
              )
                AND t.state = 'RETRY_WAIT'
            ), 0) AS retrying_count,
            COALESCE((
              SELECT count(*)::int
              FROM public.importer_lite_tasks t
              WHERE (
                (t.checkpoint ? 'manualRecoveryRunId' AND t.checkpoint->>'manualRecoveryRunId' = r.id::text)
                OR t.id = ANY(r.tracked_task_ids)
              )
                AND t.state = 'BLOCKED'
            ), 0) AS recurring_blocked_count,
            COALESCE((
              SELECT count(*)::int
              FROM public.importer_lite_tasks rem
              WHERE rem.state = 'BLOCKED'
                AND rem.monitoring = false
                AND COALESCE(rem.reason, '') NOT LIKE 'WORK_PROSE_NOVEL%'
                AND COALESCE(rem.reason, '') NOT LIKE 'CHAPTER_CONTENT_INVALID_PLACEHOLDER%'
                AND COALESCE(rem.reason, '') NOT LIKE '%LICENSED%'
                AND COALESCE(rem.reason, '') NOT LIKE 'Conflict or low confidence%'
                AND COALESCE(rem.reason, '') NOT LIKE 'AMBIGUOUS_CATALOG_MATCH%'
                AND COALESCE(rem.reason, '') NOT LIKE 'Marked as AMBIGUOUS%'
                AND COALESCE(rem.reason, '') NOT LIKE 'METADATA_ENRICHMENT_AMBIGUOUS%'
            ), 0) AS remaining_eligible_count,
            GREATEST(
              r.executed_count,
              COALESCE((
                SELECT count(*)::int
                FROM public.importer_lite_tasks t
                WHERE (
                  (t.checkpoint ? 'manualRecoveryRunId' AND t.checkpoint->>'manualRecoveryRunId' = r.id::text)
                  OR t.id = ANY(r.tracked_task_ids)
                )
                  AND (t.state IN ('DONE', 'BLOCKED') OR (t.state = 'RETRY_WAIT' AND t.attempts > 0))
              ), 0)
            ) AS live_executed_count,
            GREATEST(
              r.completed_recovered_count,
              COALESCE((
                SELECT count(*)::int
                FROM public.importer_lite_tasks t
                WHERE (
                  (t.checkpoint ? 'manualRecoveryRunId' AND t.checkpoint->>'manualRecoveryRunId' = r.id::text)
                  OR t.id = ANY(r.tracked_task_ids)
                )
                  AND t.state = 'DONE'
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
              ), 0)
            ) AS live_completed_count
       FROM public.importer_recovery_runs r
      ORDER BY r.created_at DESC
      LIMIT 1;`,
    [],
    env,
  ).catch(() => ({ rows: [] as any[] }));

  const row = rows[0];
  if (!row) return null;

  const inProcessing = Number(row.in_processing_count || 0);
  const retryingCount = Number(row.retrying_count || 0);
  const recurringBlockedCount = Number(row.recurring_blocked_count || 0);
  const completedCount = Number(row.live_completed_count ?? row.completed_recovered_count ?? 0);
  const executedCount = Number(row.live_executed_count ?? row.executed_count ?? 0);
  const hasActiveQueue = inProcessing + retryingCount > 0;
  const status =
    row.status === 'DISPATCHED' && (row.tracked_task_ids?.length || 0) > 0 && !hasActiveQueue
      ? 'COMPLETED'
      : row.status;

  if (status === 'COMPLETED' && row.status === 'DISPATCHED') {
    await executeYugabyteSql(
      `UPDATE public.importer_recovery_runs
          SET status = 'COMPLETED',
              completed_recovered_count = $2,
              executed_count = $3,
              finished_at = COALESCE(finished_at, now()),
              updated_at = now()
        WHERE id = $1::uuid;`,
      [row.id, completedCount, executedCount],
      env,
    ).catch(() => {});
  }

  return {
    ...row,
    status,
    executed_count: executedCount,
    completed_recovered_count: completedCount,
    in_processing_count: inProcessing,
    retrying_count: retryingCount,
    recurring_blocked_count: recurringBlockedCount,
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
  const isContinuous = triggerType === 'MANUAL_GLOBAL';
  try {
    const created = await executeYugabyteSql<{ id: string }>(
      `INSERT INTO public.importer_recovery_runs (trigger_type, scope, requested_by, status, continuous, started_at)
       VALUES ($1, $2::jsonb, $3::uuid, 'RUNNING', $4::boolean, now())
       RETURNING id::text AS id;`,
      [triggerType, JSON.stringify(scope), input.actorId, isContinuous],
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
      const scopeTipo = scope.tipo?.trim() || null;
      const tipoFilterSql = `($5::text IS NULL OR (
        CASE
          WHEN (t.checkpoint ? 'rateLimitedSource' OR t.reason ~* 'rate.?limit|too many|429|SOURCE_RATE_LIMITED') THEN 'limite'
          WHEN t.state = 'BLOCKED' THEN 'permanente'
          ELSE 'transitorio'
        END
      ) = $5)`;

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
             AND ${tipoFilterSql}
         )
         SELECT count(*)::int AS analyzed,
                count(*) FILTER (WHERE coalesce(reason,'') ~* 'Conflict or low confidence|AMBIGUOUS_CATALOG_MATCH|Marked as AMBIGUOUS|METADATA_ENRICHMENT_AMBIGUOUS|CHAPTER_DISPLAY_NUMBER|METADATA_SOURCE_MAPPING_CONFLICT|CHAPTER_OWNED_BY_OTHER_ORIGIN')::int AS human_review,
                count(*) FILTER (WHERE coalesce(reason,'') ~* 'WORK_PROSE_NOVEL|CHAPTER_CONTENT_INVALID_PLACEHOLDER|LICENSED|WORK_PRESENTATION_INCOMPLETE|INVALID_EDITORIAL_TITLE')::int AS external_blocked
         FROM scoped;`,
        [scopeSource, scopeWorkId, scopeEstado, scopePattern, scopeTipo],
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
             AND ($8::text IS NULL OR (
               CASE
                 WHEN (t.checkpoint ? 'rateLimitedSource' OR t.reason ~* 'rate.?limit|too many|429|SOURCE_RATE_LIMITED') THEN 'limite'
                 WHEN t.state = 'BLOCKED' THEN 'permanente'
                 ELSE 'transitorio'
               END
             ) = $8)
             AND coalesce(t.reason, '') NOT LIKE 'CHAPTER_OWNED_BY_OTHER_ORIGIN%'
             AND coalesce(t.reason, '') NOT LIKE 'CHAPTER_DISPLAY_NUMBER%'
             AND coalesce(t.reason, '') NOT LIKE 'Conflict or low confidence%'
             AND coalesce(t.reason, '') NOT LIKE 'Marked as AMBIGUOUS%'
             AND coalesce(t.reason, '') NOT LIKE 'METADATA_ENRICHMENT_AMBIGUOUS%'
             AND coalesce(t.reason, '') NOT LIKE 'AMBIGUOUS_CATALOG_MATCH%'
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
                  priority = CASE
                    WHEN t.work_id IS NOT NULL AND EXISTS (
                      SELECT 1 FROM public.importer_staff_requests sr
                      WHERE sr.work_id = t.work_id
                        AND sr.status IN ('QUEUED', 'IMPORTING', 'RETRYING', 'ACTIVE', 'BLOCKED')
                    ) THEN 1
                    ELSE 2
                  END,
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
        [scopeSource, scopeWorkId, scopeEstado, scopePattern, RECOVERABLE_PATTERNS, DISPATCH_BATCH_LIMIT, runId, scopeTipo],
      );
      for (const r of eligible.rows) touchedWorkKeys.add(r.work_key);

      // 4) Re-queue empty IMPORTER orphan drafts (strictly origin='IMPORTER', never MANUAL/SCAN)
      // Includes NO_TASK drafts whose works only have mappings (schedules CATALOG route sync).
      const orphans = await client.query<{ id: string; work_key: string }>(
        `WITH orphan_drafts AS (
           SELECT c.work_id, c.canonical_chapter_key,
                  min(c.display_number) AS display_number, min(c.chapter_order_key) AS order_key,
                  min(c.chapter_kind) AS chapter_kind, min(c.edition) AS edition,
                  min(c.language) AS language, min(c.title) AS title,
                  bool_or(EXISTS (
                    SELECT 1 FROM public.importer_lite_chapter_sources cs
                    JOIN public.importer_sources src ON src.id = cs.source
                    LEFT JOIN public.importer_lite_source_health h ON h.source = cs.source
                    WHERE cs.work_id = c.work_id AND cs.canonical_chapter_key = c.canonical_chapter_key
                      AND cs.confirmed = true AND coalesce(cs.has_chapter, true) = true
                      AND src.enabled = true AND coalesce(src.status, 'ACTIVE') <> 'DISABLED'
                      AND coalesce(src.chapter_ingestion_enabled, true) = true
                      AND coalesce(h.health, 'HEALTHY') NOT IN ('BROKEN', 'DISABLED')
                      AND (h.cooldown_until IS NULL OR h.cooldown_until <= now())
                  )) AS has_active_chapter_route
           FROM public.chapters c
           WHERE c.origin = 'IMPORTER'
             AND c.published_at IS NULL
             AND c.canonical_chapter_key IS NOT NULL
             AND ($1::uuid IS NULL OR c.work_id = $1::uuid)
             AND NOT EXISTS (SELECT 1 FROM public.pages p WHERE p.chapter_id = c.id)
             AND (
               EXISTS (
                 SELECT 1 FROM public.importer_lite_chapter_sources cs
                 JOIN public.importer_sources src ON src.id = cs.source
                 WHERE cs.work_id = c.work_id AND cs.canonical_chapter_key = c.canonical_chapter_key
                   AND src.enabled = true AND coalesce(src.status, 'ACTIVE') <> 'DISABLED'
               )
               OR EXISTS (
                 SELECT 1 FROM public.importer_work_mappings m
                 JOIN public.importer_sources src ON src.id = m.source
                 WHERE m.work_id = c.work_id AND m.work_id IS NOT NULL
                   AND src.enabled = true AND coalesce(src.status, 'ACTIVE') <> 'DISABLED'
               )
             )
             AND NOT EXISTS (
               SELECT 1 FROM public.importer_lite_tasks ot
               WHERE ot.work_id = c.work_id AND ot.chapter_key = c.canonical_chapter_key
                 AND ot.task_type = 'IMPORT_CHAPTER' AND ot.state IN ('READY', 'RUNNING', 'RETRY_WAIT')
             )
           GROUP BY c.work_id, c.canonical_chapter_key
           ORDER BY bool_or(EXISTS (
             SELECT 1 FROM public.importer_lite_chapter_sources cs
             WHERE cs.work_id = c.work_id AND cs.canonical_chapter_key = c.canonical_chapter_key
           )) DESC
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
           WHERE od.has_active_chapter_route = true
           ON CONFLICT (idempotency_key) DO NOTHING
           RETURNING id::text AS id, work_key
         ),
         catalog_resyncs AS (
           INSERT INTO public.importer_lite_tasks (
             task_type, work_id, work_key, priority, base_priority, idempotency_key, max_attempts, payload, checkpoint
           )
           SELECT DISTINCT ON (m.work_id, m.source)
                  'CATALOG', m.work_id, 'work:' || m.work_id::text, 2, 2,
                  'lite:catalog:' || m.source || ':' || m.source_work_id, 8,
                  jsonb_build_object('workId', m.work_id::text, 'source', m.source, 'sourceWorkId', m.source_work_id, 'orphanRouteSync', true),
                  jsonb_build_object('manualRecoveryRunId', $3::text, 'orphanRouteSync', true)
           FROM orphan_drafts od
           JOIN public.importer_work_mappings m ON m.work_id = od.work_id
           JOIN public.importer_sources src ON src.id = m.source
           LEFT JOIN public.importer_lite_source_health h ON h.source = m.source
           WHERE od.has_active_chapter_route = false
             AND src.enabled = true AND coalesce(src.status, 'ACTIVE') <> 'DISABLED'
             AND coalesce(h.health, 'HEALTHY') NOT IN ('BROKEN', 'DISABLED')
           ON CONFLICT (idempotency_key) DO UPDATE
             SET state = 'READY', priority = LEAST(importer_lite_tasks.priority, 2), reason = NULL, next_run_at = now(), updated_at = now()
           WHERE importer_lite_tasks.state IN ('DONE', 'BLOCKED')
             AND importer_lite_tasks.updated_at < now() - interval '30 minutes'
           RETURNING id::text AS id, work_key
         )
         SELECT id, work_key FROM inserted
         UNION ALL
         SELECT id, work_key FROM catalog_resyncs;`,
        [scopeWorkId, ORPHAN_LIMIT, runId],
      );
      for (const r of orphans.rows) touchedWorkKeys.add(r.work_key);

      // 5) Queue bounded cross-source discovery for BLOCKED works lacking an unfailed healthy route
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
                 AND (
                   dt.state IN ('READY', 'RUNNING', 'RETRY_WAIT')
                   OR (dt.state IN ('DONE', 'BLOCKED') AND dt.updated_at >= now() - interval '1 hour')
                 )
             )
             AND NOT EXISTS (
               SELECT 1 FROM public.importer_lite_chapter_sources cs
               JOIN public.importer_sources s ON s.id = cs.source
               LEFT JOIN public.importer_lite_source_health h ON h.source = cs.source
               WHERE cs.work_id = t.work_id
                 AND cs.canonical_chapter_key = t.chapter_key
                 AND cs.confirmed = true AND coalesce(cs.has_chapter, true) = true
                 AND s.enabled = true AND coalesce(s.status, 'ACTIVE') <> 'DISABLED'
                 AND coalesce(s.chapter_ingestion_enabled, true) = true
                 AND coalesce(h.health, 'HEALTHY') NOT IN ('BROKEN', 'DISABLED')
                 AND (s.cooldown_until IS NULL OR s.cooldown_until <= now())
                 AND (h.cooldown_until IS NULL OR h.cooldown_until <= now())
                 AND cs.source <> COALESCE(t.checkpoint->>'selectedSource', '')
                 AND NOT (cs.source = ANY(ARRAY(
                   SELECT jsonb_array_elements_text(
                     CASE WHEN jsonb_typeof(t.checkpoint->'failedSources') = 'array' THEN t.checkpoint->'failedSources' ELSE '[]'::jsonb END
                   )
                 )))
             )
           LIMIT $2
         ),
         queued AS (
           INSERT INTO public.importer_lite_tasks (
             task_type, work_id, work_key, priority, base_priority, idempotency_key, max_attempts, payload, checkpoint
           )
           SELECT 'CATALOG', tw.work_id, 'work:' || tw.work_id::text, 2, 2,
                  'lite:metadata:cross-source:v7:' || tw.work_id::text, 16,
                  jsonb_build_object('workId', tw.work_id::text, 'metadataEnrichment', true, 'metadataEnrichmentVersion', 7, 'metadataCrossSourceDiscovery', true, 'blockedWorkRecovery', true),
                  jsonb_build_object('manualRecoveryRunId', $3::text)
           FROM target_works tw
           ON CONFLICT (idempotency_key) DO UPDATE
             SET state = 'READY',
                 priority = LEAST(importer_lite_tasks.priority, 2),
                 attempts = 0,
                 reason = NULL,
                 next_run_at = now(),
                 payload = COALESCE(importer_lite_tasks.payload, '{}'::jsonb) || '{"blockedWorkRecovery":true}'::jsonb,
                 checkpoint = (COALESCE(importer_lite_tasks.checkpoint, '{}'::jsonb) - 'checkedSources') || jsonb_build_object('manualRecoveryRunId', $3::text),
                 updated_at = now()
           WHERE importer_lite_tasks.state IN ('DONE', 'BLOCKED') AND importer_lite_tasks.updated_at < now() - interval '1 hour'
           RETURNING id::text AS id, work_key
         )
         SELECT id, work_key FROM queued;`,
        [scopeWorkId, CROSS_SOURCE_LIMIT, runId],
      );
      for (const r of crossSource.rows) touchedWorkKeys.add(r.work_key);

      const trackedIds = [...new Set([...eligible.rows.map((r) => r.id), ...orphans.rows.map((r) => r.id)])].slice(0, 500);
      const dispatchedCount = eligible.rows.length + orphans.rows.length;
      const d = diag.rows[0] || { analyzed: 0, human_review: 0, external_blocked: 0 };

      const remainingEligible = Math.max(0, Number(d.analyzed || 0) - Number(d.human_review || 0) - Number(d.external_blocked || 0) - closed.rows.length);

      await client.query(
        `UPDATE public.importer_recovery_runs
            SET status = CASE
                  WHEN ($10::boolean AND $11::int > 0) THEN 'RUNNING'
                  WHEN $2::int > 0 THEN 'DISPATCHED'
                  ELSE 'COMPLETED'
                END,
                analyzed_count = $3,
                eligible_count = LEAST(GREATEST($2, $11), $3),
                dispatched_count = $2,
                batches_dispatched = CASE WHEN $2::int > 0 THEN 1 ELSE 0 END,
                new_routes_discovered = 0,
                temporary_external_count = $8,
                closed_resolved_count = $4,
                orphans_requeued_count = $5,
                cross_source_queued_count = $6,
                human_review_count = $7,
                external_blocked_count = $8,
                tracked_task_ids = $9::uuid[],
                dispatched_at = now(),
                last_batch_at = CASE WHEN $2::int > 0 THEN now() ELSE NULL END,
                finished_at = CASE WHEN ($2::int = 0 AND NOT ($10::boolean AND $11::int > 0)) THEN now() ELSE NULL END,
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
          isContinuous,
          remainingEligible,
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
