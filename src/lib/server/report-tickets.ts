import { executePostgresSql } from '$lib/server/postgres';
import { SITE_STAFF_ROLES } from '$lib/role-labels';

export const REPORT_PRIORITIES = ['BAIXA', 'NORMAL', 'ALTA', 'URGENTE'] as const;
export const REPORT_MESSAGE_MAX = 4000;
/** An author may edit a message only within this window and while the ticket is open. */
export const REPORT_MESSAGE_EDIT_WINDOW_MS = 15 * 60 * 1000;
export const REPORT_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
/** Detected kind → extensions a file of that real type may carry. */
export const REPORT_ATTACHMENT_KINDS: Record<string, string[]> = {
  png: ['.png'],
  jpeg: ['.jpg', '.jpeg'],
  gif: ['.gif'],
  webp: ['.webp'],
  pdf: ['.pdf'],
  text: ['.txt', '.log']
};
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const CLOSED_REPORT_STATUSES = ['RESOLVIDO', 'REJEITADO'];

export function attachmentTypeAllowed(fileName: string, detectedKind: string): boolean {
  const dot = fileName.lastIndexOf('.');
  const ext = dot >= 0 ? fileName.slice(dot).toLowerCase() : '';
  return (REPORT_ATTACHMENT_KINDS[detectedKind] || []).includes(ext);
}

export function canEditReportMessage(
  msg: { author_id: string; created_at: string | Date; deleted_at?: unknown },
  userId: string,
  reportStatus: string,
  now = Date.now()
): boolean {
  return (
    !msg.deleted_at &&
    msg.author_id === userId &&
    !CLOSED_REPORT_STATUSES.includes(reportStatus) &&
    now - new Date(msg.created_at).getTime() <= REPORT_MESSAGE_EDIT_WINDOW_MS
  );
}

/** Audit is part of the contract for every ticket mutation; a failed insert is logged, never silent. */
export async function auditReport(env: any, actorId: string, action: string, targetId: string, metadata: Record<string, unknown> = {}) {
  await executePostgresSql(
    `INSERT INTO public.audit_log (actor_id, action, target_id, metadata) VALUES ($1, $2, $3, $4::jsonb);`,
    [actorId, action, targetId, JSON.stringify(metadata)],
    env
  ).catch((e: any) => console.error('[REPORT_AUDIT_FAIL]', action, targetId, e?.message || e));
}

const MEMBER = (a: string) =>
  `CASE WHEN ${a}.id IS NOT NULL THEN json_build_object('id', ${a}.id, 'username', ${a}.username, 'display_name', ${a}.display_name) ELSE NULL END`;

/** Staff view of one report. Conversation/attachments degrade to unavailable when the M20 migration is absent. */
export async function loadReportDetail(env: any, id: string, includeModeration = false) {
  const { rows } = await executePostgresSql(
    `SELECT r.id, r.target_type, r.reason, r.details, r.status, COALESCE(to_jsonb(r)->>'priority', 'NORMAL') AS priority,
            r.resolution_notes, r.assigned_at, r.resolved_at, r.created_at, r.updated_at,
            ${MEMBER('rep')} AS reporter, ${MEMBER('ass')} AS assigned, ${MEMBER('res')} AS resolver,
            CASE WHEN w.id IS NOT NULL THEN json_build_object('id', w.id, 'title', w.title, 'slug', w.slug) END AS work,
            CASE WHEN ch.id IS NOT NULL THEN json_build_object('id', ch.id, 'number', ch.number, 'title', ch.title) END AS chapter
       FROM public.reports r
       LEFT JOIN public.members rep ON rep.id = r.reporter_id
       LEFT JOIN public.members ass ON ass.id = r.assigned_to
       LEFT JOIN public.members res ON res.id = r.resolved_by
       LEFT JOIN public.chapters ch ON ch.id = r.chapter_id
       LEFT JOIN public.works w ON w.id = COALESCE(r.work_id, ch.work_id)
      WHERE r.id = $1 AND r.deleted_at IS NULL AND (r.target_type NOT IN ('COMMENT', 'USER') OR $2::boolean)`,
    [id, includeModeration],
    env
  );
  const report = rows[0];
  if (!report) return null;

  let conversationAvailable = true;
  const unavailable = (e: any) => {
    conversationAvailable = false;
    console.error('[REPORT_DETAIL_PART_FAIL]', e?.message || e);
    return { rows: [] as any[] };
  };
  const [messages, attachments, history] = await Promise.all([
    executePostgresSql(
      `SELECT m.id, m.visibility, CASE WHEN m.deleted_at IS NULL THEN m.body END AS body, m.created_at, m.edited_at,
              m.deleted_at, m.author_id, ${MEMBER('a')} AS author
         FROM public.report_messages m LEFT JOIN public.members a ON a.id = m.author_id
        WHERE m.report_id = $1 ORDER BY m.created_at, m.id`,
      [id],
      env
    ).catch(unavailable),
    executePostgresSql(
      `SELECT t.id, t.original_filename, t.mime_type, t.size, t.checksum, t.created_at, ${MEMBER('u')} AS uploader
         FROM public.report_attachments t LEFT JOIN public.members u ON u.id = t.uploaded_by
        WHERE t.report_id = $1 AND t.deleted_at IS NULL ORDER BY t.created_at`,
      [id],
      env
    ).catch(unavailable),
    executePostgresSql(
      `SELECT l.action, l.created_at, l.metadata - 'previous_body' AS metadata, ${MEMBER('a')} AS actor
         FROM public.audit_log l LEFT JOIN public.members a ON a.id = l.actor_id
        WHERE l.target_id = $1 OR (l.action = 'ticket_claim' AND l.metadata->'ids' ? $1::text)
        ORDER BY l.created_at, l.id LIMIT 200`,
      [id],
      env
    ).catch((e: any) => (console.error('[REPORT_HISTORY_FAIL]', e?.message || e), { rows: [] as any[] }))
  ]);
  return { report, messages: messages.rows, attachments: attachments.rows, history: history.rows, conversationAvailable };
}

/**
 * WHERE fragment shared by the list and the CSV export (aliases r, w, w2, ch as in the list query).
 * A UUID search matches the ticket id exactly; text matches reason, details and work/chapter titles only,
 * never reporter data.
 */
export function reportFilterSql(params: any[], status: string, type: string, q: string): string {
  let sql = ` AND r.deleted_at IS NULL AND r.target_type NOT IN ('COMMENT', 'USER')`;
  if (status !== 'ALL') {
    params.push(status);
    sql += ` AND r.status = $${params.length}`;
  }
  if (type !== 'ALL') {
    params.push(type);
    sql += ` AND r.target_type = $${params.length}`;
  }
  if (q && UUID_RE.test(q)) {
    params.push(q);
    sql += ` AND r.id = $${params.length}::uuid`;
  } else if (q) {
    params.push(`%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`);
    const n = params.length;
    sql += ` AND (r.reason ILIKE $${n} OR r.details ILIKE $${n} OR w.title ILIKE $${n} OR w2.title ILIKE $${n} OR ch.title ILIKE $${n})`;
  }
  return sql;
}

/** Members who can receive a report assignment: site staff roles, not suspended. */
export async function listAssignableStaff(env: any) {
  const { rows } = await executePostgresSql(
    `SELECT m.id, m.username, m.display_name, ar.role
       FROM public.access_roles ar JOIN public.members m ON m.id = ar.user_id
      WHERE ar.role = ANY($1::text[]) AND NOT COALESCE(ar.suspended, false)
      ORDER BY lower(COALESCE(m.display_name, m.username)) LIMIT 200`,
    [[...SITE_STAFF_ROLES]],
    env
  );
  return rows;
}
