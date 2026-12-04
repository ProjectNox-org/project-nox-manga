import { invalidateImporterSnapshotCache, loadSnapshot } from "$lib/server/importer-snapshot";
import { fail, error } from '@sveltejs/kit';
import { executeYugabyteSql } from '$lib/server/yugabyte';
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
  await executeYugabyteSql(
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

function slugify(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// importer_queue / importer_work_health / importer_work_mappings belong to the retired engine; on PG18
// (2026-12-03) the queue never had a row, so these actions must not report success when nothing changed.
const NO_ROWS_AFFECTED =
  'Nenhum registro afetado: este controle atua na fila do motor antigo, que o Importer V3 não usa mais.';

const importerActions = {
  prioritize: async ({ request, locals, platform }: any) => {
    const form = await request.formData();
    let workId = form.get('work_id')?.toString() || null;
    const candidateTitle = form.get('candidate_title')?.toString()?.trim() || null;
    const source = form.get('source')?.toString() || 'nexus';
    const sourceWorkId = form.get('source_work_id')?.toString() || null;
    const sourceUrl = form.get('source_url')?.toString() || null;
    const reason = form.get('reason')?.toString() || null;
    const forceReplace = form.get('force_replace')?.toString() === 'true';
    const platformEnv = platform?.env;

    if (source === 'toonlivre' || source === 'nexus_toons') {
      return fail(400, { error: 'Esta fonte está permanentemente excluída por diretriz do projeto.' });
    }

    // If workId is not provided but candidate details were passed, resolve or create
    if (!workId && candidateTitle && sourceWorkId) {
      const slug = slugify(candidateTitle);

      const existingRes = await executeYugabyteSql(
        `SELECT id, title, slug FROM public.works WHERE slug = $1 LIMIT 1;`,
        [slug],
        platformEnv
      );
      const existingWork = existingRes.rows[0];

      if (existingWork?.id) {
        workId = existingWork.id;
      } else {
        const newWorkRes = await executeYugabyteSql(
          `INSERT INTO public.works (id, title, slug, kind, published, description)
           VALUES (gen_random_uuid(), $1, $2, 'MANHWA', true, 'Obra descoberta e sincronizada via Prioridade Absoluta')
           RETURNING id;`,
          [candidateTitle, slug],
          platformEnv
        );
        workId = newWorkRes.rows[0]?.id;
      }

      await executeYugabyteSql(
        `INSERT INTO public.importer_work_mappings (work_id, source, source_work_id, source_slug, source_title, metadata, sync_status)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'PENDING')
         ON CONFLICT (source, source_work_id) DO UPDATE SET sync_status = 'PENDING', updated_at = now();`,
        [workId, source, sourceWorkId, slug, candidateTitle, JSON.stringify(sourceUrl ? { sourceUrl } : {})],
        platformEnv
      );
    }

    if (!workId) {
      return fail(400, { error: 'Selecione uma obra para priorizar.' });
    }

    // Check for active conflict
    const activeReqRes = await executeYugabyteSql(
      `SELECT r.id, r.work_id, w.title
       FROM public.importer_staff_requests r
       LEFT JOIN public.works w ON w.id = r.work_id
       WHERE r.status IN ('QUEUED', 'IMPORTING')
       LIMIT 1;`,
      [],
      platformEnv
    );
    const activeReq = activeReqRes.rows[0];

    if (activeReq && activeReq.work_id !== workId && !forceReplace) {
      return {
        conflict: true,
        workId,
        activeWorkId: activeReq.work_id,
        activeWorkTitle: activeReq.title || 'Outra obra ativa',
        message: `Já existe uma obra em Prioridade Absoluta (${activeReq.title || 'ativa'}). Deseja substituir?`
      };
    }

    if (activeReq && activeReq.work_id !== workId && forceReplace) {
      await executeYugabyteSql(
        `UPDATE public.importer_staff_requests
         SET status = 'CANCELLED', cancelled_by = $1, cancelled_at = now(), cancel_reason = 'Substituída por outra obra prioritária'
         WHERE id = $2;`,
        [locals.user?.id || null, activeReq.id],
        platformEnv
      );
    }

    await executeYugabyteSql(
      `INSERT INTO public.importer_staff_requests (id, work_id, requested_by, reason, status, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, $2, $3, 'QUEUED', now(), now());`,
      [workId, locals.user?.id || null, reason],
      platformEnv
    );

    await executeYugabyteSql(
      `UPDATE public.importer_queue
       SET priority = 100, updated_at = now()
       WHERE (payload->>'workId')::text = $1 AND status IN ('QUEUED', 'RETRY');`,
      [workId],
      platformEnv
    ).catch(() => {});

    invalidateImporterSnapshotCache();
    return { success: true, message: 'Obra colocada em Prioridade Absoluta com sucesso!' };
  },

  cancel: async ({ request, locals, platform }: any) => {
    const form = await request.formData();
    const requestId = form.get('request_id')?.toString();

    if (!requestId) {
      return fail(400, { error: 'ID de solicitação inválido.' });
    }

    await executeYugabyteSql(
      `UPDATE public.importer_staff_requests
       SET status = 'CANCELLED', cancelled_by = $1, cancelled_at = now(), cancel_reason = 'Cancelada pela Staff'
       WHERE id = $2;`,
      [locals.user?.id || null, requestId],
      platform?.env
    );

    invalidateImporterSnapshotCache();
    return { success: true, message: 'Prioridade cancelada com sucesso.' };
  },

  retryBlocked: async ({ request, platform }: any) => {
    const form = await request.formData();
    const requestId = form.get('request_id')?.toString();
    const workId = form.get('work_id')?.toString();
    const platformEnv = platform?.env;

    if (!requestId || !workId) {
      return fail(400, { error: 'Parâmetros inválidos para reativação.' });
    }

    await executeYugabyteSql(
      `UPDATE public.importer_queue
       SET status = 'QUEUED', attempts = 0, next_run_at = now(), priority = 100, updated_at = now()
       WHERE (payload->>'workId')::text = $1 AND status = 'FAILED';`,
      [workId],
      platformEnv
    );

    await executeYugabyteSql(
      `UPDATE public.importer_staff_requests SET status = 'QUEUED', updated_at = now() WHERE id = $1;`,
      [requestId],
      platformEnv
    );

    invalidateImporterSnapshotCache();
    return { success: true, message: 'Prioridade reativada! Capítulos reenfileirados com prioridade 100.' };
  },

  reconcile: async ({ request, platform }: any) => {
    const form = await request.formData();
    const workId = form.get('work_id')?.toString();

    if (!workId) {
      return fail(400, { error: 'ID de obra inválido.' });
    }

    const res = await executeYugabyteSql(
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

    const res = await executeYugabyteSql(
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
      res = await executeYugabyteSql(
        `UPDATE public.importer_queue SET status = 'QUEUED', next_run_at = now(), updated_at = now() WHERE status = 'RETRY' AND source = $1;`,
        [source],
        platformEnv
      );
    } else {
      res = await executeYugabyteSql(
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
    const { rows } = await executeYugabyteSql(
      `SELECT t.state, t.reason, t.next_run_at, t.updated_at::text AS updated_at_exact, t.work_key,
              greatest(s.cooldown_until, h.cooldown_until) AS source_waiting_until
       FROM public.importer_lite_tasks t
       LEFT JOIN public.importer_sources s ON s.id = coalesce(t.payload->>'source', t.checkpoint->>'selectedSource')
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
    const res = await executeYugabyteSql(
      `WITH upd AS (
         UPDATE public.importer_lite_tasks
            SET state = CASE WHEN state = 'BLOCKED' THEN 'READY' ELSE state END,
                reason = CASE WHEN state = 'BLOCKED' THEN NULL ELSE reason END,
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
         AND ($3::text IS NULL OR coalesce(t.payload->>'source', t.checkpoint->>'selectedSource') = $3)
         AND ($4::text IS NULL OR ${PATTERN_SQL} = $4)
         AND NOT (t.task_type = 'IMPORT_CHAPTER' AND EXISTS (
           SELECT 1 FROM public.chapters c WHERE c.work_id = t.work_id AND c.canonical_chapter_key = t.chapter_key))`;
    const eligible = `
         AND NOT ${UNSAFE_REASON_SQL} AND NOT ${RATE_LIMIT_SQL}
         AND NOT (t.state = 'RETRY_WAIT' AND t.next_run_at <= now())
         AND coalesce(greatest(s.cooldown_until, h.cooldown_until), now()) <= now()`;
    const from = `FROM public.importer_lite_tasks t
         LEFT JOIN public.importer_sources s ON s.id = coalesce(t.payload->>'source', t.checkpoint->>'selectedSource')
         LEFT JOIN public.importer_lite_source_health h ON h.source = s.id`;
    const res = await executeYugabyteSql(
      `WITH matched AS (
         SELECT count(*)::int AS n, count(*) FILTER (WHERE TRUE ${eligible})::int AS ok ${from} WHERE ${filters}
       ), picked AS (
         SELECT t.id, t.state ${from} WHERE ${filters} ${eligible}
         ORDER BY t.updated_at DESC LIMIT ${RETRY_BATCH}
         FOR UPDATE OF t SKIP LOCKED
       ), upd AS (
         UPDATE public.importer_lite_tasks x
            SET state = CASE WHEN x.state = 'BLOCKED' THEN 'READY' ELSE x.state END,
                reason = CASE WHEN x.state = 'BLOCKED' THEN NULL ELSE x.reason END,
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
    const res = await executeYugabyteSql(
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

    const res = await executeYugabyteSql(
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

    const res = await executeYugabyteSql(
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

    const res = await executeYugabyteSql(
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

    const res = await executeYugabyteSql(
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

    const res = await executeYugabyteSql(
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

    const res = await executeYugabyteSql(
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
