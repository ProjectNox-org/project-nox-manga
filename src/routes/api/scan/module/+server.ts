import { json } from '@sveltejs/kit';
import { enrichInvitesWithPositions } from '$lib/server/scan-invites';
import { executePostgresSql, withPostgresLkg, withPostgresReadSession } from '$lib/server/postgres';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals, url, platform }) => {
  if (!locals.user) {
    return json({ error: 'Unauthorized' }, { status: 401 });
  }
  const userId = locals.user.id;

  const scanId = url.searchParams.get('scan_id');
  const moduleName = url.searchParams.get('module');

  if (!scanId || !moduleName) {
    return json({ error: 'Missing scan_id or module' }, { status: 400 });
  }

  return withPostgresReadSession(platform?.env, async (sessionEnv) => {
  // 1. Verify membership and role in this scan
  const memberRes = await executePostgresSql<{ role: string }>(
    `SELECT role FROM public.scan_members
     WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false`,
    [scanId, userId],
    sessionEnv
  );

  if (!memberRes.rows.length) {
    return json({ error: 'Forbidden' }, { status: 403 });
  }

  const userRole = memberRes.rows[0].role;
  const isScanLeader = ['OWNER', 'ADMIN', 'MANAGER'].includes(userRole);
  const isGlobalEditor = ['ADMIN', 'STAFF_SITE'].includes(locals.role || '');
  const canManageRecruitment = isScanLeader || isGlobalEditor;
  const canReadAllApplicationAnswers = isScanLeader || locals.role === 'ADMIN';
  const canViewMuralVersions = isScanLeader || ['ADMIN', 'MODERATOR'].includes(locals.role || '');

  switch (moduleName) {
    case 'recruitment': {
      const [posRes, openRes, appRes, qRes, aRes] = await Promise.all([
        executePostgresSql(
          `SELECT position.* FROM public.scan_positions position
           WHERE position.scan_id = $1 AND (position.is_active = true OR $2::boolean)
           ORDER BY position.display_order ASC`,
          [scanId, canManageRecruitment],
          sessionEnv
        ),
        executePostgresSql(
          `SELECT opening.*,
             CASE WHEN position.id IS NULL THEN NULL ELSE jsonb_build_object(
               'id', position.id, 'name', position.name, 'description', position.description,
               'icon', position.icon, 'display_order', position.display_order
             ) END AS scan_positions
           FROM public.scan_recruitment_openings opening
           LEFT JOIN public.scan_positions position ON position.id = opening.position_id
           WHERE opening.scan_id = $1 AND (opening.status = 'OPEN' OR $2::boolean)
           ORDER BY opening.created_at DESC`,
          [scanId, canManageRecruitment],
          sessionEnv
        ),
        executePostgresSql(
          `SELECT application.*,
             CASE WHEN position.id IS NULL THEN NULL ELSE jsonb_build_object(
               'id', position.id, 'name', position.name, 'description', position.description,
               'icon', position.icon, 'display_order', position.display_order
             ) END AS scan_positions,
             CASE WHEN opening.id IS NULL THEN NULL ELSE jsonb_build_object(
               'id', opening.id, 'title', opening.title
             ) END AS scan_recruitment_openings,
              CASE WHEN applicant.id IS NULL THEN NULL ELSE jsonb_build_object(
                'id', applicant.id, 'username', applicant.username,
                'display_name', applicant.display_name, 'avatar_id', applicant.avatar_id,
                'avatar_crop', applicant.avatar_crop, 'avatar_frame_id', applicant.avatar_frame_id
              ) END AS members
           FROM public.scan_applications application
           LEFT JOIN public.scan_positions position ON position.id = application.position_id
           LEFT JOIN public.scan_recruitment_openings opening ON opening.id = application.opening_id
           LEFT JOIN public.members applicant ON applicant.id = application.user_id
           WHERE application.scan_id = $1 ORDER BY application.created_at DESC`,
          [scanId],
          sessionEnv
        ),
        executePostgresSql(
          `SELECT question.* FROM public.scan_recruitment_questions question
           WHERE question.scan_id = $1 ORDER BY question.display_order ASC`,
          [scanId],
          sessionEnv
        ),
        executePostgresSql(
          `SELECT answer.*,
             CASE WHEN question.id IS NULL THEN NULL ELSE jsonb_build_object(
               'id', question.id, 'question', question.question,
               'question_type', question.question_type, 'display_order', question.display_order
             ) END AS question
           FROM public.scan_application_answers answer
           JOIN public.scan_applications application ON application.id = answer.application_id
           LEFT JOIN public.scan_recruitment_questions question ON question.id = answer.question_id
           WHERE application.scan_id = $1 AND ($2::boolean OR application.user_id = $3)
           ORDER BY answer.created_at ASC`,
          [scanId, canReadAllApplicationAnswers, userId],
          sessionEnv
        )
      ]);

      const applications = appRes.rows;
      const openings = openRes.rows.map((op: any) => {
        const apps = applications.filter((a: any) => a.opening_id === op.id);
        return {
          ...op,
          applications_count: apps.length,
          pending_count: apps.filter((a: any) => ['PENDING', 'UNDER_REVIEW'].includes(a.status)).length
        };
      });

      return json({
        positions: posRes.rows,
        openings,
        applications,
        recruitmentQuestions: qRes.rows,
        applicationAnswers: aRes.rows
      });
    }

    case 'conhecimento': {
      const [tutRes, attRes, posRes, wikiRes, glossRes] = await Promise.all([
        executePostgresSql(
          `SELECT tutorial.* FROM public.scan_academy_tutorials tutorial
           WHERE tutorial.scan_id = $1 ORDER BY tutorial.display_order ASC, tutorial.created_at ASC`,
          [scanId],
          sessionEnv
        ),
        executePostgresSql(
          `SELECT attachment.* FROM public.scan_attachments attachment
           WHERE attachment.scan_id = $1 AND attachment.context_type = 'TUTORIAL'
           ORDER BY attachment.created_at ASC`,
          [scanId],
          sessionEnv
        ),
        executePostgresSql(
          `SELECT position.* FROM public.scan_positions position
           WHERE position.scan_id = $1 AND position.is_active = true
           ORDER BY position.display_order ASC`,
          [scanId],
          sessionEnv
        ),
        executePostgresSql(
          `SELECT wiki_page.* FROM public.scan_wiki_pages wiki_page
           WHERE wiki_page.scan_id = $1 ORDER BY wiki_page.is_pinned DESC, wiki_page.title ASC`,
          [scanId],
          sessionEnv
        ),
        executePostgresSql(
          `SELECT glossary_entry.* FROM public.work_glossary_entries glossary_entry
           WHERE glossary_entry.scan_id = $1 ORDER BY glossary_entry.source_term ASC`,
          [scanId],
          sessionEnv
        )
      ]);
      return json({
        tutorials: tutRes.rows,
        attachments: attRes.rows,
        positions: posRes.rows,
        wikiPages: wikiRes.rows,
        glossary: glossRes.rows
      });
    }

    case 'fontes': {
      const refRes = await executePostgresSql(
        `SELECT work_reference.* FROM public.work_references work_reference
         WHERE work_reference.scan_id = $1 ORDER BY work_reference.created_at DESC`,
        [scanId],
        sessionEnv
      );
      return json({
        references: refRes.rows
      });
    }

    case 'knowledge': {
      const [wikiRes, glossRes, refRes] = await Promise.all([
        executePostgresSql(
          `SELECT wiki_page.* FROM public.scan_wiki_pages wiki_page
           WHERE wiki_page.scan_id = $1 ORDER BY wiki_page.is_pinned DESC, wiki_page.title ASC`,
          [scanId],
          sessionEnv
        ),
        executePostgresSql(
          `SELECT glossary_entry.* FROM public.work_glossary_entries glossary_entry
           WHERE glossary_entry.scan_id = $1 ORDER BY glossary_entry.source_term ASC`,
          [scanId],
          sessionEnv
        ),
        executePostgresSql(
          `SELECT work_reference.* FROM public.work_references work_reference
           WHERE work_reference.scan_id = $1 ORDER BY work_reference.created_at DESC`,
          [scanId],
          sessionEnv
        )
      ]);
      return json({
        wikiPages: wikiRes.rows,
        glossary: glossRes.rows,
        references: refRes.rows
      });
    }

    case 'academy': {
      const [tutRes, attRes, posRes] = await Promise.all([
        executePostgresSql(
          `SELECT tutorial.* FROM public.scan_academy_tutorials tutorial
           WHERE tutorial.scan_id = $1 ORDER BY tutorial.display_order ASC, tutorial.created_at ASC`,
          [scanId],
          sessionEnv
        ),
        executePostgresSql(
          `SELECT attachment.* FROM public.scan_attachments attachment
           WHERE attachment.scan_id = $1 AND attachment.context_type = 'TUTORIAL'
           ORDER BY attachment.created_at ASC`,
          [scanId],
          sessionEnv
        ),
        executePostgresSql(
          `SELECT position.* FROM public.scan_positions position
           WHERE position.scan_id = $1 AND position.is_active = true
           ORDER BY position.display_order ASC`,
          [scanId],
          sessionEnv
        )
      ]);
      return json({
        tutorials: tutRes.rows,
        attachments: attRes.rows,
        positions: posRes.rows
      });
    }

    case 'activity': {
      const res = await executePostgresSql(
        `SELECT activity.*, jsonb_build_object('id', member.id, 'username', member.username,
           'display_name', member.display_name, 'avatar_id', member.avatar_id,
           'avatar_crop', member.avatar_crop, 'avatar_frame_id', member.avatar_frame_id) AS members
         FROM public.scan_activity activity
         LEFT JOIN public.members member ON member.id = activity.user_id
         WHERE activity.scan_id = $1 ORDER BY activity.created_at DESC LIMIT 50`,
        [scanId],
        sessionEnv
      );
      return json({ activity: res.rows });
    }

    case 'staff_notes': {
      const res = await executePostgresSql(
        `SELECT note.id, note.scan_id, note.user_id, note.parent_id, note.body,
           note.is_pinned, note.created_at, note.updated_at,
           jsonb_build_object('id', member.id, 'username', member.username,
             'display_name', member.display_name, 'avatar_id', member.avatar_id,
             'avatar_crop', member.avatar_crop,
             'avatar_frame_id', member.avatar_frame_id, 'name_color', member.name_color) AS members
         FROM public.scan_staff_notes note
         LEFT JOIN public.members member ON member.id = note.user_id
         WHERE note.scan_id = $1
         ORDER BY note.is_pinned DESC, note.created_at DESC`,
        [scanId],
        sessionEnv
      );
      const staffNotes = res.rows.map((n: any) => ({
        ...n,
        author: n.members || { username: 'desconhecido', display_name: 'Membro' },
        canDelete: n.user_id === locals.user!.id || isScanLeader || isGlobalEditor
      }));
      return json({ staffNotes });
    }

    case 'settings': {
      const [intRes, trRes, incRes] = await Promise.all([
        executePostgresSql(
          `SELECT integration.* FROM public.scan_integrations integration
           WHERE integration.scan_id = $1 ORDER BY integration.created_at DESC`,
          [scanId],
          sessionEnv
        ),
        executePostgresSql(
          `SELECT transfer_request.*,
             jsonb_build_object('id', sender.id, 'username', sender.username, 'display_name', sender.display_name) AS from_user,
             jsonb_build_object('id', receiver.id, 'username', receiver.username, 'display_name', receiver.display_name) AS to_user
           FROM public.scan_transfer_requests transfer_request
           LEFT JOIN public.members sender ON sender.id = transfer_request.from_user_id
           LEFT JOIN public.members receiver ON receiver.id = transfer_request.to_user_id
           WHERE transfer_request.scan_id = $1 ORDER BY transfer_request.created_at DESC`,
          [scanId],
          sessionEnv
        ),
        executePostgresSql(
          `SELECT transfer_request.*,
             jsonb_build_object('id', scan.id, 'name', scan.name, 'slug', scan.slug) AS scans,
             jsonb_build_object('id', sender.id, 'username', sender.username, 'display_name', sender.display_name) AS from_user
           FROM public.scan_transfer_requests transfer_request
           JOIN public.scans scan ON scan.id = transfer_request.scan_id
           LEFT JOIN public.members sender ON sender.id = transfer_request.from_user_id
           WHERE transfer_request.to_user_id = $1 AND transfer_request.status = 'PENDING'
           ORDER BY transfer_request.created_at DESC LIMIT 1`,
          [userId],
          sessionEnv
        )
      ]);
      return json({
        integrations: intRes.rows,
        transferRequests: trRes.rows,
        incomingTransfer: incRes.rows[0] || null
      });
    }

    case 'channels_admin': {
      if (!isScanLeader) {
        return json({ error: 'Forbidden' }, { status: 403 });
      }
      const [categoriesRes, channelsRes, posRes, membersRes] = await Promise.all([
        executePostgresSql(
          `SELECT cat.*,
             (SELECT count(*)::int FROM public.scan_channels ch WHERE ch.category_id = cat.id AND COALESCE(ch.is_archived, false) = false) AS channel_count
           FROM public.scan_chat_categories cat
           WHERE cat.scan_id = $1
           ORDER BY cat.display_order ASC, cat.created_at ASC`,
          [scanId],
          sessionEnv
        ).catch(() => ({ rows: [] as any[] })),
        executePostgresSql(
          `SELECT c.*, cat.name AS category_name, cat.display_order AS category_order,
             (SELECT count(*)::int FROM public.scan_messages m WHERE m.channel_id = c.id) AS message_count
           FROM public.scan_channels c
           LEFT JOIN public.scan_chat_categories cat ON cat.id = c.category_id
           WHERE c.scan_id = $1
           ORDER BY COALESCE(cat.display_order, 999999) ASC, c.display_order ASC, c.created_at ASC`,
          [scanId],
          sessionEnv
        ),
        executePostgresSql(
          `SELECT position.* FROM public.scan_positions position
           WHERE position.scan_id = $1
           ORDER BY position.display_order ASC, position.name ASC`,
          [scanId],
          sessionEnv
        ),
        executePostgresSql(
          `SELECT sm.user_id AS id, sm.role, m.username, m.display_name
           FROM public.scan_members sm
           JOIN public.members m ON m.id = sm.user_id
           WHERE sm.scan_id = $1 AND COALESCE(sm.hidden_by_admin, false) = false
           ORDER BY COALESCE(m.display_name, m.username) ASC`,
          [scanId],
          sessionEnv
        ).catch(() => ({ rows: [] as any[] }))
      ]);
      return json({
        adminCategories: categoriesRes.rows,
        adminChannels: channelsRes.rows,
        positions: posRes.rows,
        adminMembers: membersRes.rows
      });
    }

    case 'catalog_works': {
      const res = await withPostgresLkg(
        'scan_catalog_works_top100',
        () =>
          executePostgresSql(
            `SELECT id, title, slug, cover_id FROM public.works
             WHERE published = true ORDER BY title LIMIT 100`,
            [],
            sessionEnv
          ),
        { rows: [], rowCount: 0 },
        300_000
      );
      return json({ catalogWorks: res.rows });
    }

    case 'work_chapters': {
      const workId = url.searchParams.get('work_id');
      if (!workId) return json({ error: 'Missing work_id' }, { status: 400 });
      const [pubRes, prodRes] = await Promise.all([
        executePostgresSql(
          `SELECT c.id, c.number, c.title, c.published_at, c.views_total,
                  EXISTS(SELECT 1 FROM public.chapter_scans cs WHERE cs.chapter_id = c.id AND cs.scan_id = $1) as is_scan_chapter
           FROM public.chapters c
           WHERE c.work_id = $2
           ORDER BY c.number DESC LIMIT 200`,
          [scanId, workId],
          sessionEnv
        ),
        executePostgresSql(
          `SELECT spc.id, spc.chapter_number, spc.chapter_title, spc.status,
                  spc.current_stage_slug, spc.target_chapter_id, spc.updated_at
           FROM public.scan_production_chapters spc
           WHERE spc.scan_id = $1 AND spc.work_id = $2
           ORDER BY spc.chapter_number DESC LIMIT 100`,
          [scanId, workId],
          sessionEnv
        )
      ]);
      return json({
        publishedChapters: pubRes.rows,
        productionChapters: prodRes.rows
      });
    }

    case 'team_invites': {
      const [invitesRes, posRes] = await Promise.all([
        executePostgresSql<any>(
          `SELECT invite.* FROM public.scan_invites invite
           WHERE invite.scan_id = $1 AND invite.revoked = false
             AND invite.used_at IS NULL AND invite.expires_at > now()
           ORDER BY invite.created_at DESC`,
          [scanId],
          sessionEnv
        ),
        executePostgresSql<{
          id: string;
          name: string;
          description: string | null;
          display_order: number | null;
          is_active: boolean | null;
        }>(
          `SELECT position.id, position.name, position.description, position.display_order, position.is_active
           FROM public.scan_positions position
           WHERE position.scan_id = $1
           ORDER BY position.display_order ASC`,
          [scanId],
          sessionEnv
        )
      ]);
      const positions = posRes.rows || [];
      return json({
        invites: enrichInvitesWithPositions(invitesRes.rows || [], positions),
        positions
      });
    }

    case 'obras_metadata': {
      const [projRes, catRes] = await Promise.all([
        executePostgresSql(
          `SELECT request.*,
                  jsonb_build_object(
                    'id', work.id,
                    'title', work.title,
                    'slug', work.slug,
                    'cover_id', work.cover_id
                  ) AS works
           FROM public.scan_project_requests request
           JOIN public.works work ON work.id = request.work_id
           WHERE request.scan_id = $1 ORDER BY request.created_at DESC`,
          [scanId],
          sessionEnv
        ),
        withPostgresLkg(
          'scan_catalog_works_top100',
          () =>
            executePostgresSql(
              `SELECT id, title, slug, cover_id FROM public.works
               WHERE published = true ORDER BY title LIMIT 100`,
              [],
              sessionEnv
            ),
          { rows: [], rowCount: 0 },
          300_000
        )
      ]);
      return json({ projectRequests: projRes.rows, catalogWorks: catRes.rows });
    }

    case 'mural': {
      const [postsRes, commentsRes, reactionsRes, attachmentsRes, versionsRes] = await Promise.all([
        executePostgresSql(
          `SELECT post.*, jsonb_build_object('id', author.id, 'username', author.username,
             'display_name', author.display_name, 'avatar_id', author.avatar_id,
             'avatar_crop', author.avatar_crop, 'avatar_frame_id', author.avatar_frame_id) AS author
           FROM public.scan_mural_posts post
           LEFT JOIN public.members author ON author.id = post.author_id
           WHERE post.scan_id = $1 ORDER BY post.is_pinned DESC, post.created_at DESC LIMIT 50`,
          [scanId],
          sessionEnv
        ),
        executePostgresSql(
          `SELECT comment.*, jsonb_build_object('id', author.id, 'username', author.username,
             'display_name', author.display_name, 'avatar_id', author.avatar_id,
             'avatar_crop', author.avatar_crop, 'avatar_frame_id', author.avatar_frame_id) AS author
           FROM public.scan_mural_comments comment
           LEFT JOIN public.members author ON author.id = comment.author_id
           WHERE comment.scan_id = $1 ORDER BY comment.created_at ASC`,
          [scanId],
          sessionEnv
        ),
        executePostgresSql(
          `SELECT reaction.* FROM public.scan_mural_reactions reaction
           WHERE reaction.scan_id = $1`,
          [scanId],
          sessionEnv
        ),
        executePostgresSql(
          `SELECT attachment.* FROM public.scan_attachments attachment
           WHERE attachment.scan_id = $1 ORDER BY attachment.created_at ASC`,
          [scanId],
          sessionEnv
        ),
        canViewMuralVersions
          ? executePostgresSql(
              `SELECT v.*,
                 CASE WHEN editor.id IS NULL THEN NULL ELSE jsonb_build_object(
                   'id', editor.id, 'username', editor.username,
                   'display_name', editor.display_name, 'avatar_id', editor.avatar_id
                 ) END AS editor
               FROM public.scan_mural_post_versions v
               LEFT JOIN public.members editor ON editor.id = v.edited_by
               WHERE v.scan_id = $1
               ORDER BY v.version_number DESC, v.created_at DESC`,
              [scanId],
              sessionEnv
            ).catch(() => ({ rows: [] as any[] }))
          : Promise.resolve({ rows: [] as any[] })
      ]);

      const commentsByPostId = new Map<string, any[]>();
      for (const c of commentsRes.rows || []) {
        if (!commentsByPostId.has(c.post_id)) commentsByPostId.set(c.post_id, []);
        commentsByPostId.get(c.post_id)!.push(c);
      }

      const reactionsByPostId = new Map<string, any[]>();
      for (const r of reactionsRes.rows || []) {
        if (r.post_id) {
          if (!reactionsByPostId.has(r.post_id)) reactionsByPostId.set(r.post_id, []);
          reactionsByPostId.get(r.post_id)!.push(r);
        }
      }

      const attachmentsByPostId = new Map<string, any[]>();
      for (const a of attachmentsRes.rows || []) {
        if (a.context_type === 'MURAL_POST') {
          if (!attachmentsByPostId.has(a.context_id)) attachmentsByPostId.set(a.context_id, []);
          attachmentsByPostId.get(a.context_id)!.push(a);
        }
      }

      const versionsByPostId = new Map<string, any[]>();
      if (canViewMuralVersions) {
        for (const v of versionsRes.rows || []) {
          if (!versionsByPostId.has(v.post_id)) versionsByPostId.set(v.post_id, []);
          versionsByPostId.get(v.post_id)!.push(v);
        }
      }

      const posts = (postsRes.rows || []).map((p: any) => {
        const postComments = commentsByPostId.get(p.id) || [];
        const postReactions = reactionsByPostId.get(p.id) || [];
        const postAttachments = attachmentsByPostId.get(p.id) || [];
        const basePost = {
          ...p,
          comments: postComments,
          scan_mural_comments: postComments,
          reactions: postReactions,
          scan_mural_reactions: postReactions,
          attachments: postAttachments,
          scan_attachments: postAttachments
        };
        return canViewMuralVersions
          ? { ...basePost, versions: versionsByPostId.get(p.id) || [] }
          : basePost;
      });

      return json({
        posts,
        comments: commentsRes.rows,
        reactions: reactionsRes.rows,
        attachments: attachmentsRes.rows,
        isMuralPrivileged: canViewMuralVersions
      });
    }

    case 'queue_metadata': {
      const [overridesRes, creditsRes] = await Promise.all([
        executePostgresSql(
          `SELECT override.* FROM public.scan_work_workflow_overrides override
           WHERE override.scan_id = $1`,
          [scanId],
          sessionEnv
        ),
        executePostgresSql(
          `SELECT credit.* FROM public.chapter_credit_snapshots credit
           WHERE credit.scan_id = $1 ORDER BY credit.role_order ASC`,
          [scanId],
          sessionEnv
        )
      ]);
      return json({
        workOverrides: overridesRes.rows,
        creditSnapshots: creditsRes.rows
      });
    }

    case 'pipeline_files': {
      const [filesRes, notesRes, qcRes, unreadRes] = await Promise.all([
        executePostgresSql(
          `SELECT pf.*, ws.slug AS workflow_stage_slug, ws.name AS stage_name,
                  jsonb_build_object('id', m.id, 'username', m.username, 'display_name', m.display_name) AS uploader
           FROM public.scan_production_files pf
           LEFT JOIN public.scan_workflow_stages ws ON ws.id = pf.stage_id
           LEFT JOIN public.members m ON m.id = pf.uploaded_by
           WHERE pf.scan_id = $1
           ORDER BY pf.created_at DESC`,
          [scanId],
          sessionEnv
        ),
        executePostgresSql(
          `SELECT n.*,
                  jsonb_build_object(
                    'id', a.id, 'username', a.username, 'display_name', a.display_name,
                    'avatar_id', a.avatar_id, 'avatar_crop', a.avatar_crop,
                    'avatar_frame_id', a.avatar_frame_id,
                    'equipped_comment_banner_id', a.equipped_comment_banner_id,
                    'name_color', a.name_color,
                    'privacy_show_cosmetics', a.privacy_show_cosmetics
                  ) AS author
           FROM public.scan_chapter_notes n
           LEFT JOIN public.members a ON a.id = n.author_id
           WHERE n.scan_id = $1 AND n.deleted_at IS NULL
           ORDER BY n.is_pinned DESC, n.created_at ASC`,
          [scanId],
          sessionEnv
        ),
        executePostgresSql(
          `SELECT * FROM public.scan_chapter_qc_issues WHERE scan_id = $1 ORDER BY page_number ASC, created_at ASC`,
          [scanId],
          sessionEnv
        ),
        executePostgresSql<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM public.scan_notifications WHERE scan_id = $1 AND user_id = $2 AND is_read = false`,
          [scanId, userId],
          sessionEnv
        )
      ]);
      return json({
        productionFiles: filesRes.rows,
        chapterNotes: notesRes.rows,
        qcIssues: qcRes.rows,
        unreadNotificationsCount: unreadRes.rows[0]?.cnt ?? 0
      });
    }

    case 'inbox': {
      const [notifRes, unreadRes] = await Promise.all([
        executePostgresSql(
          `SELECT * FROM public.scan_notifications
           WHERE scan_id = $1 AND user_id = $2
           ORDER BY created_at DESC LIMIT 100`,
          [scanId, userId],
          sessionEnv
        ),
        executePostgresSql<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM public.scan_notifications WHERE scan_id = $1 AND user_id = $2 AND is_read = false`,
          [scanId, userId],
          sessionEnv
        )
      ]);
      return json({
        notifications: notifRes.rows,
        unreadNotificationsCount: unreadRes.rows[0]?.cnt ?? 0
      });
    }

    default:
      return json({ error: 'Unknown module' }, { status: 400 });
  }
  }, 4);
};
