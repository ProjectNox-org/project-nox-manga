import { invalidateImporterSnapshotCache, loadSnapshot } from "$lib/server/importer-snapshot";
import { fail, error } from '@sveltejs/kit';
import { executePostgresSql, withPostgresTransaction } from '$lib/server/postgres';
import type { Actions, PageServerLoad } from './$types';
import { isSiteStaffRole } from '$lib/role-labels';
import { ERROR_TASK_SQL, PATTERN_SQL, RATE_LIMIT_SQL, UNSAFE_REASON_SQL, retryBlocker } from '$lib/importer-errors';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// M14 bulk retry cap: one click never releases more than this, so the sources are not hit by thousands of requests at once.
const RETRY_BATCH = 100;

// The Importer claims work through importer_lite_ready_works, which it rebuilds per work after changing a task
// (repository.ts refreshReadyWork). Run after the UPDATE commits: inside the same statement the function would
// still see the old task state.
async function refreshReadyWorks(workKeys: string[], env: any) {
  const unique = [...new Set(workKeys.filter(Boolean))];
  if (unique.length === 0) return;
  await executePostgresSql(
    `SELECT public.importer_lite_refresh_ready_work(wk) FROM unnest($1::text[]) AS wk`,
    [unique],
    env
  );
}

// Site staff (Líder, Moderador, Staff); the /admin hook also admits the legacy GERENTE id, the Importer does not.
function assertImporterRole(locals: App.Locals) {
  if (!locals.user?.id || !isSiteStaffRole(locals.role)) error(403);
}

export const load: PageServerLoad = async (event) => {
  assertImporterRole(event.locals);
  return loadSnapshot(event);
};

// importer_queue / importer_work_health / importer_work_mappings belong to the retired engine; on PG18
// (2026-12-03) the queue never had a row, so these actions must not report success when nothing changed.
const NO_ROWS_AFFECTED =
  'Nenhum registro afetado: este controle atua na fila do motor antigo, que o Importer V3 não usa mais.';

const TASK_SRC_SQL = `coalesce(t.payload->>'source', t.checkpoint->>'rateLimitedSource', t.checkpoint->>'lastFailedSource', t.checkpoint->>'selectedSource')`;
const RESOLVED_SQL = `(t.task_type = 'IMPORT_CHAPTER' AND t.work_id IS NOT NULL AND t.chapter_key IS NOT NULL AND EXISTS (
  SELECT 1 FROM public.chapters c
  WHERE c.work_id = t.work_id AND c.canonical_chapter_key = t.chapter_key
    AND c.published_at IS NOT NULL AND EXISTS (SELECT 1 FROM public.pages p WHERE p.chapter_id = c.id)))`;

const importerActions = {
  // M16: prioritizes an existing work. The Importer's own trigger on importer_staff_requests
  // (importer_lite_staff_priority_sync, production) moves the work's pending tasks to STAFF (P0 stays above) and refreshes
  // its ready work; the panel only records the request. One active request at a time (replace asks first); the same work
  // twice is a no-op; a work the Importer does not track is refused, since the request would change nothing.
  prioritize: async ({ request, locals, platform }: any) => {
    const form = await request.formData();
    const workId = form.get('work_id')?.toString() || '';
    const reason = form.get('reason')?.toString().trim().slice(0, 300) || null;
    const forceReplace = form.get('force_replace')?.toString() === 'true';
    const env = platform?.env;
    if (!UUID_RE.test(workId)) return fail(400, { error: 'Selecione uma obra do catálogo para priorizar.' });

    const { rows: [work] } = await executePostgresSql(
      `SELECT w.id, w.title,
              EXISTS (SELECT 1 FROM public.importer_lite_tasks t WHERE t.work_id = w.id) AS tracked
       FROM public.works w WHERE w.id = $1::uuid`,
      [workId],
      env
    );
    if (!work) return fail(404, { error: 'Obra não encontrada no catálogo. Nada foi registrado.' });
    if (!work.tracked) {
      return fail(409, {
        error: `O Importer não acompanha "${work.title}" (nenhuma tarefa nem fonte ligada a ela), então priorizar não teria efeito. Nada foi registrado.`
      });
    }

    // One transaction under an advisory lock: two staff confirming at the same instant are serialized, so the check
    // below always sees the other's request (there is never more than one active, and a repeat is a no-op).
    const outcome = await withPostgresTransaction(env, async (db) => {
      await db.query(`SELECT pg_advisory_xact_lock(hashtext('importer_staff_requests'))`);
      const { rows: [current] } = await db.query(
        `SELECT r.id, r.work_id, r.created_at, w.title, m.username
         FROM public.importer_staff_requests r
         LEFT JOIN public.works w ON w.id = r.work_id
         LEFT JOIN public.members m ON m.id = r.requested_by
         WHERE r.status IN ('QUEUED', 'IMPORTING', 'RETRYING', 'BLOCKED')
         ORDER BY r.created_at, r.id
         LIMIT 1`
      );
      if (current?.work_id === workId) return { kind: 'already' as const, current };
      if (current && !forceReplace) return { kind: 'conflict' as const, current };
      if (current) {
        await db.query(
          `WITH c AS (
             UPDATE public.importer_staff_requests
                SET status = 'CANCELLED', cancelled_by = $1, cancelled_at = now(), updated_at = now(),
                    cancel_reason = 'Substituída por outra obra prioritária'
              WHERE id = $2 AND status IN ('QUEUED', 'IMPORTING', 'RETRYING', 'BLOCKED')
              RETURNING id, work_id
           )
           INSERT INTO public.importer_staff_audit (actor_id, action, target_type, target_id, old_state, new_state, reason, metadata)
           SELECT $1, 'PRIORITY_REPLACED', 'WORK', c.work_id::text, 'QUEUED', 'CANCELLED', 'Substituída por outra obra prioritária',
                  jsonb_build_object('requestId', c.id, 'replacedBy', $3::text)
           FROM c`,
          [locals.user.id, current.id, workId]
        );
      }
      await db.query(
        `WITH r AS (
           INSERT INTO public.importer_staff_requests (id, work_id, requested_by, reason, status, created_at, updated_at)
           VALUES (gen_random_uuid(), $1::uuid, $2::uuid, $3, 'QUEUED', now(), now())
           RETURNING id
         )
         INSERT INTO public.importer_staff_audit (actor_id, action, target_type, target_id, old_state, new_state, reason, metadata)
         SELECT $2::uuid, 'PRIORITY_REQUESTED', 'WORK', $1::text, NULL, 'QUEUED', $3, jsonb_build_object('requestId', r.id)
         FROM r`,
        [workId, locals.user.id, reason]
      );
      return { kind: 'created' as const };
    });
    if (outcome.kind === 'already') {
      const c = outcome.current;
      return {
        success: true,
        already: true,
        message: `"${work.title}" já está em prioridade desde ${new Date(c.created_at).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })} (pedido de @${c.username || 'staff'}). Nada mudou.`
      };
    }
    if (outcome.kind === 'conflict') {
      const c = outcome.current;
      return {
        conflict: true,
        workId,
        activeWorkId: c.work_id,
        activeWorkTitle: c.title || 'Outra obra ativa',
        message: `Já existe uma obra em prioridade (${c.title || 'ativa'}). Deseja substituir?`
      };
    }
    invalidateImporterSnapshotCache();
    return {
      success: true,
      message: `"${work.title}" em prioridade: as tarefas pendentes dela passam à frente das P1/P2 (o P0 continua acima).`
    };
  },

  cancel: async ({ request, locals, platform }: any) => {
    const form = await request.formData();
    const requestId = form.get('request_id')?.toString() || '';
    const done = form.get('mode')?.toString() === 'completed';
    if (!UUID_RE.test(requestId)) return fail(400, { error: 'Pedido inválido.' });
    const reason = done ? 'Encerrada pela Staff: sem capítulos pendentes' : 'Cancelada pela Staff';
    const res = await executePostgresSql(
      `WITH c AS (
         UPDATE public.importer_staff_requests
            SET status = $3, cancelled_by = $1, cancelled_at = now(), cancel_reason = $4, updated_at = now()
          WHERE id = $2 AND status IN ('QUEUED', 'IMPORTING', 'RETRYING', 'BLOCKED')
          RETURNING id, work_id
       ), a AS (
         INSERT INTO public.importer_staff_audit (actor_id, action, target_type, target_id, old_state, new_state, reason, metadata)
         SELECT $1, $5, 'WORK', c.work_id::text, 'QUEUED', $3, $4, jsonb_build_object('requestId', c.id) FROM c
         RETURNING 1
       )
       SELECT count(*)::int AS n FROM c`,
      [locals.user.id, requestId, done ? 'COMPLETED' : 'CANCELLED', reason, done ? 'PRIORITY_COMPLETED' : 'PRIORITY_CANCELLED'],
      platform?.env
    );
    if (!res.rows[0]?.n) return fail(409, { error: 'Este pedido já não está ativo (encerrado ou cancelado antes). Atualize a lista.' });
    invalidateImporterSnapshotCache();
    return {
      success: true,
      message: done
        ? 'Prioridade encerrada: as tarefas da obra voltam à prioridade normal.'
        : 'Prioridade cancelada: as tarefas da obra voltam à prioridade normal.'
    };
  },

  retryBlocked: async ({ request, locals, platform }: any) => {
    const form = await request.formData();
    const requestId = form.get('request_id')?.toString() || '';
    const workId = form.get('work_id')?.toString() || '';
    const platformEnv = platform?.env;

    if (!UUID_RE.test(requestId) || !UUID_RE.test(workId)) {
      return fail(400, { error: 'Parâmetros inválidos para reativação.' });
    }

    const retried = await executePostgresSql(
      `WITH cleaned AS (
         DELETE FROM public.importer_lite_uploads u
         USING public.importer_lite_tasks t
         WHERE u.task_id = t.id
           AND t.work_id = $1::uuid
           AND t.state = 'BLOCKED'
           AND u.state IN ('UNKNOWN', 'INTENT', 'RETRYABLE')
           AND u.updated_at < now() - interval '5 minutes'
           AND NOT EXISTS (SELECT 1 FROM public.media m WHERE m.id = u.media_id)
       )
       UPDATE public.importer_lite_tasks t
          SET state = 'READY',
              reason = NULL,
              attempts = 0,
              lease_owner = NULL,
              lease_until = NULL,
              priority = LEAST(t.priority, 1),
              checkpoint = t.checkpoint - 'selectedSource' - 'sourceChapterId',
              next_run_at = now(),
              updated_at = now()
        WHERE t.work_id = $1::uuid
          AND t.state = 'BLOCKED'
          AND NOT ${UNSAFE_REASON_SQL}
          AND NOT ${RATE_LIMIT_SQL}
          AND NOT ${RESOLVED_SQL}
       RETURNING t.work_key`,
      [workId],
      platformEnv
    );

    await executePostgresSql(
      `UPDATE public.importer_staff_requests SET status = 'QUEUED', updated_at = now() WHERE id = $1::uuid AND status IN ('BLOCKED', 'RETRYING', 'QUEUED');`,
      [requestId],
      platformEnv
    );

    const workKeys = (retried.rows || []).map((row: any) => row.work_key).filter(Boolean);
    if (workKeys.length === 0) {
      return fail(409, { error: 'Nenhuma tarefa bloqueada elegível para reenvio automático (erros inseguros ou limite da fonte exigem atenção manual).' });
    }

    await executePostgresSql(
      `INSERT INTO public.importer_staff_audit (actor_id, action, target_type, target_id, old_state, new_state, reason, metadata)
       VALUES ($1::uuid, 'PRIORITY_RETRY_BLOCKED', 'WORK', $2::text, 'BLOCKED', 'QUEUED', 'Reativação segura de tarefas bloqueadas', jsonb_build_object('requestId', $3::text, 'retriedCount', $4::int))`,
      [locals.user.id, workId, requestId, workKeys.length],
      platformEnv
    );

    await refreshReadyWorks(workKeys, platformEnv);
    invalidateImporterSnapshotCache();
    return { success: true, message: `${workKeys.length} capítulo(s) bloqueado(s) liberado(s) para nova tentativa com prioridade Staff!` };
  },

  reconcile: async ({ request, platform }: any) => {
    const form = await request.formData();
    const workId = form.get('work_id')?.toString();

    if (!workId) {
      return fail(400, { error: 'ID de obra inválido.' });
    }

    const res = await executePostgresSql(
      `UPDATE public.importer_work_mappings SET sync_status = 'PENDING', updated_at = now() WHERE work_id = $1;`,
      [workId],
      platform?.env
    );

    if (!res.rowCount) return fail(409, { error: NO_ROWS_AFFECTED });
    invalidateImporterSnapshotCache();
    return { success: true, message: 'Reconciliação multi-fonte iniciada com sucesso!' };
  },

  retryJob: async ({ request, platform }: any) => {
    const form = await request.formData();
    const jobId = form.get('job_id')?.toString();
    if (!jobId) {
      return fail(400, { error: 'ID de job ausente.' });
    }

    const res = await executePostgresSql(
      `UPDATE public.importer_queue SET status = 'QUEUED', next_run_at = now(), updated_at = now() WHERE id = $1;`,
      [jobId],
      platform?.env
    );

    if (!res.rowCount) return fail(409, { error: NO_ROWS_AFFECTED });
    invalidateImporterSnapshotCache();
    return { success: true, message: 'Job reenfileirado para execução imediata!' };
  },

  retryAll: async ({ request, platform }: any) => {
    const form = await request.formData();
    const source = form.get('source')?.toString();
    const platformEnv = platform?.env;
    let res: { rowCount: number };

    if (source && source !== 'ALL') {
      res = await executePostgresSql(
        `UPDATE public.importer_queue SET status = 'QUEUED', next_run_at = now(), updated_at = now() WHERE status = 'RETRY' AND source = $1;`,
        [source],
        platformEnv
      );
    } else {
      res = await executePostgresSql(
        `UPDATE public.importer_queue SET status = 'QUEUED', next_run_at = now(), updated_at = now() WHERE status = 'RETRY';`,
        [],
        platformEnv
      );
    }

    if (!res.rowCount) return fail(409, { error: NO_ROWS_AFFECTED });
    invalidateImporterSnapshotCache();
    return { success: true, message: 'Todos os jobs do grupo reenfileirados para retry!' };
  },

  // M14: retry one Importer V3 task, by the Importer's own rules (lib/importer-errors retryBlocker). RETRY_WAIT: its next
  // attempt is brought forward (attempts kept). BLOCKED: back to READY, as the Importer's wakeCatalogBlocked does.
  retryTask: async ({ request, locals, platform }: any) => {
    const form = await request.formData();
    const id = form.get('task_id')?.toString() || '';
    if (!UUID_RE.test(id)) return fail(400, { error: 'Tarefa inválida.' });
    const env = platform?.env;
    const { rows } = await executePostgresSql(
      `SELECT t.state, t.reason, t.next_run_at, t.updated_at::text AS updated_at_exact, t.work_key,
              greatest(s.cooldown_until, h.cooldown_until) AS source_waiting_until
       FROM public.importer_lite_tasks t
       LEFT JOIN public.importer_sources s ON s.id = ${TASK_SRC_SQL}
       LEFT JOIN public.importer_lite_source_health h ON h.source = s.id
       WHERE t.id = $1::uuid`,
      [id],
      env
    );
    const task = rows[0];
    if (!task) return fail(404, { error: 'Tarefa não encontrada.' });
    const blocker = retryBlocker(task, task.source_waiting_until);
    if (blocker) return fail(409, { error: blocker });
    // updated_at guard: if the Importer touched the task meanwhile (or this is a second click), nothing is changed
    const res = await executePostgresSql(
      `WITH cleaned AS (
         DELETE FROM public.importer_lite_uploads u
         WHERE u.task_id = $1::uuid
           AND u.state IN ('UNKNOWN', 'INTENT', 'RETRYABLE')
           AND u.updated_at < now() - interval '5 minutes'
           AND NOT EXISTS (SELECT 1 FROM public.media m WHERE m.id = u.media_id)
       ),
       upd AS (
         UPDATE public.importer_lite_tasks
            SET state = CASE WHEN state = 'BLOCKED' THEN 'READY' ELSE state END,
                reason = CASE WHEN state = 'BLOCKED' THEN NULL ELSE reason END,
                attempts = CASE WHEN state = 'BLOCKED' THEN 0 ELSE attempts END,
                lease_owner = NULL,
                lease_until = NULL,
                checkpoint = CASE WHEN state = 'BLOCKED' THEN (checkpoint - 'selectedSource' - 'sourceChapterId') ELSE checkpoint END,
                next_run_at = now(), updated_at = now()
          WHERE id = $1::uuid AND state = $2 AND updated_at::text = $3
          RETURNING work_key
       ), a AS (
         INSERT INTO public.audit_log (actor_id, action, target_id, metadata)
         SELECT $4::uuid, 'importer_task_retry', $1::uuid,
                jsonb_build_object('fromState', $2::text, 'reason', $5::text)
          WHERE EXISTS (SELECT 1 FROM upd)
         RETURNING 1
       )
       SELECT (SELECT work_key FROM upd) AS work_key`,
      [id, task.state, task.updated_at_exact, locals.user.id, task.reason ?? null],
      env
    );
    const workKey = res.rows[0]?.work_key;
    if (!workKey) return fail(409, { error: 'A tarefa mudou enquanto você olhava (o Importer a atualizou ou ela já foi reenviada). Atualize a lista.' });
    await refreshReadyWorks([workKey], env);
    invalidateImporterSnapshotCache();
    return {
      success: true,
      message: task.state === 'BLOCKED'
        ? 'Tarefa desbloqueada e devolvida à fila do Importer.'
        : 'Nova tentativa antecipada para agora; o Importer a executa no próximo ciclo.'
    };
  },

  // M14: retry the errors matching the tab's filters, at most RETRY_BATCH per click, skipping what retryTask refuses.
  retryErrors: async ({ request, locals, platform }: any) => {
    const form = await request.formData();
    const v = (k: string) => form.get(k)?.toString().trim() || null;
    const estado = v('estado');
    const tipo = v('tipo');
    if (estado && !['RETRY_WAIT', 'BLOCKED'].includes(estado)) return fail(400, { error: 'Filtro de estado inválido.' });
    if (tipo && !['transitorio', 'permanente', 'limite'].includes(tipo)) return fail(400, { error: 'Filtro de tipo inválido.' });
    const env = platform?.env;
    const filters = `
         ${ERROR_TASK_SQL}
         AND ($1::text IS NULL OR t.state = $1)
         AND ($2::text IS NULL OR CASE WHEN ${RATE_LIMIT_SQL} THEN 'limite' WHEN t.state = 'BLOCKED' THEN 'permanente' ELSE 'transitorio' END = $2)
         AND ($3::text IS NULL OR ${TASK_SRC_SQL} = $3)
         AND ($4::text IS NULL OR ${PATTERN_SQL} = $4)
         AND NOT ${RESOLVED_SQL}`;
    const eligible = `
         AND NOT ${UNSAFE_REASON_SQL} AND NOT ${RATE_LIMIT_SQL}
         AND NOT (t.state = 'RETRY_WAIT' AND t.next_run_at <= now())
         AND coalesce(greatest(s.cooldown_until, h.cooldown_until), now()) <= now()`;
    const from = `FROM public.importer_lite_tasks t
         LEFT JOIN public.importer_sources s ON s.id = ${TASK_SRC_SQL}
         LEFT JOIN public.importer_lite_source_health h ON h.source = s.id`;
    const res = await executePostgresSql(
      `WITH matched AS (
         SELECT count(*)::int AS n, count(*) FILTER (WHERE TRUE ${eligible})::int AS ok ${from} WHERE ${filters}
       ), picked AS (
         SELECT t.id, t.state ${from} WHERE ${filters} ${eligible}
         ORDER BY t.updated_at DESC LIMIT ${RETRY_BATCH}
         FOR UPDATE OF t SKIP LOCKED
       ), cleaned AS (
         DELETE FROM public.importer_lite_uploads u
         USING picked
         WHERE u.task_id = picked.id
           AND u.state IN ('UNKNOWN', 'INTENT', 'RETRYABLE')
           AND u.updated_at < now() - interval '5 minutes'
           AND NOT EXISTS (SELECT 1 FROM public.media m WHERE m.id = u.media_id)
       ), upd AS (
         UPDATE public.importer_lite_tasks x
            SET state = CASE WHEN x.state = 'BLOCKED' THEN 'READY' ELSE x.state END,
                reason = CASE WHEN x.state = 'BLOCKED' THEN NULL ELSE x.reason END,
                attempts = CASE WHEN x.state = 'BLOCKED' THEN 0 ELSE x.attempts END,
                lease_owner = NULL,
                lease_until = NULL,
                checkpoint = CASE WHEN x.state = 'BLOCKED' THEN (x.checkpoint - 'selectedSource' - 'sourceChapterId') ELSE x.checkpoint END,
                next_run_at = now(), updated_at = now()
           FROM picked WHERE x.id = picked.id AND x.state = picked.state
         RETURNING x.work_key, picked.state AS was
       ), a AS (
         INSERT INTO public.audit_log (actor_id, action, target_id, metadata)
         SELECT $5::uuid, 'importer_tasks_retry', NULL,
                jsonb_build_object('count', (SELECT count(*) FROM upd), 'filters',
                  jsonb_build_object('estado', $1::text, 'tipo', $2::text, 'fonte', $3::text, 'padrao', $4::text))
          WHERE EXISTS (SELECT 1 FROM upd)
         RETURNING 1
       )
       SELECT (SELECT n FROM matched) AS matched, (SELECT ok FROM matched) AS eligible,
              (SELECT count(*)::int FROM upd) AS done, (SELECT count(*)::int FROM upd WHERE was = 'BLOCKED') AS unblocked,
              (SELECT coalesce(array_agg(DISTINCT work_key), '{}') FROM upd) AS work_keys`,
      [estado, tipo, v('fonte'), v('padrao'), locals.user.id],
      env
    );
    const r = res.rows[0] || {};
    if (!r.done) {
      return fail(409, {
        error: r.matched
          ? `Nenhuma das ${r.matched} tarefas do filtro pode ser reenviada agora (motivo perigoso, limite de requisições, fonte em espera ou nova tentativa já liberada).`
          : 'Nenhum erro corresponde a este filtro.'
      });
    }
    await refreshReadyWorks(r.work_keys || [], env);
    invalidateImporterSnapshotCache();
    const left = Math.max(0, r.eligible - r.done);
    return {
      success: true,
      message: `${r.done} tarefa(s) reenviada(s) (${r.unblocked} desbloqueada(s)) de ${r.matched} no filtro.` +
        (left ? ` Restam ${left} reenviáveis: no máximo ${RETRY_BATCH} por clique, para não sobrecarregar as fontes.` : '') +
        (r.matched - r.eligible > 0 ? ` ${r.matched - r.eligible} não podem ser reenviadas agora (veja o motivo no detalhe).` : '')
    };
  },

  // M12: brings a waiting source's cooldown deadline forward to now. The Importer V3 resumes a COOLDOWN source whose
  // deadline passed and probes it on its next recovery cycle (src/lite/executor.ts, runtime.ts); state and rules stay its own.
  retrySource: async ({ request, locals, platform }: any) => {
    const form = await request.formData();
    const source = form.get('source')?.toString() || '';
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(source)) return fail(400, { error: 'Fonte inválida.' });
    const res = await executePostgresSql(
      `WITH src AS (
         SELECT id, cooldown_until FROM public.importer_sources WHERE id = $1 AND enabled = true FOR UPDATE
       ), s AS (
         UPDATE public.importer_sources x SET cooldown_until = now()
           FROM src WHERE x.id = src.id AND x.cooldown_until > now() RETURNING src.cooldown_until AS was
       ), h AS (
         UPDATE public.importer_lite_source_health x SET cooldown_until = now()
           FROM src WHERE x.source = src.id AND x.cooldown_until > now()
           RETURNING (SELECT y.cooldown_until FROM public.importer_lite_source_health y WHERE y.source = src.id) AS was
       ), a AS (
         INSERT INTO public.audit_log (actor_id, action, target_id, metadata)
         SELECT $2::uuid, 'importer_source_retry', NULL,
                jsonb_build_object('source', $1::text, 'sourceCooldownWas', (SELECT was FROM s), 'healthCooldownWas', (SELECT was FROM h))
          WHERE EXISTS (SELECT 1 FROM s) OR EXISTS (SELECT 1 FROM h)
         RETURNING 1
       )
       SELECT (SELECT count(*) FROM src)::int AS found, ((SELECT count(*) FROM s) + (SELECT count(*) FROM h))::int AS changed`,
      [source, locals.user.id],
      platform?.env
    );
    const row = res.rows[0] || {};
    if (!row.found) return fail(404, { error: 'Fonte não encontrada ou desativada.' });
    if (!row.changed) {
      return fail(409, { error: 'Esta fonte não está aguardando prazo: não há espera a antecipar. Se o prazo já venceu, o Importer a testa no próximo ciclo de recuperação (a cada 5 min).' });
    }
    invalidateImporterSnapshotCache();
    return { success: true, message: `Espera de ${source} encerrada: o Importer volta a testá-la no próximo ciclo (até 5 min).` };
  },

  pauseJob: async ({ request, platform }: any) => {
    const form = await request.formData();
    const jobId = form.get('job_id')?.toString();
    const reason = form.get('reason')?.toString() || 'Pausado via painel da Staff';
    if (!jobId) {
      return fail(400, { error: 'ID de job ausente.' });
    }

    const res = await executePostgresSql(
      `UPDATE public.importer_queue SET status = 'PAUSED', last_error = $1, updated_at = now() WHERE id = $2;`,
      [reason, jobId],
      platform?.env
    );

    if (!res.rowCount) return fail(409, { error: NO_ROWS_AFFECTED });
    invalidateImporterSnapshotCache();
    return { success: true, message: 'Job pausado pela Staff.' };
  },

  resumeJob: async ({ request, platform }: any) => {
    const form = await request.formData();
    const jobId = form.get('job_id')?.toString();
    if (!jobId) {
      return fail(400, { error: 'ID de job ausente.' });
    }

    const res = await executePostgresSql(
      `UPDATE public.importer_queue SET status = 'QUEUED', next_run_at = now(), updated_at = now() WHERE id = $1;`,
      [jobId],
      platform?.env
    );

    if (!res.rowCount) return fail(409, { error: NO_ROWS_AFFECTED });
    invalidateImporterSnapshotCache();
    return { success: true, message: 'Job retomado e reenfileirado para execução!' };
  },

  postponeJob: async ({ request, platform }: any) => {
    const form = await request.formData();
    const jobId = form.get('job_id')?.toString();
    const hours = parseInt(form.get('hours')?.toString() || '24', 10);
    if (!jobId) {
      return fail(400, { error: 'ID de job ausente.' });
    }

    const res = await executePostgresSql(
      `UPDATE public.importer_queue SET next_run_at = now() + ($1 || ' hours')::interval, updated_at = now() WHERE id = $2;`,
      [String(hours), jobId],
      platform?.env
    );

    if (!res.rowCount) return fail(409, { error: NO_ROWS_AFFECTED });
    invalidateImporterSnapshotCache();
    return { success: true, message: `Job adiado por ${hours} horas.` };
  },

  cancelJob: async ({ request, platform }: any) => {
    const form = await request.formData();
    const jobId = form.get('job_id')?.toString();
    const reason = form.get('reason')?.toString() || 'Cancelado via painel da Staff';
    if (!jobId) {
      return fail(400, { error: 'ID de job ausente.' });
    }

    const res = await executePostgresSql(
      `UPDATE public.importer_queue SET status = 'CANCELLED', last_error = $1, updated_at = now() WHERE id = $2;`,
      [reason, jobId],
      platform?.env
    );

    if (!res.rowCount) return fail(409, { error: NO_ROWS_AFFECTED });
    invalidateImporterSnapshotCache();
    return { success: true, message: 'Job cancelado pela Staff.' };
  },

  freezeWork: async ({ request, platform }: any) => {
    const form = await request.formData();
    const workId = form.get('work_id')?.toString();
    if (!workId) {
      return fail(400, { error: 'ID de obra ausente.' });
    }

    const res = await executePostgresSql(
      `UPDATE public.importer_work_health SET health_status = 'FROZEN', updated_at = now() WHERE work_id = $1;`,
      [workId],
      platform?.env
    );

    if (!res.rowCount) return fail(409, { error: NO_ROWS_AFFECTED });
    invalidateImporterSnapshotCache();
    return { success: true, message: 'Obra congelada com sucesso pela Staff.' };
  },

  unfreezeWork: async ({ request, platform }: any) => {
    const form = await request.formData();
    const workId = form.get('work_id')?.toString();
    if (!workId) {
      return fail(400, { error: 'ID de obra ausente.' });
    }

    const res = await executePostgresSql(
      `UPDATE public.importer_work_health SET health_status = 'HEALTHY', updated_at = now() WHERE work_id = $1;`,
      [workId],
      platform?.env
    );

    if (!res.rowCount) return fail(409, { error: NO_ROWS_AFFECTED });
    invalidateImporterSnapshotCache();
    return { success: true, message: 'Obra descongelada com sucesso. Reconciliação reativada.' };
  }
};

// Form actions run before (and without) load, so each one needs the same role check.
export const actions: Actions = Object.fromEntries(
  Object.entries(importerActions).map(([name, run]) => [
    name,
    async (event: any) => {
      assertImporterRole(event.locals);
      return run(event);
    },
  ]),
);
