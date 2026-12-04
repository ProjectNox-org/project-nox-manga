import { fail, redirect } from '@sveltejs/kit';
import { decidePartnerRequest } from '$lib/server/scan-partner-review';
import { executeYugabyteSql, withYugabyteTransaction } from '$lib/server/yugabyte';
import { parsePartnerRequestMeta } from '$lib/scans';
import { createNotification } from '$lib/server/notifications';
import { invalidateScansDirectoryCache } from '$lib/server/scans-directory-cache';
import {
  adminTicketsCache,
  adminTicketsFlights,
  invalidateAdminScansCache,
  invalidateAdminTicketsCache,
  withSingleFlightCache
} from '$lib/server/admin-cache';
import { invalidateUserSession } from '$lib/server/session-cache';
import { applyMemberSuspension, canModerateCommunity, invalidateMemberSuspension } from '$lib/server/admin-rbac';
import type { PageServerLoad, Actions } from './$types';
import { isSiteAdminRole, isSiteStaffRole } from '$lib/role-labels';
import {
  REPORT_PRIORITIES,
  REPORT_MESSAGE_MAX,
  CLOSED_REPORT_STATUSES,
  UUID_RE,
  auditReport,
  canEditReportMessage,
  reportFilterSql
} from '$lib/server/report-tickets';

const REPORTS_PAGE = 100;
const MODERATION_TARGETS = ['COMMENT', 'USER'];

export const load: PageServerLoad = async ({ locals, url, platform }) => {
  if (!locals.user || !['ADMIN', 'MODERATOR', 'STAFF_SITE', 'EDITOR', 'GERENTE'].includes(locals.role || '')) {
    throw redirect(303, '/entrar?redirect=/admin/tickets');
  }

  // Failed queries used to become empty lists, so a schema mismatch showed every counter as 0 (B-032).
  const sqlFailures: string[] = [];
  const failed = (err: any) => {
    sqlFailures.push(String(err?.message || err));
    console.error('[TICKETS_SQL_FAIL]', err?.message || err);
    return { rows: [] as any[] };
  };

  const isAdmin = isSiteAdminRole(locals.role); // Líder or Moderador
  const canModerate = canModerateCommunity(locals.role);
  const isSiteManager = isSiteAdminRole(locals.role) || locals.role === 'GERENTE';
  const requestedTab = url.searchParams.get('tab') || 'relatorios';

  // Strict permission guard: non-admin users cannot access 'scans',
  // only ADMIN/MODERATOR can access 'moderacao', and non-managers cannot access 'obras'
  if (!isSiteManager && requestedTab === 'obras') {
    throw redirect(303, '/admin/tickets?tab=relatorios');
  }
  if (!isAdmin && requestedTab === 'scans') {
    throw redirect(303, '/admin/tickets?tab=relatorios');
  }
  if (!canModerate && requestedTab === 'moderacao') {
    throw redirect(303, '/admin/tickets?tab=relatorios');
  }

  const activeTab = (requestedTab === 'scans' && isAdmin)
    ? 'scans'
    : (requestedTab === 'moderacao' && canModerate)
    ? 'moderacao'
    : (requestedTab === 'obras' && isSiteManager)
    ? 'obras'
    : 'relatorios';

  const requestedStatus = url.searchParams.get('status');
  const defaultStatus = (activeTab === 'scans' || activeTab === 'obras') ? 'PENDING' : 'NOVO';
  const statusFilter = requestedStatus || defaultStatus;
  const typeFilter = url.searchParams.get('type') || 'ALL';
  const searchQuery = (url.searchParams.get('q') || '').trim().toLowerCase();

  // Keyset cursor for Relatórios: "<created_at ISO µs>|<id>" of the last row of the previous page.
  const cursorRaw = url.searchParams.get('antes') || '';
  const [cursorAt, cursorId] = cursorRaw.split('|');
  const cursor = cursorAt && UUID_RE.test(cursorId || '') && !Number.isNaN(Date.parse(cursorAt)) ? { at: cursorAt, id: cursorId } : null;

  const cacheKey = `${locals.role}:${activeTab}:${statusFilter}:${typeFilter}:${searchQuery}:${cursor ? cursorRaw : ''}`;
  return withSingleFlightCache(
    adminTicketsCache,
    adminTicketsFlights,
    cacheKey,
    15_000,
    async () => {
      // 1. Content Reports Query (Work & Chapter issues — only fetched when tab === 'relatorios')
      let rawReports: any[] = [];
      let reportsNextCursor: string | null = null;
      if (activeTab === 'relatorios') {
        let query = `
          SELECT 
            r.id, r.target_type, r.work_id, r.chapter_id, r.reason, r.details, r.status,
            r.resolution_notes, r.assigned_to, r.assigned_at, r.resolved_by, r.resolved_at,
            r.created_at, r.updated_at, COALESCE(to_jsonb(r)->>'priority', 'NORMAL') AS priority,
            to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at,
            CASE WHEN rep.id IS NOT NULL THEN json_build_object('id', rep.id, 'username', rep.username, 'display_name', rep.display_name, 'avatar_id', rep.avatar_id, 'avatar_crop', rep.avatar_crop) ELSE NULL END AS reporter,
            CASE WHEN ass.id IS NOT NULL THEN json_build_object('id', ass.id, 'username', ass.username, 'display_name', ass.display_name, 'avatar_id', ass.avatar_id, 'avatar_crop', ass.avatar_crop) ELSE NULL END AS assigned,
            CASE WHEN res.id IS NOT NULL THEN json_build_object('id', res.id, 'username', res.username, 'display_name', res.display_name, 'avatar_id', res.avatar_id, 'avatar_crop', res.avatar_crop) ELSE NULL END AS resolver,
            CASE WHEN w.id IS NOT NULL THEN json_build_object('id', w.id, 'title', w.title, 'slug', w.slug, 'cover_id', w.cover_id) ELSE NULL END AS work,
            CASE WHEN ch.id IS NOT NULL THEN json_build_object('id', ch.id, 'number', ch.number, 'display_number', ch.display_number, 'title', ch.title, 'work_id', ch.work_id, 'works', CASE WHEN w2.id IS NOT NULL THEN json_build_object('id', w2.id, 'title', w2.title, 'slug', w2.slug, 'cover_id', w2.cover_id) ELSE NULL END) ELSE NULL END AS chapter
          FROM public.reports r
          LEFT JOIN public.members rep ON rep.id = r.reporter_id
          LEFT JOIN public.members ass ON ass.id = r.assigned_to
          LEFT JOIN public.members res ON res.id = r.resolved_by
          LEFT JOIN public.works w ON w.id = r.work_id
          LEFT JOIN public.chapters ch ON ch.id = r.chapter_id
          LEFT JOIN public.works w2 ON w2.id = ch.work_id
          WHERE true
        `;
        const params: any[] = [];
        query += reportFilterSql(params, statusFilter, typeFilter, searchQuery);
        if (cursor) {
          params.push(cursor.at, cursor.id);
          query += ` AND (r.created_at, r.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
        }
        params.push(REPORTS_PAGE + 1);
        query += ` ORDER BY r.created_at DESC, r.id DESC LIMIT $${params.length};`;
        const res = await executeYugabyteSql(query, params, platform?.env).catch(failed);
        rawReports = res.rows.slice(0, REPORTS_PAGE);
        const last = rawReports[rawReports.length - 1];
        reportsNextCursor = res.rows.length > REPORTS_PAGE && last ? `${last.cursor_at}|${last.id}` : null;
      }

      // 2. Scan Partner Requests Query (ADMIN ONLY — only fetched when tab === 'scans')
      let rawScans: any[] = [];
      if (isAdmin && activeTab === 'scans') {
        let query = `
          SELECT 
            p.*,
            CASE WHEN m.id IS NOT NULL THEN json_build_object('id', m.id, 'username', m.username, 'display_name', m.display_name, 'avatar_id', m.avatar_id, 'avatar_crop', m.avatar_crop) ELSE NULL END AS applicant,
            CASE WHEN ass.id IS NOT NULL THEN json_build_object('id', ass.id, 'username', ass.username, 'display_name', ass.display_name, 'avatar_id', ass.avatar_id, 'avatar_crop', ass.avatar_crop) ELSE NULL END AS assignee,
            CASE WHEN rev.id IS NOT NULL THEN json_build_object('id', rev.id, 'username', rev.username, 'display_name', rev.display_name, 'avatar_id', rev.avatar_id, 'avatar_crop', rev.avatar_crop) ELSE NULL END AS reviewer
          FROM public.scan_partner_requests p
          LEFT JOIN public.members m ON m.id = p.user_id
          LEFT JOIN public.members ass ON ass.id = p.assigned_to
          LEFT JOIN public.members rev ON rev.id = p.reviewed_by
          WHERE p.deleted_at IS NULL
        `;
        const params: any[] = [];
        if (statusFilter !== 'ALL') {
          if (statusFilter === 'PENDING') {
            query += ` AND p.status = 'PENDING' AND p.assigned_to IS NULL`;
          } else if (statusFilter === 'EM_ANALISE') {
            query += ` AND p.status = 'PENDING' AND p.assigned_to IS NOT NULL`;
          } else {
            params.push(statusFilter);
            query += ` AND p.status = $${params.length}`;
          }
        }
        query += ` ORDER BY p.created_at DESC LIMIT 100;`;
        const res = await executeYugabyteSql(query, params, platform?.env).catch(failed);
        rawScans = res.rows;
      }

      // 3. Moderation Reports Query (Comment & User issues, ADMIN/MODERATOR — only fetched when tab === 'moderacao')
      let rawModeration: any[] = [];
      let moderationNextCursor: string | null = null;
      if (canModerate && activeTab === 'moderacao') {
        let query = `
          SELECT 
            r.id, r.target_type, r.work_id, r.chapter_id, r.comment_id, r.reason, r.details, r.status,
            r.resolution_notes, r.assigned_to, r.assigned_at, r.resolved_by, r.resolved_at,
            r.created_at, r.updated_at,
            to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at,
            CASE WHEN rep.id IS NOT NULL THEN json_build_object('id', rep.id, 'username', rep.username, 'display_name', rep.display_name, 'avatar_id', rep.avatar_id, 'avatar_crop', rep.avatar_crop) ELSE NULL END AS reporter,
            CASE WHEN ass.id IS NOT NULL THEN json_build_object('id', ass.id, 'username', ass.username, 'display_name', ass.display_name, 'avatar_id', ass.avatar_id, 'avatar_crop', ass.avatar_crop) ELSE NULL END AS assigned,
            CASE WHEN res.id IS NOT NULL THEN json_build_object('id', res.id, 'username', res.username, 'display_name', res.display_name, 'avatar_id', res.avatar_id, 'avatar_crop', res.avatar_crop) ELSE NULL END AS resolver,
            CASE WHEN tu.id IS NOT NULL THEN json_build_object('id', tu.id, 'username', tu.username, 'display_name', tu.display_name, 'avatar_id', tu.avatar_id, 'avatar_crop', tu.avatar_crop) ELSE NULL END AS target_user,
            CASE WHEN c.id IS NOT NULL THEN json_build_object(
              'id', c.id, 'body', c.body, 'user_id', c.user_id, 'parent_id', c.parent_id, 'removed', c.removed, 'deleted', c.deleted, 'created_at', c.created_at,
              'author', CASE WHEN ca.id IS NOT NULL THEN json_build_object('id', ca.id, 'username', ca.username, 'display_name', ca.display_name, 'avatar_id', ca.avatar_id, 'avatar_crop', ca.avatar_crop) ELSE NULL END,
              'work', CASE WHEN cw.id IS NOT NULL THEN json_build_object('id', cw.id, 'title', cw.title, 'slug', cw.slug) ELSE NULL END,
              'chapter', CASE WHEN cch.id IS NOT NULL THEN json_build_object('id', cch.id, 'number', cch.number, 'display_number', cch.display_number, 'title', cch.title, 'works', CASE WHEN cchw.id IS NOT NULL THEN json_build_object('id', cchw.id, 'title', cchw.title, 'slug', cchw.slug) ELSE NULL END) ELSE NULL END
            ) ELSE NULL END AS comment
          FROM public.reports r
          LEFT JOIN public.members rep ON rep.id = r.reporter_id
          LEFT JOIN public.members ass ON ass.id = r.assigned_to
          LEFT JOIN public.members res ON res.id = r.resolved_by
          LEFT JOIN public.members tu ON tu.id = r.target_user_id
          LEFT JOIN public.comments c ON c.id = r.comment_id
          LEFT JOIN public.members ca ON ca.id = c.user_id
          LEFT JOIN public.works cw ON cw.id = c.work_id
          LEFT JOIN public.chapters cch ON cch.id = c.chapter_id
          LEFT JOIN public.works cchw ON cchw.id = cch.work_id
          WHERE r.deleted_at IS NULL AND r.target_type IN ('COMMENT', 'USER')
        `;
        const params: any[] = [];
        if (statusFilter !== 'ALL') {
          params.push(statusFilter);
          query += ` AND r.status = $${params.length}`;
        }
        if (MODERATION_TARGETS.includes(typeFilter)) {
          params.push(typeFilter);
          query += ` AND r.target_type = $${params.length}`;
        }
        if (searchQuery && UUID_RE.test(searchQuery)) {
          params.push(searchQuery);
          query += ` AND (r.id = $${params.length}::uuid OR r.comment_id = $${params.length}::uuid OR r.target_user_id = $${params.length}::uuid)`;
        } else if (searchQuery) {
          // Reason, comment text and the reported person's name; never the reporter's.
          params.push(`%${searchQuery.replace(/[\\%_]/g, (c) => '\\' + c)}%`);
          const n = params.length;
          query += ` AND (r.reason ILIKE $${n} OR r.details ILIKE $${n} OR c.body ILIKE $${n} OR tu.username ILIKE $${n} OR ca.username ILIKE $${n})`;
        }
        if (cursor) {
          params.push(cursor.at, cursor.id);
          query += ` AND (r.created_at, r.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
        }
        params.push(REPORTS_PAGE + 1);
        query += ` ORDER BY r.created_at DESC, r.id DESC LIMIT $${params.length};`;
        const res = await executeYugabyteSql(query, params, platform?.env).catch(failed);
        rawModeration = res.rows.slice(0, REPORTS_PAGE);
        const last = rawModeration[rawModeration.length - 1];
        moderationNextCursor = res.rows.length > REPORTS_PAGE && last ? `${last.cursor_at}|${last.id}` : null;
      }

      // 4. Scan Work Requests Query (SITE MANAGERS: ADMIN OR GERENTE — only fetched when tab === 'obras')
      let rawWorkRequests: any[] = [];
      if (isSiteManager && activeTab === 'obras') {
        let query = `
          SELECT 
            r.id, r.scan_id, r.work_id, r.user_id, r.message, r.status,
            r.reviewed_by, r.reviewed_at, r.rejection_reason, r.created_at,
            jsonb_build_object(
              'id', s.id,
              'name', s.name,
              'slug', s.slug,
              'logo_id', s.logo_id,
              'is_official', s.is_official
            ) AS scan,
            jsonb_build_object(
              'id', w.id,
              'title', w.title,
              'slug', w.slug,
              'cover_id', w.cover_id,
              'kind', w.kind,
              'status', w.status,
              'author', w.author
            ) AS work,
            jsonb_build_object(
              'id', m.id,
              'username', m.username,
              'display_name', m.display_name,
              'avatar_id', m.avatar_id,
              'avatar_crop', m.avatar_crop
            ) AS requester,
            (
              SELECT sm.role FROM public.scan_members sm
              WHERE sm.scan_id = r.scan_id AND sm.user_id = r.user_id
              LIMIT 1
            ) AS requester_role,
            CASE WHEN rev.id IS NOT NULL THEN jsonb_build_object(
              'id', rev.id,
              'username', rev.username,
              'display_name', rev.display_name,
              'avatar_id', rev.avatar_id,
              'avatar_crop', rev.avatar_crop
            ) ELSE NULL END AS reviewer,
            COALESCE((
              SELECT jsonb_agg(jsonb_build_object(
                'id', es.id,
                'name', es.name,
                'slug', es.slug,
                'is_primary', ews.is_primary,
                'status', ews.status
              ))
              FROM public.work_scans ews
              JOIN public.scans es ON es.id = ews.scan_id
              WHERE ews.work_id = r.work_id
            ), '[]'::jsonb) AS existing_work_scans
          FROM public.scan_project_requests r
          JOIN public.scans s ON s.id = r.scan_id
          JOIN public.works w ON w.id = r.work_id
          JOIN public.members m ON m.id = r.user_id
          LEFT JOIN public.members rev ON rev.id = r.reviewed_by
          WHERE 1=1
        `;
        const params: any[] = [];
        if (statusFilter !== 'ALL') {
          params.push(statusFilter);
          query += ` AND r.status = $${params.length}`;
        }
        if (searchQuery) {
          params.push(`%${searchQuery}%`);
          query += ` AND (s.name ILIKE $${params.length} OR w.title ILIKE $${params.length} OR m.username ILIKE $${params.length} OR m.display_name ILIKE $${params.length})`;
        }
        query += ` ORDER BY r.created_at DESC LIMIT 100;`;
        const res = await executeYugabyteSql(query, params, platform?.env).catch(failed);
        rawWorkRequests = res.rows || [];
      }

      // 5. Overall counts for badges and stats
      const [allReportsRes, allScansRes, allWorkRequestsRes] = await Promise.all([
        executeYugabyteSql(`SELECT id, status, target_type, assigned_to FROM public.reports WHERE deleted_at IS NULL;`, [], platform?.env).catch(failed),
        isAdmin ? executeYugabyteSql(`SELECT id, status, assigned_to FROM public.scan_partner_requests WHERE deleted_at IS NULL;`, [], platform?.env).catch(failed) : Promise.resolve({ rows: [] }),
        isSiteManager ? executeYugabyteSql(`SELECT id, status FROM public.scan_project_requests;`, [], platform?.env).catch(failed) : Promise.resolve({ rows: [] })
      ]);

      const allReportsMeta = allReportsRes.rows || [];
      const allScansMeta = allScansRes.rows || [];
      const allWorkRequestsMeta = allWorkRequestsRes.rows || [];

      // Categorize counts
      const contentReportsList = allReportsMeta.filter((r: any) => !['COMMENT', 'USER'].includes(r.target_type));
      const moderationReportsList = allReportsMeta.filter((r: any) => ['COMMENT', 'USER'].includes(r.target_type));

      const contentStatusCounts = {
        NOVO: contentReportsList.filter((r: any) => r.status === 'NOVO').length,
        EM_ANALISE: contentReportsList.filter((r: any) => r.status === 'EM_ANALISE').length,
        RESOLVIDO: contentReportsList.filter((r: any) => r.status === 'RESOLVIDO').length,
        REJEITADO: contentReportsList.filter((r: any) => r.status === 'REJEITADO').length,
        ALL: contentReportsList.length
      };

      const partnerStatusCounts = {
        PENDING: allScansMeta.filter((s: any) => s.status === 'PENDING' && !s.assigned_to).length,
        EM_ANALISE: allScansMeta.filter((s: any) => s.status === 'PENDING' && Boolean(s.assigned_to)).length,
        APPROVED: allScansMeta.filter((s: any) => s.status === 'APPROVED').length,
        REJECTED: allScansMeta.filter((s: any) => s.status === 'REJECTED').length,
        ALL: allScansMeta.length
      };

      const moderationStatusCounts = {
        NOVO: moderationReportsList.filter((r: any) => r.status === 'NOVO').length,
        EM_ANALISE: moderationReportsList.filter((r: any) => r.status === 'EM_ANALISE').length,
        RESOLVIDO: moderationReportsList.filter((r: any) => r.status === 'RESOLVIDO').length,
        REJEITADO: moderationReportsList.filter((r: any) => r.status === 'REJEITADO').length,
        ALL: moderationReportsList.length
      };

      const workRequestStatusCounts = {
        PENDING: allWorkRequestsMeta.filter((s: any) => s.status === 'PENDING').length,
        APPROVED: allWorkRequestsMeta.filter((s: any) => s.status === 'APPROVED').length,
        REJECTED: allWorkRequestsMeta.filter((s: any) => s.status === 'REJECTED').length,
        CANCELLED: allWorkRequestsMeta.filter((s: any) => s.status === 'CANCELLED').length,
        ALL: allWorkRequestsMeta.length
      };

      // Enrich Content Reports with specific Work, Chapter, and Page context
      const enrichedReports = rawReports.map((rep: any) => {
        const pageMatch = rep.details?.match(/\[Página\s+(\d+)\]/i) || rep.details?.match(/\bp[áa]gina\s+(\d+)\b/i);
        const pageNumber = pageMatch ? parseInt(pageMatch[1], 10) : null;
        const cleanDetails = rep.details ? rep.details.replace(/^\[Página\s+\d+\]\s*/i, '').trim() : '';

        const effectiveWork = rep.chapter?.works || rep.work;
        const workTitle = effectiveWork?.title || (rep.target_type === 'CHAPTER' ? 'Obra do Capítulo' : 'Obra do Catálogo');
        const workSlug = effectiveWork?.slug || '';
        const coverId = effectiveWork?.cover_id || null;

        let chapterDisplay: string | null = null;
        let chapterTitle: string | null = null;
        let problemLink = '';

        if (rep.target_type === 'CHAPTER') {
          if (rep.chapter) {
            const num = rep.chapter.display_number ?? rep.chapter.number;
            chapterDisplay = num !== null && num !== undefined ? `${num}` : 'Especial';
            chapterTitle = rep.chapter.title || null;
            const pageParam = pageNumber ? `?page=${pageNumber}#pagina-${pageNumber}` : '';
            problemLink = `/ler/${rep.chapter.id}${pageParam}`;
          } else if (effectiveWork?.slug) {
            problemLink = `/obra/${effectiveWork.slug}`;
          }
        } else if (rep.target_type === 'WORK') {
          if (effectiveWork?.slug) {
            problemLink = `/obra/${effectiveWork.slug}`;
          }
        }

        return {
          ...rep,
          workTitle,
          workSlug,
          coverId,
          chapterDisplay,
          chapterTitle,
          pageNumber,
          cleanDetails: cleanDetails || rep.details || '',
          problemLink
        };
      });

      // Group Content Reports into clusters
      const clustersMap = new Map<string, any>();
      for (const rep of enrichedReports) {
        let key = `SINGLE:${rep.id}`;
        let clusterTitle = rep.workTitle;
        const link = rep.problemLink;
        const coverId = rep.coverId;

        if (rep.target_type === 'CHAPTER' && rep.chapter) {
          key = `CHAPTER:${rep.chapter.id}`;
          clusterTitle = `${rep.workTitle} — Cap. ${rep.chapterDisplay}${rep.chapterTitle ? ` (${rep.chapterTitle})` : ''}`;
        } else if (rep.target_type === 'WORK' && rep.work) {
          key = `WORK:${rep.work.id}`;
          clusterTitle = `Obra: ${rep.workTitle}`;
        }

        let cluster = clustersMap.get(key);
        if (!cluster) {
          cluster = {
            clusterKey: key,
            targetType: rep.target_type,
            targetTitle: clusterTitle,
            workTitle: rep.workTitle,
            chapterDisplay: rep.chapterDisplay,
            targetLink: link,
            coverId,
            count: 0,
            newCount: 0,
            status: rep.status,
            latestCreatedAt: rep.created_at,
            assigned: rep.assigned,
            assigned_at: rep.assigned_at,
            resolver: rep.resolver,
            resolved_at: rep.resolved_at,
            reasons: [],
            reportIds: [],
            reports: []
          };
          clustersMap.set(key, cluster);
        }

        if (!cluster.assigned && rep.assigned) {
          cluster.assigned = rep.assigned;
          cluster.assigned_at = rep.assigned_at;
        }
        if (!cluster.resolver && rep.resolver) {
          cluster.resolver = rep.resolver;
          cluster.resolved_at = rep.resolved_at;
        }

        cluster.count += 1;
        if (rep.status === 'NOVO') cluster.newCount += 1;
        if (!cluster.reasons.includes(rep.reason)) cluster.reasons.push(rep.reason);
        cluster.reportIds.push(rep.id);
        cluster.reports.push(rep);

        if (cluster.reports.some((r: any) => r.status === 'NOVO')) {
          cluster.status = 'NOVO';
        } else if (cluster.reports.some((r: any) => r.status === 'EM_ANALISE')) {
          cluster.status = 'EM_ANALISE';
        } else if (cluster.reports.every((r: any) => r.status === 'RESOLVIDO')) {
          cluster.status = 'RESOLVIDO';
        } else if (cluster.reports.every((r: any) => r.status === 'REJEITADO')) {
          cluster.status = 'REJEITADO';
        }
      }

      // Search runs in SQL (reportFilterSql), so a ticket-ID search is not dropped here.
      const clusters = Array.from(clustersMap.values());

      // Parse partner scan metadata
      const partnerRequests = rawScans.map((r: any) => ({
        ...r,
        meta: parsePartnerRequestMeta(r.sample_links)
      }));

      // Fetch parent comments for replies in moderation
      const parentCommentIds = rawModeration
        .map((r: any) => r.comment?.parent_id)
        .filter((id: string | null | undefined): id is string => Boolean(id));

      const parentCommentsMap = new Map<string, any>();
      if (parentCommentIds.length > 0) {
        const parentRes = await executeYugabyteSql(
          `SELECT 
             c.id, c.body, c.removed, c.created_at,
             CASE WHEN m.id IS NOT NULL THEN json_build_object('id', m.id, 'username', m.username, 'display_name', m.display_name, 'avatar_id', m.avatar_id, 'avatar_crop', m.avatar_crop) ELSE NULL END AS author
           FROM public.comments c
           LEFT JOIN public.members m ON m.id = c.user_id
           WHERE c.id = ANY($1::uuid[]);`,
          [parentCommentIds],
          platform?.env
        ).catch(failed);
        for (const p of parentRes.rows) {
          parentCommentsMap.set(p.id, p);
        }
      }

      // Fetch suspended status for users involved in moderation
      const userIdsToCheck = rawModeration
        .map((r: any) => r.comment?.user_id || r.target_user?.id)
        .filter((id: string | null | undefined): id is string => Boolean(id));

      const suspendedMap = new Map<string, boolean>();
      if (userIdsToCheck.length > 0) {
        const roleRes = await executeYugabyteSql(
          `SELECT user_id, suspended FROM public.access_roles WHERE user_id = ANY($1::uuid[]);`,
          [userIdsToCheck],
          platform?.env
        ).catch(failed);
        for (const role of roleRes.rows) {
          suspendedMap.set(role.user_id, Boolean(role.suspended));
        }
      }

      // Enrich moderation reports
      let enrichedModeration = rawModeration.map((r: any) => {
        const comm = r.comment;
        const authorId = comm?.user_id || r.target_user?.id;
        const isAuthorSuspended = authorId ? suspendedMap.get(authorId) || false : false;

        let parentComment = null;
        if (comm?.parent_id) {
          parentComment = parentCommentsMap.get(comm.parent_id) || null;
        }

        let siteLink = '';
        let locationLabel = 'Conteúdo Geral';
        let workTitle = '';
        let chapterDisplay = '';

        if (comm?.chapter) {
          workTitle = comm.chapter.works?.title || 'Obra';
          chapterDisplay = comm.chapter.display_number ?? comm.chapter.number ?? '';
          locationLabel = `${workTitle} — Cap. ${chapterDisplay}`;
          siteLink = `/ler/${comm.chapter.id}#comment-${comm.id}`;
        } else if (comm?.work) {
          workTitle = comm.work.title || 'Obra';
          locationLabel = `Obra: ${workTitle}`;
          siteLink = `/obra/${comm.work.slug}#comment-${comm.id}`;
        }

        let visibilityStatus: 'VISIBLE' | 'HIDDEN' | 'DELETED';
        if (!comm || comm.deleted) {
          visibilityStatus = 'DELETED';
        } else if (comm.removed) {
          visibilityStatus = 'HIDDEN';
        } else {
          visibilityStatus = 'VISIBLE';
        }

        return {
          ...r,
          parentComment,
          isAuthorSuspended,
          siteLink,
          locationLabel,
          workTitle,
          chapterDisplay,
          visibilityStatus
        };
      });

      if (searchQuery) {
        enrichedModeration = enrichedModeration.filter((m: any) =>
          m.reason?.toLowerCase().includes(searchQuery) ||
          m.details?.toLowerCase().includes(searchQuery) ||
          m.comment?.body?.toLowerCase().includes(searchQuery) ||
          m.comment?.author?.username?.toLowerCase().includes(searchQuery) ||
          m.comment?.author?.display_name?.toLowerCase().includes(searchQuery) ||
          m.locationLabel?.toLowerCase().includes(searchQuery)
        );
      }

      const pendingReportsCount = contentStatusCounts.NOVO + contentStatusCounts.EM_ANALISE;
      const pendingScansCount = partnerStatusCounts.PENDING;
      const pendingModerationCount = moderationStatusCounts.NOVO + moderationStatusCounts.EM_ANALISE;
      const pendingWorkRequestsCount = workRequestStatusCounts.PENDING;
      const totalTicketsCount = pendingReportsCount + (isAdmin ? pendingScansCount : 0) + (canModerate ? pendingModerationCount : 0) + (isSiteManager ? pendingWorkRequestsCount : 0);

      return {
        ticketsQueryFailed: sqlFailures.length > 0,
        fetchedAt: new Date().toISOString(),
        isAdmin,
        canModerate,
        isSiteManager,
        activeTab,
        statusFilter,
        typeFilter,
        searchQuery,
        reportsNextCursor,
        reportsPaged: Boolean(cursor),
        contentReports: enrichedReports,
        clusters,
        contentStatusCounts,
        partnerRequests,
        partnerStatusCounts,
        moderationReports: enrichedModeration,
        moderationStatusCounts,
        moderationNextCursor,
        workRequests: rawWorkRequests,
        workRequestStatusCounts,
        ticketStats: {
          totalTicketsCount,
          pendingReportsCount,
          pendingScansCount,
          pendingModerationCount,
          pendingWorkRequestsCount
        }
      };
    }
  );
};

export const actions: Actions = {
  updateReportStatus: async ({ request, locals, platform }) => {
    if (!locals.user || !isSiteStaffRole(locals.role)) {
      return fail(403, { error: 'Não autorizado.' });
    }

    const formData = await request.formData();
    const reportId = formData.get('reportId') as string;
    const newStatus = formData.get('status') as string;
    const notes = (formData.get('notes') as string || '').trim();

    if (!reportId || !['NOVO', 'EM_ANALISE', 'RESOLVIDO', 'REJEITADO'].includes(newStatus)) {
      return fail(400, { error: 'Status ou id inválidos.' });
    }

    const repRes = await executeYugabyteSql(
      `SELECT id, reporter_id, target_type, assigned_to, status, resolved_by, resolved_at, resolution_notes
         FROM public.reports WHERE id = $1 AND deleted_at IS NULL LIMIT 1;`,
      [reportId],
      platform?.env
    ).catch(() => ({ rows: [] }));

    const rep = repRes.rows[0];
    if (!rep) {
      return fail(404, { error: 'Relatório não encontrado.' });
    }
    if (MODERATION_TARGETS.includes(rep.target_type) && !canModerateCommunity(locals.role)) {
      return fail(403, { error: 'Denúncias de comentário/usuário são decididas só por Líder ou Moderador.' });
    }

    // MANDATORY WORKFLOW GUARD: Must assume ticket before issuing a verdict (resolving/rejecting)
    if (newStatus === 'RESOLVIDO' || newStatus === 'REJEITADO') {
      if (!rep.assigned_to) {
        return fail(400, { error: 'Você precisa assumir este ticket antes de emitir um veredito (Resolver ou Rejeitar).' });
      }
      if (rep.assigned_to !== locals.user.id && !isSiteAdminRole(locals.role)) {
        return fail(403, { error: 'Apenas o operador responsável pode resolver ou rejeitar este ticket.' });
      }
    }

    let resolvedBy = null;
    let resolvedAt = null;
    if (newStatus === 'RESOLVIDO' || newStatus === 'REJEITADO') {
      resolvedBy = locals.user.id;
      resolvedAt = new Date().toISOString();
    }
    let assignedTo = rep.assigned_to;
    let assignedAt = null;
    if (newStatus === 'EM_ANALISE') {
      assignedTo = locals.user.id;
      assignedAt = new Date().toISOString();
    }

    // Reopening (closed → open) clears the verdict on the row; the previous verdict stays in the audit event.
    const reopening = CLOSED_REPORT_STATUSES.includes(rep.status) && !CLOSED_REPORT_STATUSES.includes(newStatus);
    const updated = await executeYugabyteSql(
      `UPDATE public.reports
       SET status = $1,
           resolution_notes = COALESCE($2, resolution_notes),
           resolved_by = CASE WHEN $8::boolean THEN NULL ELSE COALESCE($3, resolved_by) END,
           resolved_at = CASE WHEN $8::boolean THEN NULL ELSE COALESCE($4::timestamptz, resolved_at) END,
           assigned_to = COALESCE($5, assigned_to),
           assigned_at = COALESCE($6::timestamptz, assigned_at),
           updated_at = now()
       WHERE id = $7 AND status = $9 RETURNING id;`,
      [newStatus, notes || null, resolvedBy, resolvedAt, assignedTo, assignedAt, reportId, reopening, rep.status],
      platform?.env
    );
    // Optimistic check: someone else changed the status between our read and this write.
    if (!updated.rows[0]) return fail(409, { error: 'Este ticket acabou de ser alterado por outra pessoa. Recarregue a página.' });
    await auditReport(platform?.env, locals.user.id, reopening ? 'report_reopen' : 'report_status', reportId, {
      from: rep.status,
      to: newStatus,
      ...(notes ? { notes } : {}),
      ...(reopening
        ? { previous_resolved_by: rep.resolved_by, previous_resolved_at: rep.resolved_at, previous_resolution_notes: rep.resolution_notes }
        : {})
    });

    if (rep?.reporter_id && rep.status !== newStatus) {
      try {
        const statusLabel = newStatus === 'RESOLVIDO' ? 'resolvido' : newStatus === 'EM_ANALISE' ? 'em análise' : newStatus === 'REJEITADO' ? 'encerrado' : 'atualizado';
        await executeYugabyteSql(
          `INSERT INTO public.notifications (user_id, kind, body, href, dedupe_key)
           VALUES ($1, 'report', $2, '/notificacoes', $3)
           ON CONFLICT DO NOTHING;`,
          [rep.reporter_id, `Seu relatório sobre o item foi marcado como ${statusLabel} pela equipe editorial.`, `report:${reportId}:${newStatus}`],
          platform?.env
        );
      } catch { /* best effort */ }
    }

    invalidateAdminTicketsCache();
    return { success: true };
  },

  resolveBatchReports: async ({ request, locals, platform }) => {
    if (!locals.user || !isSiteStaffRole(locals.role)) {
      return fail(403, { error: 'Não autorizado.' });
    }

    const formData = await request.formData();
    const rawIds = formData.get('reportIds') as string;
    const newStatus = formData.get('status') as string;
    const notes = (formData.get('notes') as string || '').trim();

    const reportIds = rawIds ? rawIds.split(',').map(s => s.trim()).filter(Boolean) : [];
    if (reportIds.length === 0 || !['NOVO', 'EM_ANALISE', 'RESOLVIDO', 'REJEITADO'].includes(newStatus)) {
      return fail(400, { error: 'Requisição inválida.' });
    }

    const repsRes = await executeYugabyteSql(
      `SELECT id, reporter_id, assigned_to FROM public.reports WHERE id = ANY($1::uuid[]);`,
      [reportIds],
      platform?.env
    ).catch(() => ({ rows: [] }));

    const reps = repsRes.rows;
    if (!reps || reps.length === 0) {
      return fail(404, { error: 'Relatórios não encontrados.' });
    }

    if (newStatus === 'RESOLVIDO' || newStatus === 'REJEITADO') {
      const unassigned = reps.find((r: any) => !r.assigned_to);
      if (unassigned) {
        return fail(400, { error: 'Todos os tickets do lote precisam ser assumidos antes de emitir um veredito.' });
      }
      const otherAssigned = reps.find((r: any) => r.assigned_to !== locals.user.id);
      if (otherAssigned && !isSiteAdminRole(locals.role)) {
        return fail(403, { error: 'Você só pode resolver relatórios atribuídos a você.' });
      }
    }

    let resolvedBy = null;
    let resolvedAt = null;
    if (newStatus === 'RESOLVIDO' || newStatus === 'REJEITADO') {
      resolvedBy = locals.user.id;
      resolvedAt = new Date().toISOString();
    }
    let assignedTo = null;
    let assignedAt = null;
    if (newStatus === 'EM_ANALISE') {
      assignedTo = locals.user.id;
      assignedAt = new Date().toISOString();
    }

    await executeYugabyteSql(
      `UPDATE public.reports
       SET status = $1,
           resolution_notes = COALESCE($2, resolution_notes),
           resolved_by = COALESCE($3, resolved_by),
           resolved_at = COALESCE($4::timestamptz, resolved_at),
           assigned_to = COALESCE($5, assigned_to),
           assigned_at = COALESCE($6::timestamptz, assigned_at),
           updated_at = now()
       WHERE id = ANY($7::uuid[]);`,
      [newStatus, notes || null, resolvedBy, resolvedAt, assignedTo, assignedAt, reportIds],
      platform?.env
    );
    for (const r of reps) {
      await auditReport(platform?.env, locals.user.id, 'report_status', r.id, { to: newStatus, batch: reportIds.length, ...(notes ? { notes } : {}) });
    }

    if (reps && reps.length > 0) {
      try {
        const statusLabel = newStatus === 'RESOLVIDO' ? 'resolvido' : newStatus === 'EM_ANALISE' ? 'em análise' : newStatus === 'REJEITADO' ? 'encerrado' : 'atualizado';
        for (const r of reps) {
          if (r.reporter_id) {
            await executeYugabyteSql(
              `INSERT INTO public.notifications (user_id, kind, body, href, dedupe_key)
               VALUES ($1, 'report', $2, '/notificacoes', $3)
               ON CONFLICT DO NOTHING;`,
              [r.reporter_id, `Seu relatório foi marcado como ${statusLabel} pela equipe editorial.`, `report:${r.id}:${newStatus}`],
              platform?.env
            );
          }
        }
      } catch { /* best effort */ }
    }

    invalidateAdminTicketsCache();
    return { success: true, count: reportIds.length };
  },

  // ── M20: priority, assignment and conversation on content reports ─────────────────────────────
  setReportPriority: async ({ request, locals, platform }) => {
    if (!locals.user || !isSiteStaffRole(locals.role)) return fail(403, { error: 'Seu cargo não pode alterar tickets.' });
    const form = await request.formData();
    const reportId = String(form.get('reportId') || '');
    const priority = String(form.get('priority') || '');
    if (!UUID_RE.test(reportId) || !(REPORT_PRIORITIES as readonly string[]).includes(priority)) {
      return fail(400, { error: 'Prioridade ou ticket inválidos.' });
    }
    try {
      const { rows } = await executeYugabyteSql(
        `UPDATE public.reports r SET priority = $1, updated_at = now()
           FROM (SELECT id, priority AS old FROM public.reports WHERE id = $2 AND deleted_at IS NULL FOR UPDATE) o
          WHERE r.id = o.id AND o.old IS DISTINCT FROM $1
        RETURNING o.old;`,
        [priority, reportId],
        platform?.env
      );
      if (rows[0]) {
        await auditReport(platform?.env, locals.user.id, 'report_priority', reportId, { from: rows[0].old, to: priority });
        invalidateAdminTicketsCache();
      }
      return { success: true, priorityChanged: Boolean(rows[0]) };
    } catch (e: any) {
      console.error('[REPORT_PRIORITY_FAIL]', e?.message || e);
      return fail(503, { error: 'Prioridade indisponível: o banco ainda não recebeu a atualização dos tickets.' });
    }
  },

  assignReport: async ({ request, locals, platform }) => {
    // Assigning to someone else is a ticket override: Líder/Moderador only (Staff use "Assumir").
    if (!locals.user || !isSiteAdminRole(locals.role)) {
      return fail(403, { error: 'Só Líder ou Moderador podem atribuir tickets a outra pessoa.' });
    }
    const form = await request.formData();
    const reportId = String(form.get('reportId') || '');
    const assigneeId = String(form.get('assigneeId') || '');
    if (!UUID_RE.test(reportId) || !UUID_RE.test(assigneeId)) return fail(400, { error: 'Ticket ou responsável inválidos.' });

    const staff = await executeYugabyteSql(
      `SELECT 1 FROM public.access_roles WHERE user_id = $1 AND role = ANY($2::text[]) AND NOT COALESCE(suspended, false)`,
      [assigneeId, ['ADMIN', 'MODERATOR', 'STAFF_SITE', 'EDITOR']],
      platform?.env
    );
    if (!staff.rows[0]) return fail(400, { error: 'Essa pessoa não é Staff ativa do site.' });

    const { rows } = await executeYugabyteSql(
      `UPDATE public.reports r
          SET assigned_to = $1, assigned_at = now(), updated_at = now(),
              status = CASE WHEN r.status = 'NOVO' THEN 'EM_ANALISE' ELSE r.status END
         FROM (SELECT id, assigned_to AS old FROM public.reports WHERE id = $2 AND deleted_at IS NULL FOR UPDATE) o
        WHERE r.id = o.id AND r.status NOT IN ('RESOLVIDO', 'REJEITADO')
      RETURNING o.old;`,
      [assigneeId, reportId],
      platform?.env
    );
    if (!rows[0]) return fail(409, { error: 'Ticket não encontrado ou já encerrado. Reabra antes de atribuir.' });
    await auditReport(platform?.env, locals.user.id, 'report_assign', reportId, { from: rows[0].old, to: assigneeId });
    invalidateAdminTicketsCache();
    return { success: true };
  },

  replyReport: async ({ request, locals, platform }) => {
    if (!locals.user || !isSiteStaffRole(locals.role)) return fail(403, { error: 'Seu cargo não pode responder tickets.' });
    const form = await request.formData();
    const reportId = String(form.get('reportId') || '');
    const visibility = String(form.get('visibility') || '');
    const body = String(form.get('body') || '').trim();
    if (!UUID_RE.test(reportId) || !['PUBLIC', 'INTERNAL'].includes(visibility)) return fail(400, { error: 'Dados inválidos.' });
    if (!body || body.length > REPORT_MESSAGE_MAX) {
      return fail(400, { error: `Escreva entre 1 e ${REPORT_MESSAGE_MAX} caracteres.` });
    }
    const rep = await executeYugabyteSql(
      `SELECT reporter_id, target_type FROM public.reports WHERE id = $1 AND deleted_at IS NULL`,
      [reportId],
      platform?.env
    );
    if (!rep.rows[0]) return fail(404, { error: 'Ticket não encontrado.' });
    if (MODERATION_TARGETS.includes(rep.rows[0].target_type) && !canModerateCommunity(locals.role)) {
      return fail(403, { error: 'Denúncias de comentário/usuário são tratadas só por Líder ou Moderador.' });
    }
    let messageId: string;
    try {
      const ins = await executeYugabyteSql(
        `INSERT INTO public.report_messages (report_id, author_id, visibility, body) VALUES ($1, $2, $3, $4) RETURNING id;`,
        [reportId, locals.user.id, visibility, body],
        platform?.env
      );
      messageId = ins.rows[0].id;
    } catch (e: any) {
      console.error('[REPORT_REPLY_FAIL]', e?.message || e);
      return fail(503, { error: 'Conversa indisponível: o banco ainda não recebeu a atualização dos tickets.' });
    }
    await auditReport(platform?.env, locals.user.id, 'report_message_add', reportId, { message_id: messageId, visibility });
    // Only public replies reach the reporter (in-app; this kind has no e-mail). Internal notes never leave the panel.
    if (visibility === 'PUBLIC' && rep.rows[0].reporter_id) {
      const preview = body.length > 200 ? body.slice(0, 199) + '…' : body;
      await executeYugabyteSql(
        `INSERT INTO public.notifications (user_id, kind, body, href, dedupe_key) VALUES ($1, 'report', $2, '/notificacoes', $3)
         ON CONFLICT DO NOTHING;`,
        [rep.rows[0].reporter_id, `A equipe respondeu ao seu relatório: ${preview}`, `report:${reportId}:msg:${messageId}`],
        platform?.env
      ).catch((e: any) => console.error('[REPORT_REPLY_NOTIFY_FAIL]', e?.message || e));
    }
    invalidateAdminTicketsCache();
    return { success: true, messageId };
  },

  editReportMessage: async ({ request, locals, platform }) => {
    if (!locals.user || !isSiteStaffRole(locals.role)) return fail(403, { error: 'Seu cargo não pode editar mensagens.' });
    const form = await request.formData();
    const messageId = String(form.get('messageId') || '');
    const body = String(form.get('body') || '').trim();
    if (!UUID_RE.test(messageId)) return fail(400, { error: 'Mensagem inválida.' });
    if (!body || body.length > REPORT_MESSAGE_MAX) return fail(400, { error: `Escreva entre 1 e ${REPORT_MESSAGE_MAX} caracteres.` });
    const cur = await executeYugabyteSql(
      `SELECT m.report_id, m.author_id, m.body, m.created_at, m.deleted_at, r.status
         FROM public.report_messages m JOIN public.reports r ON r.id = m.report_id WHERE m.id = $1`,
      [messageId],
      platform?.env
    ).catch(() => ({ rows: [] as any[] }));
    const msg = cur.rows[0];
    if (!msg) return fail(404, { error: 'Mensagem não encontrada.' });
    if (!canEditReportMessage(msg, locals.user.id, msg.status)) {
      return fail(403, { error: 'Só quem escreveu pode editar, até 15 minutos depois e com o ticket aberto.' });
    }
    // The window is re-checked in the UPDATE so a request that crosses the deadline cannot slip through.
    const upd = await executeYugabyteSql(
      `UPDATE public.report_messages SET body = $1, edited_at = now()
        WHERE id = $2 AND author_id = $3 AND deleted_at IS NULL AND created_at > now() - interval '15 minutes' RETURNING id;`,
      [body, messageId, locals.user.id],
      platform?.env
    );
    if (!upd.rows[0]) return fail(409, { error: 'O prazo de edição acabou.' });
    if (msg.body !== body) {
      await auditReport(platform?.env, locals.user.id, 'report_message_edit', msg.report_id, { message_id: messageId, previous_body: msg.body });
    }
    invalidateAdminTicketsCache();
    return { success: true };
  },

  deleteReportMessage: async ({ request, locals, platform }) => {
    if (!locals.user || !isSiteStaffRole(locals.role)) return fail(403, { error: 'Seu cargo não pode remover mensagens.' });
    const form = await request.formData();
    const messageId = String(form.get('messageId') || '');
    if (!UUID_RE.test(messageId)) return fail(400, { error: 'Mensagem inválida.' });
    const isAdmin = isSiteAdminRole(locals.role);
    // Soft delete: authors remove their own messages, Líder/Moderador any; the text is kept in the audit event.
    const { rows } = await executeYugabyteSql(
      `UPDATE public.report_messages m SET deleted_at = now(), deleted_by = $2
         FROM (SELECT id, body AS old_body FROM public.report_messages WHERE id = $1 FOR UPDATE) o
        WHERE m.id = o.id AND m.deleted_at IS NULL AND (m.author_id = $2 OR $3::boolean)
      RETURNING m.report_id, m.visibility, o.old_body;`,
      [messageId, locals.user.id, isAdmin],
      platform?.env
    ).catch(() => ({ rows: [] as any[] }));
    if (!rows[0]) return fail(409, { error: 'Mensagem já removida ou você não pode removê-la.' });
    await auditReport(platform?.env, locals.user.id, 'report_message_delete', rows[0].report_id, {
      message_id: messageId,
      visibility: rows[0].visibility,
      previous_body: rows[0].old_body
    });
    invalidateAdminTicketsCache();
    return { success: true };
  },

  reviewScanPartner: async ({ request, locals, platform }) => {
    // STRICT ACCESS: Only global ADMIN can review Scan Partner applications
    if (!isSiteAdminRole(locals.role)) {
      return fail(403, { message: 'Acesso negado. Apenas Administradores Globais podem avaliar solicitações de scan.' });
    }

    const formData = await request.formData();
    const requestId = formData.get('request_id') as string;
    const actionType = formData.get('action') as string;
    const reason = (formData.get('reason') as string)?.trim() || null;

    if (!requestId || !['APPROVE', 'REJECT'].includes(actionType)) {
      return fail(400, { message: 'Dados de avaliação de parceria inválidos.' });
    }

    // 1. Fetch current request to know candidate details & meta
    const reqRes = await executeYugabyteSql(
      `SELECT * FROM public.scan_partner_requests WHERE id = $1 LIMIT 1;`,
      [requestId],
      platform?.env
    ).catch(() => ({ rows: [] }));

    const partnerReq = reqRes.rows[0];
    if (!partnerReq) {
      return fail(404, { message: 'Solicitação de parceria não encontrada.' });
    }

    // MANDATORY WORKFLOW GUARD: Must assume ticket before issuing a verdict (Approve/Reject)
    if (!partnerReq.assigned_to) {
      return fail(400, { message: 'Você precisa assumir esta candidatura antes de emitir um veredito (Aprovar ou Recusar).' });
    }
    if (partnerReq.assigned_to !== locals.user.id && !isSiteAdminRole(locals.role)) {
      return fail(403, { message: 'Apenas o operador responsável pode avaliar esta candidatura.' });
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
      console.error('[TICKETS_PARTNER_REVIEW_FAIL]', e?.message || e);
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
          type: 'SYSTEM_ANNOUNCEMENT',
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
          type: 'SYSTEM_ANNOUNCEMENT',
          title: 'Solicitação de Parceria de Scan',
          body: `Sua solicitação para a scan "${partnerReq.scan_name}" foi recusada pela administração.${reason ? ` Motivo: ${reason}` : ''}`,
          deepLink: '/scans/cadastrar'
        }, platform);
      } catch { /* best effort */ }
    }

    invalidateAdminTicketsCache();
    return { success: true, reviewedPartner: { scan_id: createdScanId } };
  },

  deleteReportAttachment: async ({ request, locals, platform }) => {
    // Evidence removal is a Líder/Moderador decision; the file stays in the vault and the row is soft-deleted.
    if (!locals.user || !isSiteAdminRole(locals.role)) return fail(403, { error: 'Só Líder ou Moderador podem excluir evidências.' });
    const form = await request.formData();
    const attachmentId = String(form.get('attachmentId') || '');
    const reason = String(form.get('reason') || '').trim();
    if (!UUID_RE.test(attachmentId)) return fail(400, { error: 'Anexo inválido.' });
    if (form.get('confirm') !== 'EXCLUIR') return fail(400, { error: 'Confirme a exclusão digitando EXCLUIR.' });
    if (reason.length < 3 || reason.length > 500) return fail(400, { error: 'Explique o motivo (3 a 500 caracteres).' });
    const { rows } = await executeYugabyteSql(
      `UPDATE public.report_attachments SET deleted_at = now(), deleted_by = $2
        WHERE id = $1 AND deleted_at IS NULL
      RETURNING report_id, original_filename, checksum, size;`,
      [attachmentId, locals.user.id],
      platform?.env
    );
    if (!rows[0]) return fail(409, { error: 'Anexo já excluído ou inexistente.' });
    await auditReport(platform?.env, locals.user.id, 'report_attachment_delete', rows[0].report_id, {
      attachment_id: attachmentId,
      file: rows[0].original_filename,
      checksum: rows[0].checksum,
      size: rows[0].size,
      reason
    });
    invalidateAdminTicketsCache();
    return { success: true };
  },

  moderateComment: async ({ request, locals, platform }) => {
    // STRICT ACCESS: Only Lider (ADMIN) and Moderador (MODERATOR) can execute community moderation
    if (!locals.user || !canModerateCommunity(locals.role)) {
      return fail(403, { message: 'Acesso negado. Apenas Líderes e Moderadores podem moderar a comunidade.' });
    }
    const user = locals.user;

    const formData = await request.formData();
    const reportId = String(formData.get('report_id') || '');
    const commentId = String(formData.get('comment_id') || '');
    const targetUserId = String(formData.get('target_user_id') || '');
    const actionType = String(formData.get('action') || '');
    const notes = String(formData.get('notes') || '').trim().slice(0, 1000);

    const COMMENT_ACTIONS = ['hide', 'unhide', 'delete'];
    const USER_ACTIONS = ['suspend_user', 'reactivate_user'];
    const VERDICT: Record<string, string | null> = {
      hide: 'RESOLVIDO', delete: 'RESOLVIDO', suspend_user: 'RESOLVIDO', resolve_report: 'RESOLVIDO',
      dismiss_report: 'REJEITADO', unhide: null, reactivate_user: null
    };
    if (!(actionType in VERDICT)) return fail(400, { message: 'Ação de moderação desconhecida.' });
    if (reportId && !UUID_RE.test(reportId)) return fail(400, { message: 'Denúncia inválida.' });
    if (!reportId && !COMMENT_ACTIONS.includes(actionType) && !USER_ACTIONS.includes(actionType)) {
      return fail(400, { message: 'Denúncia inválida.' });
    }
    if (COMMENT_ACTIONS.includes(actionType) && !UUID_RE.test(commentId)) return fail(400, { message: 'Comentário inválido.' });
    if (USER_ACTIONS.includes(actionType) && !UUID_RE.test(targetUserId)) return fail(400, { message: 'Usuário alvo inválido.' });

    type Outcome = { ok: true; suspensionTarget?: string } | { ok: false; status: number; message: string };
    const no = (status: number, message: string): Outcome => ({ ok: false, status, message });
    let outcome: Outcome;
    try {
      // One transaction with row locks: two moderators deciding the same report serialize, and the
      // second sees the closed status (409) instead of overwriting the first verdict.
      outcome = await withYugabyteTransaction(platform?.env, async (client): Promise<Outcome> => {
        let rep: any = null;
        if (reportId) {
          rep = (await client.query(
            `SELECT id, assigned_to, status, comment_id, target_user_id, reporter_id
               FROM public.reports WHERE id = $1::uuid AND deleted_at IS NULL FOR UPDATE`,
            [reportId]
          )).rows[0];
          if (!rep) return no(404, 'Denúncia não encontrada.');
          if (!rep.assigned_to) return no(400, 'Você precisa assumir esta denúncia antes de executar ações de moderação ou emitir um veredito.');
          if (rep.assigned_to !== user.id && !isSiteAdminRole(locals.role)) {
            return no(403, 'Apenas o moderador responsável pode executar decisões nesta denúncia.');
          }
          if (VERDICT[actionType] && CLOSED_REPORT_STATUSES.includes(rep.status)) {
            return no(409, 'Esta denúncia já foi decidida (talvez por outro moderador). Recarregue a página.');
          }
          if (commentId && rep.comment_id && rep.comment_id !== commentId) return no(400, 'O comentário não pertence a esta denúncia.');
        }

        const meta: Record<string, unknown> = { report_id: rep?.id ?? null, notes: notes || null };
        let notifyAuthor: { userId: string; body: string } | null = null;

        if (COMMENT_ACTIONS.includes(actionType)) {
          const c = (await client.query(
            `SELECT id, user_id, removed, COALESCE(deleted, false) AS deleted FROM public.comments WHERE id = $1::uuid FOR UPDATE`,
            [commentId]
          )).rows[0];
          if (!c) return no(404, 'Comentário não encontrado.');
          meta.comment_id = c.id;
          meta.comment_author_id = c.user_id;
          if (c.deleted) return no(409, 'Este comentário foi excluído e não pode mais ser alterado.');
          if (actionType === 'hide') {
            // A second report on an already hidden comment can still be closed; a bare repeat is a no-op conflict.
            if (c.removed && !rep) return no(409, 'O comentário já está oculto.');
            await client.query(`UPDATE public.comments SET removed = true, updated_at = now() WHERE id = $1::uuid`, [commentId]);
            notifyAuthor = { userId: c.user_id, body: 'Um comentário seu foi ocultado pela moderação por violar as regras da comunidade.' };
          } else if (actionType === 'unhide') {
            if (!c.removed) return no(409, 'O comentário já está visível.');
            await client.query(`UPDATE public.comments SET removed = false, updated_at = now() WHERE id = $1::uuid`, [commentId]);
          } else {
            await client.query(
              `UPDATE public.comments SET removed = true, deleted = true, deleted_at = now(), updated_at = now() WHERE id = $1::uuid`,
              [commentId]
            );
            // Other open reports on the same comment have nothing left to decide.
            const closed = await client.query(
              `UPDATE public.reports SET status = 'RESOLVIDO', resolution_notes = $1, resolved_by = $2, resolved_at = now(), updated_at = now()
                WHERE comment_id = $3::uuid AND deleted_at IS NULL AND status NOT IN ('RESOLVIDO', 'REJEITADO') AND id IS DISTINCT FROM $4::uuid
              RETURNING id`,
              ['Comentário excluído pela moderação (denúncia relacionada).', user.id, commentId, rep?.id ?? null]
            );
            meta.closed_related_reports = closed.rows.map((r: any) => r.id);
            notifyAuthor = { userId: c.user_id, body: 'Um comentário seu foi excluído pela moderação por violar as regras da comunidade.' };
          }
        }

        if (USER_ACTIONS.includes(actionType)) {
          if (rep?.target_user_id && rep.target_user_id !== targetUserId && !rep.comment_id) {
            return no(400, 'O usuário não corresponde à denúncia.');
          }
          const susp = await applyMemberSuspension(client, {
            actorId: user.id,
            actorRole: locals.role,
            targetUserId,
            suspended: actionType === 'suspend_user',
            reason: notes || (actionType === 'suspend_user' ? 'Usuário suspenso via fila de moderação.' : 'Conta reativada via fila de moderação.')
          });
          if (!susp.ok) return no(susp.status, susp.error);
          meta.target_user_id = targetUserId;
          if (actionType === 'reactivate_user') {
            notifyAuthor = { userId: targetUserId, body: 'Sua conta foi reativada pela moderação.' };
          }
        }

        const toStatus = rep ? VERDICT[actionType] : null;
        if (toStatus) {
          await client.query(
            `UPDATE public.reports SET status = $1, resolution_notes = $2, resolved_by = $3, resolved_at = now(), updated_at = now() WHERE id = $4::uuid`,
            [toStatus, notes || (toStatus === 'REJEITADO' ? 'Denúncia dispensada pela moderação.' : 'Ocorrência resolvida pela moderação.'), user.id, rep.id]
          );
          meta.from = rep.status;
          meta.to = toStatus;
          if (rep.reporter_id) {
            await client.query(
              `INSERT INTO public.notifications (user_id, kind, body, href, dedupe_key) VALUES ($1, 'report', $2, '/notificacoes', $3)
               ON CONFLICT DO NOTHING`,
              [
                rep.reporter_id,
                `Sua denúncia foi ${toStatus === 'RESOLVIDO' ? 'resolvida' : 'encerrada sem ação'} pela moderação.`,
                `report:${rep.id}:${toStatus}`
              ]
            );
          }
        }
        if (notifyAuthor) {
          await client.query(
            `INSERT INTO public.notifications (user_id, kind, body, href, dedupe_key) VALUES ($1, 'moderation', $2, '/notificacoes', $3)
             ON CONFLICT DO NOTHING`,
            [notifyAuthor.userId, notifyAuthor.body, `moderation:${actionType}:${commentId || targetUserId}:${Date.now()}`]
          );
        }

        // History is read by report id; without a report the event is keyed by the moderated comment/user.
        await client.query(
          `INSERT INTO public.audit_log (actor_id, action, target_id, metadata) VALUES ($1::uuid, $2, $3::uuid, $4::jsonb)`,
          [user.id, `moderation_${actionType}`, rep?.id || commentId || targetUserId, JSON.stringify(meta)]
        );
        return { ok: true, suspensionTarget: USER_ACTIONS.includes(actionType) ? targetUserId : undefined };
      });
    } catch (e: any) {
      console.error('[MODERATION_FAIL]', actionType, e?.message || e);
      return fail(503, { message: 'Não foi possível aplicar a moderação agora. Nada foi alterado; tente de novo.' });
    }

    if (!outcome.ok) return fail(outcome.status, { message: outcome.message });
    if (outcome.suspensionTarget) invalidateMemberSuspension(outcome.suspensionTarget);
    invalidateAdminTicketsCache();
    return { success: true, action: actionType };
  },

  claimTicket: async ({ request, locals, platform }) => {
    if (!locals.user || !['ADMIN', 'MODERATOR', 'STAFF_SITE', 'EDITOR'].includes(locals.role || '')) {
      return fail(403, { message: 'Não autorizado.' });
    }

    const formData = await request.formData();
    const ticketId = formData.get('ticket_id') as string;
    const ticketType = formData.get('ticket_type') as string;

    if (!ticketId || !ticketType) {
      return fail(400, { message: 'Dados incompletos para assumir ticket.' });
    }

    const isAdmin = isSiteAdminRole(locals.role); // Líder or Moderador
    const canMod = canModerateCommunity(locals.role);

    if (ticketType === 'scan' && !isAdmin) {
      return fail(403, { message: 'Apenas Líderes podem assumir solicitações de scan.' });
    }
    if (ticketType === 'moderation' && !canMod) {
      return fail(403, { message: 'Apenas Líderes e Moderadores podem assumir denúncias de moderação.' });
    }

    if (ticketType === 'scan') {
      const scanRes = await executeYugabyteSql(
        `SELECT id, assigned_to FROM public.scan_partner_requests WHERE id = $1 LIMIT 1;`,
        [ticketId],
        platform?.env
      ).catch(() => ({ rows: [] }));
      const current = scanRes.rows[0];

      if (!current) return fail(404, { message: 'Solicitação de scan não encontrada.' });
      if (current.assigned_to && current.assigned_to !== locals.user.id && !isAdmin) {
        return fail(409, { message: 'Este ticket já está sendo atendido por outro operador.' });
      }

      // The owner check is repeated inside the UPDATE: Postgres re-checks it on the locked row, so of two
      // operators claiming at once only one wins (B-037). ADMIN may take over a claimed ticket.
      const claimed = await executeYugabyteSql(
        `UPDATE public.scan_partner_requests SET assigned_to = $1, assigned_at = now()
         WHERE id = $2 AND (assigned_to IS NULL OR assigned_to = $1 OR $3::boolean);`,
        [locals.user.id, ticketId, isAdmin],
        platform?.env
      );
      if (!claimed.rowCount) {
        return fail(409, { message: 'Este ticket já está sendo atendido por outro operador.' });
      }

      try {
        await executeYugabyteSql(
          `INSERT INTO public.audit_log (actor_id, action, target_id, metadata) VALUES ($1, 'ticket_claim', $2, $3::jsonb);`,
          [locals.user.id, ticketId, JSON.stringify({ ticket_type: 'scan' })],
          platform?.env
        );
      } catch { /* best effort */ }

      invalidateAdminTicketsCache();
      return { success: true, action: 'claim', ticketId };
    } else {
      const ids = ticketId.split(',').map(s => s.trim()).filter(Boolean);
      if (ids.length === 0) return fail(400, { message: 'Nenhum ID de relatório fornecido.' });

      const repsRes = await executeYugabyteSql(
        `SELECT id, assigned_to, status FROM public.reports WHERE id = ANY($1::uuid[]);`,
        [ids],
        platform?.env
      ).catch(() => ({ rows: [] }));
      const currents = repsRes.rows;

      if (!currents || currents.length === 0) return fail(404, { message: 'Relatório não encontrado.' });
      
      const alreadyAssignedOther = currents.find((c: any) => c.assigned_to && c.assigned_to !== locals.user.id);
      if (alreadyAssignedOther && !isAdmin) {
        return fail(409, { message: 'Este ticket já está sendo atendido por outro operador.' });
      }

      const claimed = await executeYugabyteSql(
        `UPDATE public.reports
         SET assigned_to = $1,
             assigned_at = now(),
             updated_at = now(),
             status = CASE WHEN status = 'NOVO' THEN 'EM_ANALISE' ELSE status END
         WHERE id = ANY($2::uuid[]) AND (assigned_to IS NULL OR assigned_to = $1 OR $3::boolean);`,
        [locals.user.id, ids, isAdmin],
        platform?.env
      );
      if (!claimed.rowCount) {
        return fail(409, { message: 'Este ticket já está sendo atendido por outro operador.' });
      }

      try {
        await executeYugabyteSql(
          `INSERT INTO public.audit_log (actor_id, action, target_id, metadata) VALUES ($1, 'ticket_claim', $2, $3::jsonb);`,
          [locals.user.id, ids[0], JSON.stringify({ ticket_type: ticketType, count: ids.length, ids })],
          platform?.env
        );
      } catch { /* best effort */ }

      invalidateAdminTicketsCache();
      return { success: true, action: 'claim', ticketId };
    }
  },

  releaseTicket: async ({ request, locals, platform }) => {
    if (!locals.user || !['ADMIN', 'MODERATOR', 'STAFF_SITE', 'EDITOR'].includes(locals.role || '')) {
      return fail(403, { message: 'Não autorizado.' });
    }

    const formData = await request.formData();
    const ticketId = formData.get('ticket_id') as string;
    const ticketType = formData.get('ticket_type') as string;

    if (!ticketId || !ticketType) {
      return fail(400, { message: 'Dados incompletos para liberar ticket.' });
    }

    const isAdmin = isSiteAdminRole(locals.role); // Líder or Moderador

    if (ticketType === 'scan') {
      const scanRes = await executeYugabyteSql(
        `SELECT id, assigned_to FROM public.scan_partner_requests WHERE id = $1 LIMIT 1;`,
        [ticketId],
        platform?.env
      ).catch(() => ({ rows: [] }));
      const current = scanRes.rows[0];

      if (!current) return fail(404, { message: 'Solicitação não encontrada.' });
      if (current.assigned_to !== locals.user.id && !isAdmin) {
        return fail(403, { message: 'Você não tem permissão para liberar o ticket de outro operador.' });
      }

      await executeYugabyteSql(
        `UPDATE public.scan_partner_requests SET assigned_to = NULL, assigned_at = NULL WHERE id = $1;`,
        [ticketId],
        platform?.env
      );

      try {
        await executeYugabyteSql(
          `INSERT INTO public.audit_log (actor_id, action, target_id, metadata) VALUES ($1, 'ticket_release', $2, $3::jsonb);`,
          [locals.user.id, ticketId, JSON.stringify({ ticket_type: 'scan' })],
          platform?.env
        );
      } catch { /* best effort */ }

      invalidateAdminTicketsCache();
      return { success: true, action: 'release', ticketId };
    } else {
      const ids = ticketId.split(',').map(s => s.trim()).filter(Boolean);
      if (ids.length === 0) return fail(400, { message: 'Nenhum ID de relatório fornecido.' });

      const repsRes = await executeYugabyteSql(
        `SELECT id, assigned_to, status FROM public.reports WHERE id = ANY($1::uuid[]);`,
        [ids],
        platform?.env
      ).catch(() => ({ rows: [] }));
      const currents = repsRes.rows;

      if (!currents || currents.length === 0) return fail(404, { message: 'Relatório não encontrado.' });
      
      const assignedToOther = currents.find((c: any) => c.assigned_to && c.assigned_to !== locals.user.id);
      if (assignedToOther && !isAdmin) {
        return fail(403, { message: 'Você não tem permissão para liberar o ticket de outro operador.' });
      }

      await executeYugabyteSql(
        `UPDATE public.reports
         SET assigned_to = NULL,
             assigned_at = NULL,
             status = CASE WHEN status = 'EM_ANALISE' THEN 'NOVO' ELSE status END,
             updated_at = now()
         WHERE id = ANY($1::uuid[]);`,
        [ids],
        platform?.env
      );

      try {
        await executeYugabyteSql(
          `INSERT INTO public.audit_log (actor_id, action, target_id, metadata) VALUES ($1, 'ticket_release', $2, $3::jsonb);`,
          [locals.user.id, ids[0], JSON.stringify({ ticket_type: ticketType, count: ids.length, ids })],
          platform?.env
        );
      } catch { /* best effort */ }

      invalidateAdminTicketsCache();
      return { success: true, action: 'release', ticketId };
    }
  },

  deleteTicket: async ({ request, locals, platform }) => {
    // STRICT ACCESS: Only Global ADMIN can delete tickets
    if (!isSiteAdminRole(locals.role)) {
      return fail(403, { message: 'Apenas Administradores Globais podem excluir tickets.' });
    }

    const formData = await request.formData();
    const ticketId = formData.get('ticket_id') as string;
    const ticketType = formData.get('ticket_type') as string;
    const confirmation = (formData.get('confirmation') as string || '').trim().toUpperCase();
    const reason = (formData.get('reason') as string || '').trim();

    if (!ticketId || !ticketType) {
      return fail(400, { message: 'Identificador do ticket não informado.' });
    }

    if (confirmation !== 'EXCLUIR') {
      return fail(400, { message: 'Confirmação incorreta. Digite EXCLUIR para confirmar a exclusão do ticket.' });
    }

    if (ticketType === 'scan') {
      await executeYugabyteSql(
        `UPDATE public.scan_partner_requests
         SET deleted_at = now(), deleted_by = $1, deletion_reason = $2
         WHERE id = $3;`,
        [locals.user.id, reason || 'Exclusão administrativa de ticket', ticketId],
        platform?.env
      );

      try {
        await executeYugabyteSql(
          `INSERT INTO public.audit_log (actor_id, action, target_id, metadata) VALUES ($1, 'ticket_delete', $2, $3::jsonb);`,
          [locals.user.id, ticketId, JSON.stringify({ ticket_type: 'scan', reason })],
          platform?.env
        );
      } catch { /* best effort */ }

      invalidateAdminTicketsCache();
      return { success: true, action: 'delete', ticketId };
    } else {
      const ids = ticketId.split(',').map(s => s.trim()).filter(Boolean);
      if (ids.length === 0) return fail(400, { message: 'Nenhum ID informado para exclusão.' });

      await executeYugabyteSql(
        `UPDATE public.reports
         SET deleted_at = now(), deleted_by = $1, deletion_reason = $2
         WHERE id = ANY($3::uuid[]);`,
        [locals.user.id, reason || 'Exclusão administrativa de ticket', ids],
        platform?.env
      );

      try {
        await executeYugabyteSql(
          `INSERT INTO public.audit_log (actor_id, action, target_id, metadata) VALUES ($1, 'ticket_delete', $2, $3::jsonb);`,
          [locals.user.id, ids[0], JSON.stringify({ ticket_type: ticketType, count: ids.length, ids, reason })],
          platform?.env
        );
      } catch { /* best effort */ }

      invalidateAdminTicketsCache();
      return { success: true, action: 'delete', ticketId };
    }
  },

  reviewWorkRequest: async ({ request, locals, platform }) => {
    if (!locals.user || !(isSiteAdminRole(locals.role) || locals.role === 'GERENTE')) {
      return fail(403, { message: 'Acesso negado. Apenas administradores e gerentes do site possuem autorização para avaliar adesão de obras.' });
    }

    const formData = await request.formData();
    const requestId = (formData.get('request_id') as string)?.trim();
    const actionType = (formData.get('action') as string)?.trim();
    const reason = (formData.get('reason') as string)?.trim() || null;
    const isPrimary = formData.get('is_primary') === 'true';

    if (!requestId || !['APPROVE', 'REJECT'].includes(actionType)) {
      return fail(400, { message: 'Dados de avaliação da solicitação inválidos.' });
    }

    if (actionType === 'REJECT' && !reason) {
      return fail(400, { message: 'A justificativa administrativa é obrigatória para rejeitar a solicitação.' });
    }

    // 1. Fetch current request state
    const reqRes = await executeYugabyteSql<any>(
      `SELECT r.*, w.title as work_title, s.name as scan_name
       FROM public.scan_project_requests r
       JOIN public.works w ON w.id = r.work_id
       JOIN public.scans s ON s.id = r.scan_id
       WHERE r.id = $1`,
      [requestId],
      platform?.env
    ).catch(() => ({ rows: [] }));

    const targetReq = reqRes.rows[0];
    if (!targetReq) {
      return fail(404, { message: 'Solicitação de obra não encontrada.' });
    }

    if (targetReq.status !== 'PENDING') {
      return fail(400, {
        message: `Esta solicitação já foi finalizada anteriormente (Status atual: ${targetReq.status}).`
      });
    }

    try {
      if (actionType === 'APPROVE') {
        // Atomic approval: update request status checking status = 'PENDING'
        const updateRes = await executeYugabyteSql(
          `UPDATE public.scan_project_requests
           SET status = 'APPROVED', reviewed_by = $2, reviewed_at = now()
           WHERE id = $1 AND status = 'PENDING'
           RETURNING id;`,
          [requestId, locals.user.id],
          platform?.env
        );

        if (!updateRes.rows || updateRes.rows.length === 0) {
          return fail(409, { message: 'Esta solicitação já foi respondida ou alterada por outro administrador.' });
        }

        // If marked as primary, ensure other scans for this work are not primary
        if (isPrimary) {
          await executeYugabyteSql(
            `UPDATE public.work_scans SET is_primary = false WHERE work_id = $1;`,
            [targetReq.work_id],
            platform?.env
          ).catch(() => {});
        }

        // Insert or update link in work_scans
        await executeYugabyteSql(
          `INSERT INTO public.work_scans (work_id, scan_id, is_primary, status)
           VALUES ($1, $2, $3, 'ACTIVE')
           ON CONFLICT (work_id, scan_id) DO UPDATE
           SET status = 'ACTIVE', is_primary = EXCLUDED.is_primary;`,
          [targetReq.work_id, targetReq.scan_id, isPrimary],
          platform?.env
        );

        // Audit log
        try {
          await executeYugabyteSql(
            `INSERT INTO public.audit_log (actor_id, action, target_id, metadata)
             VALUES ($1, 'scan_project_request_approve', $2, $3::jsonb);`,
            [
              locals.user.id,
              requestId,
              JSON.stringify({
                work_id: targetReq.work_id,
                scan_id: targetReq.scan_id,
                is_primary: isPrimary
              })
            ],
            platform?.env
          );
        } catch { /* best effort */ }

        // Send approval notification
        try {
          await createNotification({
            recipientUserId: targetReq.user_id,
            type: 'SYSTEM',
            title: 'Obra vinculada com sucesso!',
            body: `Sua solicitação para vincular a obra "${targetReq.work_title}" à scan "${targetReq.scan_name}" foi aprovada pela administração.`,
            deepLink: '/scan?tab=obras'
          }, platform);
        } catch (e: any) {
          console.warn('Failed to send work approval notification:', e?.message);
        }

        invalidateAdminTicketsCache();
        invalidateAdminScansCache();
        invalidateScansDirectoryCache();

        return {
          success: true,
          action: 'APPROVE',
          requestId,
          workTitle: targetReq.work_title,
          scanName: targetReq.scan_name
        };
      } else {
        // Atomic rejection: update request status with reason checking status = 'PENDING'
        const updateRes = await executeYugabyteSql(
          `UPDATE public.scan_project_requests
           SET status = 'REJECTED', reviewed_by = $2, reviewed_at = now(), rejection_reason = $3
           WHERE id = $1 AND status = 'PENDING'
           RETURNING id;`,
          [requestId, locals.user.id, reason],
          platform?.env
        );

        if (!updateRes.rows || updateRes.rows.length === 0) {
          return fail(409, { message: 'Esta solicitação já foi respondida ou alterada por outro administrador.' });
        }

        // Audit log
        try {
          await executeYugabyteSql(
            `INSERT INTO public.audit_log (actor_id, action, target_id, metadata)
             VALUES ($1, 'scan_project_request_reject', $2, $3::jsonb);`,
            [
              locals.user.id,
              requestId,
              JSON.stringify({
                work_id: targetReq.work_id,
                scan_id: targetReq.scan_id,
                reason
              })
            ],
            platform?.env
          );
        } catch { /* best effort */ }

        // Send rejection notification with reason
        try {
          await createNotification({
            recipientUserId: targetReq.user_id,
            type: 'SYSTEM',
            title: 'Solicitação de obra recusada',
            body: `Sua solicitação para vincular a obra "${targetReq.work_title}" à scan "${targetReq.scan_name}" foi recusada pela administração. Motivo: ${reason}`,
            deepLink: '/scan?tab=obras'
          }, platform);
        } catch (e: any) {
          console.warn('Failed to send work rejection notification:', e?.message);
        }

        invalidateAdminTicketsCache();
        invalidateAdminScansCache();

        return {
          success: true,
          action: 'REJECT',
          requestId,
          workTitle: targetReq.work_title,
          scanName: targetReq.scan_name
        };
      }
    } catch (err: any) {
      console.error('Error reviewing work request:', err);
      console.error('[TICKETS_WORK_REQUEST_FAIL]', err?.message || err);
      return fail(500, { message: (!err?.code && err?.message) || 'Falha ao processar avaliação do pedido de obra.' });
    }
  }
};
