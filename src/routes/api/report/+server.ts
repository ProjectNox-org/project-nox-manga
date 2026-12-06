import { json, error } from '@sveltejs/kit';
import { notifyAdminsForModeration, notifyStaffForReport } from '$lib/server/notifications';
import { executeYugabyteSql, withYugabyteTransaction } from '$lib/server/yugabyte';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals, platform }: any) => {
  if (!locals.user) {
    throw error(401, 'Autenticação necessária para enviar uma denúncia.');
  }

  const body = await request.json();
  const { targetType, workId, chapterId, commentId, targetUserId, reason, details } = body;

  if (!targetType || !['WORK', 'CHAPTER', 'USER', 'COMMENT'].includes(targetType)) {
    throw error(400, 'Tipo de denúncia inválido.');
  }

  const cleanReason = (reason || '').trim();
  if (cleanReason.length < 2 || cleanReason.length > 200) {
    throw error(400, 'Motivo da denúncia deve ter entre 2 e 200 caracteres.');
  }

  const cleanDetails = (details || '').trim();
  if (cleanDetails.length > 2000) {
    throw error(400, 'Detalhes não podem exceder 2000 caracteres.');
  }

  // Rate limit / cooldown: max 6 reports in 10 minutes per user
  const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const countRes = await executeYugabyteSql<{ count: number }>(`
    SELECT COUNT(*)::int as count
    FROM reports
    WHERE reporter_id = $1 AND created_at >= $2;
  `, [locals.user.id, tenMinutesAgo], platform?.env).catch(() => ({ rows: [{ count: 0 }] }));

  const recentCount = countRes.rows[0]?.count || 0;
  if (recentCount >= 6) {
    throw error(429, 'Limite de denúncias atingido. Aguarde alguns minutos antes de enviar outro reporte.');
  }

  // Context auto-resolution: guarantee work_id and chapter_id are populated
  let resolvedWorkId = workId || null;
  let resolvedChapterId = chapterId || null;

  if (targetType === 'CHAPTER' && resolvedChapterId && !resolvedWorkId) {
    const chRes = await executeYugabyteSql<{ work_id: string }>(`
      SELECT work_id FROM chapters WHERE id = $1 LIMIT 1;
    `, [resolvedChapterId], platform?.env).catch(() => ({ rows: [] }));
    if (chRes.rows[0]?.work_id) resolvedWorkId = chRes.rows[0].work_id;
  } else if (targetType === 'COMMENT' && commentId) {
    const commRes = await executeYugabyteSql<{ work_id: string; chapter_id: string }>(`
      SELECT work_id, chapter_id FROM comments WHERE id = $1 LIMIT 1;
    `, [commentId], platform?.env).catch(() => ({ rows: [] }));
    if (commRes.rows[0]) {
      if (!resolvedWorkId && commRes.rows[0].work_id) resolvedWorkId = commRes.rows[0].work_id;
      if (!resolvedChapterId && commRes.rows[0].chapter_id) resolvedChapterId = commRes.rows[0].chapter_id;
    }
  }

  // Anti-spam dedupe (one open report per user+target). Check and insert run in one transaction under an advisory
  // lock on that pair, so a double click can no longer slip two inserts between the check and the write (M20-021).
  const targetKey = [targetType, workId || '', chapterId || '', commentId || '', targetUserId || ''].join(':');
  let outcome: { duplicate: true } | { id: string };
  try {
    outcome = await withYugabyteTransaction(platform?.env, async (db) => {
      await db.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`report:${locals.user.id}:${targetKey}`]);
      const existing = await db.query(
        `SELECT id FROM reports
          WHERE reporter_id = $1 AND target_type = $2 AND status IN ('NOVO', 'EM_ANALISE') AND deleted_at IS NULL
            AND ($3::uuid IS NULL OR work_id = $3) AND ($4::uuid IS NULL OR chapter_id = $4)
            AND ($5::uuid IS NULL OR comment_id = $5) AND ($6::uuid IS NULL OR target_user_id = $6)
          LIMIT 1`,
        [locals.user.id, targetType, workId || null, chapterId || null, commentId || null, targetUserId || null]
      );
      if (existing.rows.length > 0) return { duplicate: true as const };
      const ins = await db.query(
        `INSERT INTO reports (reporter_id, target_type, work_id, chapter_id, comment_id, target_user_id, reason, details, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'NOVO') RETURNING id`,
        [locals.user.id, targetType, resolvedWorkId, resolvedChapterId, commentId || null, targetUserId || null, cleanReason, cleanDetails || null]
      );
      return { id: ins.rows[0].id as string };
    });
  } catch (err: any) {
    console.error('[REPORT_CREATE_FAIL]', err?.message || err);
    throw error(500, 'Não foi possível registrar a denúncia agora. Tente de novo em instantes.');
  }

  if ('duplicate' in outcome) {
    return json({
      ok: true,
      alreadyReported: true,
      message: 'Você já possui uma denúncia em análise para este item.'
    });
  }
  const inserted = outcome;

  // Real-time notification dispatch
  try {
    const reporterRes = await executeYugabyteSql<{ username: string | null; display_name: string | null }>(
      `SELECT username, display_name FROM public.members WHERE id = $1 LIMIT 1;`,
      [locals.user.id],
      platform?.env
    ).catch(() => ({ rows: [] as Array<{ username: string | null; display_name: string | null }> }));
    const reporterName =
      reporterRes.rows[0]?.display_name ||
      reporterRes.rows[0]?.username ||
      (locals.user as any)?.display_name ||
      (locals.user as any)?.username ||
      undefined;

    if (targetType === 'COMMENT' || targetType === 'USER') {
      let snippet: string | undefined = undefined;
      let targetLabel: string | undefined = undefined;
      let contextLabel: string | undefined = undefined;

      if (commentId) {
        const commInfo = await executeYugabyteSql<{ body: string; author_name: string | null; work_title: string | null; chapter_number: any }>(
          `SELECT c.body, m.username AS author_name, w.title AS work_title, ch.number AS chapter_number
             FROM comments c
             LEFT JOIN members m ON m.id = c.user_id
             LEFT JOIN works w ON w.id = c.work_id
             LEFT JOIN chapters ch ON ch.id = c.chapter_id
            WHERE c.id = $1 LIMIT 1;`,
          [commentId],
          platform?.env
        ).catch(() => ({ rows: [] }));
        const info = commInfo.rows[0];
        snippet = info?.body;
        if (info?.author_name) targetLabel = `@${info.author_name}`;
        if (info?.work_title) {
          contextLabel = info.chapter_number !== null && info.chapter_number !== undefined
            ? `${info.work_title} — Cap. ${info.chapter_number}`
            : info.work_title;
        }
      } else if (targetUserId) {
        const userInfo = await executeYugabyteSql<{ username: string | null; display_name: string | null }>(
          `SELECT username, display_name FROM public.members WHERE id = $1 LIMIT 1;`,
          [targetUserId],
          platform?.env
        ).catch(() => ({ rows: [] }));
        const u = userInfo.rows[0];
        if (u) targetLabel = u.username ? `@${u.username}` : u.display_name || undefined;
      }

      await notifyAdminsForModeration({
        reason: cleanReason,
        details: cleanDetails,
        targetType: targetType,
        reportId: inserted.id,
        reporterName,
        targetLabel,
        contextLabel,
        commentSnippet: snippet,
        platform
      });
    } else {
      let targetTitle = 'Conteúdo';
      let workTitle = 'Obra';
      let chapterDisplay: string | null = null;
      if (targetType === 'CHAPTER' && chapterId) {
        const chapTitleRes = await executeYugabyteSql<{ number: any; display_number: string | null; title: string | null; work_title: string | null }>(
          `SELECT c.number, c.display_number, c.title, w.title AS work_title
           FROM chapters c
           LEFT JOIN works w ON w.id = c.work_id
           WHERE c.id = $1 LIMIT 1;`,
          [chapterId],
          platform?.env
        ).catch(() => ({ rows: [] }));
        const chap = chapTitleRes.rows[0];
        const num = (chap?.display_number && chap.display_number.trim()) || (chap?.number !== null && chap?.number !== undefined ? String(chap.number) : '');
        workTitle = chap?.work_title || 'Obra';
        chapterDisplay = num ? `Cap. ${num}${chap?.title ? ` — ${chap.title}` : ''}` : chap?.title || null;
        targetTitle = num ? `${workTitle} — Cap. ${num}` : workTitle;
      } else if (targetType === 'WORK' && workId) {
        const wkTitleRes = await executeYugabyteSql<{ title: string }>(
          `SELECT title FROM works WHERE id = $1 LIMIT 1;`,
          [workId],
          platform?.env
        ).catch(() => ({ rows: [] }));
        workTitle = wkTitleRes.rows[0]?.title || 'Obra';
        targetTitle = workTitle;
      }
      await notifyStaffForReport({
        reason: cleanReason,
        details: cleanDetails,
        targetTitle,
        targetType: targetType as 'WORK' | 'CHAPTER',
        reportId: inserted.id,
        workTitle,
        chapterDisplay,
        reporterName,
        platform
      });
    }
  } catch (notifErr: any) {
    console.warn('[NOTIF] Falha ao enviar notificação de ticket:', notifErr?.message);
  }

  return json({
    ok: true,
    reportId: inserted.id,
    message: 'Denúncia recebida pela equipe editorial com sucesso.'
  });
};
