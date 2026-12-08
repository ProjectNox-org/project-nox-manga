import { error, fail } from '@sveltejs/kit';
import { decidePartnerRequest } from '$lib/server/scan-partner-review';
import { executePostgresSql, withPostgresTransaction } from '$lib/server/postgres';
import { parsePartnerRequestMeta } from '$lib/scans';
import { createNotification } from '$lib/server/notifications';
import { invalidateScansDirectoryCache } from '$lib/server/scans-directory-cache';
import {
  adminScansCache,
  adminScansFlights,
  invalidateAdminScansCache,
  invalidateAdminTicketsCache,
  withSingleFlightCache
} from '$lib/server/admin-cache';
import { invalidateUserSession } from '$lib/server/session-cache';
import type { PageServerLoad, Actions } from './$types';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// one partner-request follow-up: the statement ($1 id, $2 admin, $3 text) RETURNs user_id and scan_name, or no row
async function partnerFollowUp(platform: any, adminId: string, id: string, action: string, text: string, sql: string, note: (name: string) => string, ok: string) {
  const env = platform?.env;
  const params: unknown[] = [id];
  if (sql.includes('$2') || sql.includes('$3')) params.push(adminId);
  if (sql.includes('$3')) params.push(text);
  const { rows: [row] } = await executePostgresSql(sql, params, env);
  if (!row) return fail(409, { message: 'A inscrição não está no estado esperado para esta ação (já avaliada, cancelada ou excluída). Nada foi alterado.' });
  await executePostgresSql(
    `INSERT INTO public.audit_log (actor_id, action, target_id, metadata) VALUES ($1, $2, $3, $4::jsonb)`,
    [adminId, action, id, JSON.stringify({ text, scan_name: row.scan_name, previous_reason: row.previous_reason ?? undefined })],
    env
  );
  if (row.user_id) {
    try {
      await createNotification({ recipientUserId: row.user_id, type: 'SYSTEM_ANNOUNCEMENT', title: 'Solicitação de Parceria de Scan', body: note(row.scan_name), deepLink: '/scans/cadastrar' }, platform);
    } catch { /* best effort */ }
  }
  invalidateAdminScansCache();
  invalidateAdminTicketsCache();
  return { success: true, message: ok };
}

export const load: PageServerLoad = async ({ locals, platform, depends }) => {
  depends?.('admin:scans');
  // STRICT ACCESS: Only global ADMIN can access Global Scan Management
  if (locals.role !== 'ADMIN') {
    throw error(403, 'Acesso restrito exclusivamente a Administradores Globais do Project Nox.');
  }

  return withSingleFlightCache(
    adminScansCache,
    adminScansFlights,
    'admin:scans:all',
    0,
    async () => {
      const [
        scansYsql,
        partnerReqsRes,
        projectReqsRes,
        auditLogsRes,
        usersRes
      ] = await Promise.all([
        executePostgresSql<any>(
          `WITH ws_counts AS (
             SELECT scan_id, count(*)::int AS cnt FROM public.work_scans GROUP BY scan_id
           ), cs_counts AS (
             SELECT scan_id, count(*)::int AS cnt FROM public.chapter_scans GROUP BY scan_id
           ), sm_counts AS (
             SELECT scan_id, count(*)::int AS cnt FROM public.scan_members GROUP BY scan_id
           ), so_counts AS (
             SELECT scan_id, count(*)::int AS cnt FROM public.scan_recruitment_openings WHERE status = 'OPEN' GROUP BY scan_id
           ), spc_counts AS (
             SELECT scan_id, count(*)::int AS cnt FROM public.scan_production_chapters GROUP BY scan_id
           ), sa_counts AS (
             SELECT scan_id, count(*)::int AS cnt FROM public.scan_applications GROUP BY scan_id
           ), owners AS (
             SELECT DISTINCT ON (om.scan_id) om.scan_id,
                    jsonb_build_object(
                      'id', member.id,
                      'username', member.username,
                      'display_name', member.display_name,
                      'avatar_id', member.avatar_id,
                      'avatar_crop', member.avatar_crop
                    ) AS owner
             FROM public.scan_members om
             JOIN public.members member ON member.id = om.user_id
             WHERE om.role = 'OWNER'
             ORDER BY om.scan_id, om.created_at ASC
           )
           SELECT scan.*,
             COALESCE(ws.cnt, 0) AS works_count,
             COALESCE(cs.cnt, 0) AS chapters_count,
             COALESCE(sm.cnt, 0) AS members_count,
             COALESCE(so.cnt, 0) AS openings_count,
             COALESCE(spc.cnt, 0) AS pipeline_count,
             COALESCE(sa.cnt, 0) AS applications_count,
             o.owner AS owner
           FROM public.scans scan
           LEFT JOIN ws_counts ws ON ws.scan_id = scan.id
           LEFT JOIN cs_counts cs ON cs.scan_id = scan.id
           LEFT JOIN sm_counts sm ON sm.scan_id = scan.id
           LEFT JOIN so_counts so ON so.scan_id = scan.id
           LEFT JOIN spc_counts spc ON spc.scan_id = scan.id
           LEFT JOIN sa_counts sa ON sa.scan_id = scan.id
           LEFT JOIN owners o ON o.scan_id = scan.id
           ORDER BY scan.is_official DESC, scan.name ASC`,
          [],
          platform?.env
        ).catch(() => ({ rows: [] })),

        executePostgresSql(
          `SELECT spr.*,
                  CASE WHEN m.id IS NOT NULL THEN jsonb_build_object(
                    'id', m.id, 'username', m.username, 'display_name', m.display_name,
                    'avatar_id', m.avatar_id, 'avatar_crop', m.avatar_crop
                  ) ELSE NULL END AS members,
                  (SELECT coalesce(json_agg(json_build_object('action', a.action, 'at', a.created_at, 'by', am.username, 'text', a.metadata->>'text') ORDER BY a.created_at), '[]')
                     FROM public.audit_log a LEFT JOIN public.members am ON am.id = a.actor_id
                    WHERE a.target_id = spr.id AND a.action LIKE 'scan_partner_%') AS history
           FROM public.scan_partner_requests spr
           LEFT JOIN public.members m ON m.id = spr.user_id
           ORDER BY spr.created_at DESC
           LIMIT 100;`,
          [],
          platform?.env
        ).catch(() => ({ rows: [] })),

        executePostgresSql(
          `SELECT spj.*,
                  CASE WHEN s.id IS NOT NULL THEN jsonb_build_object(
                    'id', s.id, 'name', s.name, 'slug', s.slug, 'logo_id', s.logo_id
                  ) ELSE NULL END AS scans,
                  CASE WHEN w.id IS NOT NULL THEN jsonb_build_object(
                    'id', w.id, 'title', w.title, 'slug', w.slug, 'cover_id', w.cover_id
                  ) ELSE NULL END AS works,
                  CASE WHEN m.id IS NOT NULL THEN jsonb_build_object(
                    'id', m.id, 'username', m.username, 'display_name', m.display_name,
                    'avatar_id', m.avatar_id, 'avatar_crop', m.avatar_crop
                  ) ELSE NULL END AS members
           FROM public.scan_project_requests spj
           LEFT JOIN public.scans s ON s.id = spj.scan_id
           LEFT JOIN public.works w ON w.id = spj.work_id
           LEFT JOIN public.members m ON m.id = spj.user_id
           ORDER BY spj.created_at DESC
           LIMIT 100;`,
          [],
          platform?.env
        ).catch(() => ({ rows: [] })),

        executePostgresSql(
          `SELECT sga.*,
                  CASE WHEN m.id IS NOT NULL THEN jsonb_build_object(
                    'id', m.id, 'username', m.username, 'display_name', m.display_name,
                    'avatar_id', m.avatar_id, 'avatar_crop', m.avatar_crop
                  ) ELSE NULL END AS admin
           FROM public.scan_global_audit_log sga
           LEFT JOIN public.members m ON m.id = sga.admin_id
           ORDER BY sga.created_at DESC
           LIMIT 50;`,
          [],
          platform?.env
        ).catch(() => ({ rows: [] })),

        executePostgresSql(
          `SELECT id, username, display_name, avatar_id, avatar_crop
           FROM public.members
           ORDER BY username ASC
           LIMIT 100;`,
          [],
          platform?.env
        ).catch(() => ({ rows: [] }))
      ]);

      const scans = (scansYsql.rows || []).map((s: any) => ({
        ...s,
        works_count: Number(s.works_count || 0),
        chapters_count: Number(s.chapters_count || 0),
        members_count: Number(s.members_count || 0),
        openings_count: Number(s.openings_count || 0),
        pipeline_count: Number(s.pipeline_count || 0),
        applications_count: Number(s.applications_count || 0),
        owner: s.owner || null
      }));

      return {
        scans,
        partnerRequests: (partnerReqsRes.rows || []).map((r: any) => ({
          ...r,
          meta: parsePartnerRequestMeta(r.sample_links)
        })),
        projectRequests: projectReqsRes.rows || [],
        auditLogs: auditLogsRes.rows || [],
        users: usersRes.rows || []
      };
    }
  );
};

export const actions: Actions = {
  createScan: async ({ request, locals, platform }) => {
    if (locals.role !== 'ADMIN') return fail(403, { message: 'Acesso negado. Apenas ADMIN global.' });
    if (!locals.user?.id) return fail(401, { message: 'Sessão administrativa inválida.' });
    const actorUserId = locals.user.id;

    const formData = await request.formData();
    const name = (formData.get('name') as string)?.trim() || '';
    const slug = (formData.get('slug') as string)?.trim().toLowerCase() || '';
    const description = (formData.get('description') as string)?.trim() || '';
    const website = (formData.get('website') as string)?.trim() || '';
    const discord = (formData.get('discord') as string)?.trim() || '';

    if (name.length < 2 || name.length > 100) {
      return fail(400, { message: 'O nome da Scan deve ter entre 2 e 100 caracteres.' });
    }
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
      return fail(400, { message: 'Slug inválido. Use apenas letras minúsculas, números e hífens.' });
    }
    if (description.length > 2000 || website.length > 255 || discord.length > 255) {
      return fail(400, { message: 'Um dos campos excede o limite permitido.' });
    }

    const scanId = crypto.randomUUID();
    try {
      const created = await withPostgresTransaction(platform?.env, async (client) => {
        const duplicate = await client.query<{ id: string }>(
          'SELECT id FROM public.scans WHERE slug = $1 FOR KEY SHARE',
          [slug]
        );
        if (duplicate.rows[0]) throw new Error('SCAN_SLUG_EXISTS');

        const scan = await client.query(
          `INSERT INTO public.scans
             (id, name, slug, description, website, discord, status, is_official)
           VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE', false)
           RETURNING id, name, slug`,
          [scanId, name, slug, description, website, discord]
        );

        await client.query(
          `INSERT INTO public.scan_members (scan_id, user_id, role)
           VALUES ($1, $2, 'OWNER')`,
          [scanId, actorUserId]
        );

        const auditTable = await client.query<{ present: boolean }>(
          `SELECT to_regclass('public.scan_global_audit_log') IS NOT NULL AS present`
        );
        if (auditTable.rows[0]?.present) {
          await client.query(
            `INSERT INTO public.scan_global_audit_log
              (scan_id, scan_name, admin_id, action, reason)
             VALUES ($1, $2, $3, 'SCAN_CREATED', 'Criação administrativa')`,
            [scanId, name, actorUserId]
          );
        }

        return scan.rows[0];
      });
      invalidateScansDirectoryCache();
      invalidateAdminScansCache();
      invalidateAdminTicketsCache();
      invalidateUserSession(actorUserId);
      return { success: true, scanCreated: created };
    } catch (err: any) {
      const message = String(err?.message || 'Falha ao criar a Scan.');
      if (message.includes('SCAN_SLUG_EXISTS') || message.includes('duplicate key')) {
        return fail(409, { message: 'Esse slug já está em uso.' });
      }
      console.error('admin_scan_create_ysql_failed', { actorId: actorUserId, message: message.slice(0, 240) });
      return fail(503, { message: 'Não foi possível criar a Scan com segurança agora.' });
    }
  },

  setStatus: async ({ request, locals, platform }: any) => {
    if (locals.role !== 'ADMIN') return fail(403, { message: 'Acesso negado. Apenas ADMIN global.' });

    const formData = await request.formData();
    const scanId = formData.get('scan_id') as string;
    const status = formData.get('status') as string;
    const reason = (formData.get('reason') as string)?.trim() || 'Alteração pelo painel administrativo';

    if (!scanId || !['ACTIVE', 'SUSPENDED', 'ARCHIVED', 'CLOSED'].includes(status)) {
      return fail(400, { message: 'Status ou scan inválidos.' });
    }

    let scanInfo: { name: string; prevStatus: string } | null;
    try {
      scanInfo = await withPostgresTransaction(platform?.env, async (db: any) => {
        const { rows: [prev] } = await db.query(`SELECT name, status FROM public.scans WHERE id = $1 FOR UPDATE`, [scanId]);
        if (!prev) return null;
        await db.query(`UPDATE public.scans SET status = $1, updated_at = now() WHERE id = $2`, [status, scanId]);
        await db.query(
          `INSERT INTO public.scan_global_audit_log (admin_id, action, scan_id, scan_name, reason, metadata)
           VALUES ($1, 'SET_SCAN_STATUS', $2, $3, $4, $5::jsonb)`,
          [locals.user.id, scanId, prev.name, reason, JSON.stringify({ status, previous_status: prev.status })]
        );
        return { name: prev.name, prevStatus: prev.status };
      });
      if (!scanInfo) return fail(404, { message: 'Scan não encontrada.' });
    } catch (err: any) {
      return fail(400, { message: err?.message || 'Falha ao atualizar status da scan.' });
    }

    if (scanInfo.prevStatus !== status) {
      try {
        const leaders = await executePostgresSql<{ user_id: string }>(
          `SELECT user_id FROM public.scan_members WHERE scan_id = $1 AND role IN ('OWNER', 'ADMIN') AND COALESCE(hidden_by_admin, false) = false`,
          [scanId],
          platform?.env
        );
        for (const l of leaders.rows || []) {
          await createNotification({
            recipientUserId: l.user_id,
            actorUserId: locals.user.id,
            type: 'SYSTEM',
            title: `Status da Scan alterado: ${scanInfo.name} (${status})`,
            body: `A administração alterou o status da Scan "${scanInfo.name}" de ${scanInfo.prevStatus} para ${status}.\n\nMotivo: ${reason}`,
            deepLink: `/scan?id=${scanId}`,
            context: scanInfo.name,
            meta: {
              Scan: scanInfo.name,
              'Status anterior': scanInfo.prevStatus,
              'Novo status': status,
              Motivo: reason
            },
            priority: 'URGENT',
            platform
          }).catch(() => {});
        }
      } catch { /* best effort */ }
    }

    invalidateAdminScansCache();
    invalidateScansDirectoryCache();
    return { success: true, statusChanged: status };
  },

  recoverOwner: async ({ request, locals, platform }: any) => {
    if (locals.role !== 'ADMIN') return fail(403, { message: 'Acesso negado. Apenas ADMIN global.' });

    const formData = await request.formData();
    const scanId = formData.get('scan_id') as string;
    const newOwnerId = formData.get('new_owner_id') as string;
    const reason = (formData.get('reason') as string)?.trim() || 'Recuperação administrativa de ownership';

    if (!scanId || !newOwnerId) {
      return fail(400, { message: 'Scan e novo dono são obrigatórios.' });
    }

    let previousOwnerIds: string[];
    let recoveredScanName: string;
    try {
      const prevOwners = await executePostgresSql<{ user_id: string }>(
        `SELECT user_id FROM public.scan_members WHERE scan_id = $1 AND role = 'OWNER'`,
        [scanId],
        platform?.env
      ).catch(() => ({ rows: [] as Array<{ user_id: string }> }));
      previousOwnerIds = (prevOwners.rows || []).map((r) => r.user_id).filter((id) => id && id !== newOwnerId);

      const scanRow = await executePostgresSql<{ name: string }>(
        `SELECT name FROM public.scans WHERE id = $1 LIMIT 1`,
        [scanId],
        platform?.env
      ).catch(() => ({ rows: [] as Array<{ name: string }> }));
      recoveredScanName = scanRow.rows[0]?.name || 'Scan';

      await executePostgresSql(
        `UPDATE public.scan_members SET role = 'MEMBER' WHERE scan_id = $1 AND role = 'OWNER';`,
        [scanId],
        platform?.env
      );
      await executePostgresSql(
        `INSERT INTO public.scan_members (scan_id, user_id, role)
         VALUES ($1, $2, 'OWNER')
         ON CONFLICT (scan_id, user_id) DO UPDATE SET role = 'OWNER';`,
        [scanId, newOwnerId],
        platform?.env
      );
      await executePostgresSql(
        `INSERT INTO public.scan_global_audit_log (admin_id, action, scan_id, reason, metadata)
         VALUES ($1, 'RECOVER_OWNERSHIP', $2, $3, $4::jsonb)`,
        [locals.user.id, scanId, reason, JSON.stringify({ new_owner_id: newOwnerId })],
        platform?.env
      ).catch((e: any) => console.error('[ADMIN_SCANS_AUDIT_FAIL]', 'RECOVER_OWNERSHIP', e?.message || e));
    } catch (err: any) {
      return fail(400, { message: err?.message || 'Falha ao recuperar ownership da scan.' });
    }

    await createNotification({
      recipientUserId: newOwnerId,
      actorUserId: locals.user.id,
      type: 'SYSTEM',
      title: `Posse administrativa atribuída: ${recoveredScanName}`,
      body: `Você foi definido(a) pela administração como novo Dono (OWNER) da Scan "${recoveredScanName}".\n\nMotivo: ${reason}`,
      deepLink: `/scan?id=${scanId}`,
      context: recoveredScanName,
      meta: { Scan: recoveredScanName, Cargo: 'Dono (OWNER)', Motivo: reason },
      priority: 'URGENT',
      platform
    }).catch(() => {});

    for (const prevOwnerId of previousOwnerIds) {
      await createNotification({
        recipientUserId: prevOwnerId,
        actorUserId: locals.user.id,
        type: 'SYSTEM',
        title: `Posse da Scan transferida pela administração: ${recoveredScanName}`,
        body: `A liderança máxima (OWNER) da Scan "${recoveredScanName}" foi reatribuída pela administração.\n\nMotivo: ${reason}`,
        deepLink: `/scan?id=${scanId}`,
        context: recoveredScanName,
        meta: { Scan: recoveredScanName, Motivo: reason },
        priority: 'URGENT',
        platform
      }).catch(() => {});
    }

    invalidateAdminScansCache();
    invalidateUserSession(newOwnerId);
    return { success: true, ownerRecovered: true };
  },

  hardDelete: async ({ request, locals, platform }) => {
    if (locals.role !== 'ADMIN') return fail(403, { message: 'Acesso negado. Apenas ADMIN global.' });

    const formData = await request.formData();
    const scanId = formData.get('scan_id') as string;
    const reason = (formData.get('reason') as string)?.trim() || 'Exclusão definitiva autorizada por Admin Global';
    const confirmation = (formData.get('confirmation') as string)?.trim() || '';

    if (!scanId) {
      return fail(400, { message: 'Scan é obrigatória.' });
    }

    if (!locals.user?.id) return fail(401, { message: 'Sessão administrativa inválida.' });

    try {
      const result = await withPostgresTransaction(platform?.env, async (client) => {
        const scanResult = await client.query<{ name: string }>(
          'SELECT name FROM public.scans WHERE id = $1 FOR UPDATE',
          [scanId]
        );
        const scanName = scanResult.rows[0]?.name;
        if (!scanName) throw new Error('SCAN_NOT_FOUND');
        if (!confirmation || confirmation.trim() !== scanName.trim()) {
          throw new Error('SCAN_CONFIRMATION_INVALID');
        }

        // Remove only Scan attribution; public works and chapters remain.
        const attributionTables = await client.query<{ table_name: string }>(`
          SELECT table_name
          FROM (VALUES ('chapter_scans'), ('work_scans')) AS tables(table_name)
          WHERE to_regclass('public.' || table_name) IS NOT NULL
        `);
        for (const row of attributionTables.rows) {
          await client.query(`DELETE FROM public."${row.table_name}" WHERE scan_id = $1`, [scanId]);
        }

        const tableResult = await client.query<{ table_name: string }>(`
          SELECT columns.table_name
          FROM information_schema.columns columns
          JOIN information_schema.tables catalog_tables
            ON catalog_tables.table_schema = columns.table_schema
           AND catalog_tables.table_name = columns.table_name
          WHERE columns.table_schema = 'public'
            AND columns.column_name = 'scan_id'
            AND catalog_tables.table_type = 'BASE TABLE'
            AND columns.table_name NOT IN ('scans', 'work_scans', 'chapter_scans', 'scan_global_audit_log')
          ORDER BY CASE columns.table_name
            WHEN 'scan_message_reactions' THEN 1
            WHEN 'scan_message_mentions_ysql' THEN 2
            WHEN 'scan_pipeline_stage_seen' THEN 3
            WHEN 'scan_chapter_note_events' THEN 4
            WHEN 'scan_chapter_notes' THEN 5
            WHEN 'scan_pipeline_upload_attempts' THEN 6
            WHEN 'scan_production_files' THEN 7
            WHEN 'scan_chapter_stages' THEN 8
            WHEN 'scan_production_chapters' THEN 9
            WHEN 'scan_workflow_stages' THEN 10
            ELSE 50
          END, columns.table_name
        `);

        for (const row of tableResult.rows) {
          if (!/^[a-z0-9_]+$/i.test(row.table_name)) continue;
          await client.query(`DELETE FROM public."${row.table_name}" WHERE scan_id = $1`, [scanId]);
        }

        const auditTable = await client.query<{ present: boolean }>(
          `SELECT to_regclass('public.scan_global_audit_log') IS NOT NULL AS present`
        );
        if (auditTable.rows[0]?.present) {
          await client.query(
            `INSERT INTO public.scan_global_audit_log
              (scan_id, scan_name, admin_id, action, reason)
             VALUES ($1, $2, $3, 'SCAN_HARD_DELETED', $4)`,
            [scanId, scanName, locals.user!.id, reason]
          );
        }

        // members lose their Scan role with the cascade: their cached sessions must be dropped after commit
        const { rows: members } = await client.query('SELECT user_id FROM public.scan_members WHERE scan_id = $1', [scanId]);
        await client.query('DELETE FROM public.scans WHERE id = $1', [scanId]);
        return { deleted_scan_name: scanName, public_content_preserved: true, member_ids: members.map((m: any) => m.user_id) };
      });
      invalidateScansDirectoryCache();
      invalidateAdminScansCache();
      invalidateAdminTicketsCache();
      for (const id of result.member_ids) invalidateUserSession(id);
      return { success: true, hardDeleted: true, result };
    } catch (err: any) {
      const message = String(err?.message || 'Falha ao excluir a Scan.').slice(0, 240);
      const safeMessage =
        message.includes('GLOBAL_ADMIN_REQUIRED')
          ? 'Apenas ADMIN global pode excluir uma Scan.'
          : message.includes('SCAN_CONFIRMATION_INVALID')
            ? 'A confirmação não corresponde ao nome da Scan.'
            : message.includes('SCAN_NOT_FOUND')
              ? 'Scan não encontrada.'
              : 'Não foi possível concluir a exclusão da Scan. Nenhuma alteração foi aplicada.';
      return fail(400, { message: safeMessage });
    }
  },

  reviewPartner: async ({ request, locals, platform }: any) => {
    if (locals.role !== 'ADMIN') return fail(403, { message: 'Acesso negado. Apenas ADMIN global.' });

    const formData = await request.formData();
    const requestId = formData.get('request_id') as string;
    const actionType = formData.get('action') as string;
    const reason = (formData.get('reason') as string)?.trim() || null;

    if (!requestId || !['APPROVE', 'REJECT'].includes(actionType)) {
      return fail(400, { message: 'Dados de avaliação inválidos.' });
    }

    // 1. Fetch current request to know candidate details & meta
    const reqRes = await executePostgresSql(
      `SELECT * FROM public.scan_partner_requests WHERE id = $1 LIMIT 1;`,
      [requestId],
      platform?.env
    ).catch(() => ({ rows: [] }));

    const partnerReq = reqRes.rows[0];
    if (!partnerReq) {
      return fail(404, { message: 'Solicitação de parceria não encontrada.' });
    }

    const meta = parsePartnerRequestMeta(partnerReq.sample_links);
    let decision;
    try {
      decision = await decidePartnerRequest(platform?.env, {
        requestId,
        reviewerId: locals.user!.id,
        action: actionType as 'APPROVE' | 'REJECT',
        reason,
        meta
      });
    } catch (e: any) {
      console.error('[ADMIN_SCANS_PARTNER_REVIEW_FAIL]', e?.message || e);
      return fail(500, { message: 'Erro ao avaliar parceria. Nada foi alterado; tente novamente.' });
    }
    if (!decision.ok) return fail(decision.status, { message: decision.message });
    const createdScanId = decision.scanId;

    if (actionType === 'APPROVE') {
      invalidateScansDirectoryCache();
      invalidateAdminScansCache();
      if (partnerReq.user_id) invalidateUserSession(partnerReq.user_id);
      try {
        await createNotification({
          recipientUserId: partnerReq.user_id,
          type: 'APPLICATION_APPROVED',
          title: 'Parceria de Scan Aprovada! 🎉',
          body: `Parabéns! Sua solicitação para a scan "${partnerReq.scan_name}" foi aprovada pela administração do Project Nox. Seu painel de gestão (/scan) já está liberado!`,
          deepLink: '/scan',
          scanId: createdScanId || undefined
        }, platform);
      } catch { /* best effort */ }
    } else {
      try {
        await createNotification({
          recipientUserId: partnerReq.user_id,
          type: 'APPLICATION_UPDATE',
          title: 'Solicitação de Parceria de Scan',
          body: `Sua solicitação para a scan "${partnerReq.scan_name}" foi recusada pela administração.${reason ? ` Motivo: ${reason}` : ''}`,
          deepLink: '/scans/cadastrar'
        }, platform);
      } catch { /* best effort */ }
    }

    invalidateAdminScansCache();
    invalidateAdminTicketsCache();
    return { success: true, reviewedPartner: { scan_id: createdScanId } };
  },

  // M21: follow-ups on a partner request. Each one only applies from the state named in its WHERE (0 rows -> 409),
  // is audited in audit_log and tells the applicant through an in-app notification.
  reopenPartner: async ({ request, locals, platform }: any) => {
    if (locals.role !== 'ADMIN') return fail(403, { message: 'Acesso negado. Apenas ADMIN global.' });
    const form = await request.formData();
    const id = String(form.get('request_id') || '');
    const reason = String(form.get('reason') || '').trim().slice(0, 500);
    if (!UUID_RE.test(id) || reason.length < 3) return fail(400, { message: 'Informe o motivo da reavaliação (mínimo 3 caracteres).' });
    return partnerFollowUp(platform, locals.user.id, id, 'scan_partner_reopen', reason,
      `UPDATE public.scan_partner_requests r SET status = 'PENDING', reviewed_by = NULL, reviewed_at = NULL, rejection_reason = NULL
       FROM (SELECT id, rejection_reason FROM public.scan_partner_requests WHERE id = $1 FOR UPDATE) old
       WHERE r.id = old.id AND r.status = 'REJECTED' AND r.deleted_at IS NULL
       RETURNING r.user_id, r.scan_name, old.rejection_reason AS previous_reason`,
      (n) => `Sua solicitação para a scan "${n}" voltou para análise. Motivo: ${reason}`,
      'Inscrição reaberta: voltou para Pendentes. Nenhuma Scan foi criada.');
  },

  revokePartner: async ({ request, locals, platform }: any) => {
    if (locals.role !== 'ADMIN') return fail(403, { message: 'Acesso negado. Apenas ADMIN global.' });
    const form = await request.formData();
    const id = String(form.get('request_id') || '');
    const reason = String(form.get('reason') || '').trim().slice(0, 500);
    if (!UUID_RE.test(id) || reason.length < 3) return fail(400, { message: 'Informe o motivo da revogação (mínimo 3 caracteres).' });
    return partnerFollowUp(platform, locals.user.id, id, 'scan_partner_revoke', reason,
      `UPDATE public.scan_partner_requests SET status = 'CANCELLED', reviewed_by = $2, reviewed_at = now(), rejection_reason = $3
       WHERE id = $1 AND status = 'PENDING' AND deleted_at IS NULL
       RETURNING user_id, scan_name`,
      (n) => `Sua solicitação para a scan "${n}" foi cancelada pela administração. Motivo: ${reason}`,
      'Inscrição revogada (cancelada). Nenhuma Scan existente foi alterada.');
  },

  requestPartnerCorrection: async ({ request, locals, platform }: any) => {
    if (locals.role !== 'ADMIN') return fail(403, { message: 'Acesso negado. Apenas ADMIN global.' });
    const form = await request.formData();
    const id = String(form.get('request_id') || '');
    const message = String(form.get('message') || '').trim().slice(0, 1000);
    if (!UUID_RE.test(id) || message.length < 5) return fail(400, { message: 'Escreva o que precisa ser corrigido (mínimo 5 caracteres).' });
    // no status of its own (the CHECK has none): the request stays PENDING and the ask is kept in its history (audit_log)
    return partnerFollowUp(platform, locals.user.id, id, 'scan_partner_correction', message,
      `SELECT user_id, scan_name FROM public.scan_partner_requests WHERE id = $1 AND status = 'PENDING' AND deleted_at IS NULL`,
      (n) => `A administração pediu uma correção na sua solicitação para a scan "${n}": ${message}`,
      'Pedido de correção enviado ao solicitante; a inscrição segue Pendente.');
  },

  updateScan: async ({ request, locals, platform }: any) => {
    if (locals.role !== 'ADMIN') return fail(403, { message: 'Acesso negado. Apenas ADMIN global.' });
    const form = await request.formData();
    const scanId = String(form.get('scan_id') || '');
    const description = String(form.get('description') ?? '').trim();
    const logoId = String(form.get('logo_id') || '').trim() || null;
    if (!UUID_RE.test(scanId)) return fail(400, { message: 'Scan inválida.' });
    if (description.length > 2000) return fail(400, { message: 'A descrição passa de 2000 caracteres.' });
    if (logoId && !UUID_RE.test(logoId)) return fail(400, { message: 'Logo inválido.' });

    const env = platform?.env;
    const { rows: [before] } = await executePostgresSql(
      `SELECT id, name, slug, description, website, discord, status, is_official, logo_id FROM public.scans WHERE id = $1`,
      [scanId],
      env
    );
    if (!before) return fail(404, { message: 'Scan não encontrada.' });

    // Full edit modal submission when name/slug are supplied
    if (form.has('name') || form.has('slug')) {
      const name = String(form.get('name') || '').trim();
      const slug = String(form.get('slug') || '').trim().toLowerCase();
      const website = String(form.get('website') ?? '').trim();
      const discord = String(form.get('discord') ?? '').trim();
      const rawStatus = String(form.get('status') || before.status || 'ACTIVE').trim().toUpperCase();
      const status = rawStatus === 'INACTIVE' ? 'SUSPENDED' : rawStatus === 'ENDED' ? 'CLOSED' : rawStatus;
      const isOfficial = form.has('is_official') ? String(form.get('is_official')) === 'true' : Boolean(before.is_official);

      if (name.length < 2 || name.length > 100) {
        return fail(400, { message: 'O nome da Scan deve ter entre 2 e 100 caracteres.' });
      }
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length < 2 || slug.length > 60) {
        return fail(400, { message: 'Slug inválido. Use apenas letras minúsculas, números e hífens.' });
      }
      if (website.length > 255 || discord.length > 255) {
        return fail(400, { message: 'Os links de website/Discord não podem exceder 255 caracteres.' });
      }
      if (!['ACTIVE', 'SUSPENDED', 'ARCHIVED', 'CLOSED'].includes(status)) {
        return fail(400, { message: 'Status inválido para a Scan.' });
      }

      try {
        await withPostgresTransaction(env, async (db: any) => {
          if (slug !== before.slug) {
            const { rows: dup } = await db.query(
              `SELECT id FROM public.scans WHERE slug = $1 AND id <> $2 FOR KEY SHARE`,
              [slug, scanId]
            );
            if (dup[0]) throw new Error('SCAN_SLUG_EXISTS');
          }
          await db.query(
            `UPDATE public.scans
             SET name = $2, slug = $3, description = $4, website = $5, discord = $6,
                 status = $7, is_official = $8, updated_at = now()
             WHERE id = $1`,
            [scanId, name, slug, description, website, discord, status, isOfficial]
          );
          await db.query(
            `INSERT INTO public.scan_global_audit_log (admin_id, action, scan_id, scan_name, metadata)
             VALUES ($1, 'UPDATE_SCAN', $2, $3, $4::jsonb)`,
            [
              locals.user.id,
              scanId,
              name,
              JSON.stringify({
                previous_name: before.name,
                previous_slug: before.slug,
                previous_status: before.status,
                status,
                is_official: isOfficial
              })
            ]
          );
        });
      } catch (err: any) {
        const msg = String(err?.message || '');
        if (msg.includes('SCAN_SLUG_EXISTS') || msg.includes('duplicate key')) {
          return fail(409, { message: 'Esse slug já está em uso por outra Scan.' });
        }
        return fail(500, { message: 'Não foi possível salvar as alterações da Scan.' });
      }

      invalidateAdminScansCache();
      invalidateScansDirectoryCache();
      return { success: true, message: `Scan "${name}" atualizada com sucesso.` };
    }

    if (logoId) {
      const { rows: [media] } = await executePostgresSql(`SELECT storage_ready FROM public.media WHERE id = $1`, [logoId], env);
      if (!media?.storage_ready) return fail(400, { message: 'O logo ainda não terminou de enviar. Tente de novo.' });
    }
    await withPostgresTransaction(env, async (db: any) => {
      await db.query(
        `UPDATE public.scans SET description = $2, logo_id = coalesce($3::uuid, logo_id), updated_at = now() WHERE id = $1`,
        [scanId, description, logoId]
      );
      await db.query(
        `INSERT INTO public.scan_global_audit_log (admin_id, action, scan_id, scan_name, metadata)
         SELECT $1, 'UPDATE_SCAN_PROFILE', id, name, $3::jsonb FROM public.scans WHERE id = $2`,
        [locals.user.id, scanId, JSON.stringify({ previous_description: before.description, previous_logo_id: before.logo_id, logo_id: logoId })]
      );
    });
    invalidateAdminScansCache();
    invalidateScansDirectoryCache();
    return { success: true, message: 'Perfil da Scan atualizado.' };
  },

  reviewProject: async ({ request, locals, platform }: any) => {
    if (locals.role !== 'ADMIN') return fail(403, { message: 'Acesso negado. Apenas ADMIN global.' });

    const formData = await request.formData();
    const requestId = formData.get('request_id') as string;
    const actionType = formData.get('action') as string;
    const reason = (formData.get('reason') as string)?.trim() || null;

    if (!requestId || !['APPROVE', 'REJECT'].includes(actionType)) {
      return fail(400, { message: 'Dados de avaliação inválidos.' });
    }

    try {
      if (actionType === 'APPROVE') {
        const updateRes = await executePostgresSql<{
          scan_id: string;
          work_id: string;
          requested_by: string | null;
        }>(
          `UPDATE public.scan_project_requests
           SET status = 'APPROVED', reviewed_by = $2, reviewed_at = now()
           WHERE id = $1
           RETURNING scan_id, work_id, requested_by;`,
          [requestId, locals.user!.id],
          platform?.env
        );

        const row = updateRes.rows[0];
        if (row?.work_id && row?.scan_id) {
          await executePostgresSql(
            `INSERT INTO public.work_scans (work_id, scan_id, is_primary)
             VALUES ($1, $2, false)
             ON CONFLICT (work_id, scan_id) DO NOTHING;`,
            [row.work_id, row.scan_id],
            platform?.env
          );
          if (row.requested_by) {
            const info = await executePostgresSql<{ work_title: string | null; scan_name: string | null }>(
              `SELECT w.title AS work_title, s.name AS scan_name
                 FROM public.works w, public.scans s
                WHERE w.id = $1 AND s.id = $2 LIMIT 1`,
              [row.work_id, row.scan_id],
              platform?.env
            ).catch(() => ({ rows: [] as Array<{ work_title: string | null; scan_name: string | null }> }));
            const workTitle = info.rows[0]?.work_title || 'Obra';
            const scanName = info.rows[0]?.scan_name || 'Scan';
            await createNotification({
              recipientUserId: row.requested_by,
              actorUserId: locals.user.id,
              type: 'SYSTEM',
              title: 'Obra vinculada com sucesso!',
              body: `A solicitação de vínculo da obra "${workTitle}" para a Scan "${scanName}" foi aprovada pela administração.`,
              deepLink: `/scan?id=${row.scan_id}&tab=obras`,
              context: `${workTitle} — ${scanName}`,
              meta: { Obra: workTitle, Scan: scanName },
              platform
            }).catch(() => {});
          }
        }
      } else {
        const rejRes = await executePostgresSql<{
          scan_id: string;
          work_id: string;
          requested_by: string | null;
        }>(
          `UPDATE public.scan_project_requests
           SET status = 'REJECTED', reviewed_by = $2, reviewed_at = now(), rejection_reason = $3
           WHERE id = $1
           RETURNING scan_id, work_id, requested_by;`,
          [requestId, locals.user!.id, reason],
          platform?.env
        );
        const row = rejRes.rows[0];
        if (row?.requested_by) {
          const info = await executePostgresSql<{ work_title: string | null; scan_name: string | null }>(
            `SELECT w.title AS work_title, s.name AS scan_name
               FROM public.works w, public.scans s
              WHERE w.id = $1 AND s.id = $2 LIMIT 1`,
            [row.work_id, row.scan_id],
            platform?.env
          ).catch(() => ({ rows: [] as Array<{ work_title: string | null; scan_name: string | null }> }));
          const workTitle = info.rows[0]?.work_title || 'Obra';
          const scanName = info.rows[0]?.scan_name || 'Scan';
          await createNotification({
            recipientUserId: row.requested_by,
            actorUserId: locals.user.id,
            type: 'SYSTEM',
            title: 'Solicitação de vínculo de obra recusada',
            body: `A solicitação de vínculo da obra "${workTitle}" para a Scan "${scanName}" foi recusada.${reason ? `\n\nMotivo: ${reason}` : ''}`,
            deepLink: `/scan?id=${row.scan_id}&tab=obras`,
            context: `${workTitle} — ${scanName}`,
            meta: { Obra: workTitle, Scan: scanName, ...(reason ? { Motivo: reason } : {}) },
            platform
          }).catch(() => {});
        }
      }
    } catch (err: any) {
      return fail(400, { message: err?.message || 'Falha ao revisar pedido de projeto' });
    }

    invalidateAdminScansCache();
    return { success: true, reviewedProject: { id: requestId, action: actionType } };
  }
};
