import { executePostgresSql } from '$lib/server/postgres';
import { isAutomatedTestRuntime, isEmailSinkEnabled, isTestOrSyntheticPayload } from '$lib/server/email-guard';
import { resolveEmailRoute } from '$lib/server/email-router';
import { generateEmailHtml } from '$lib/server/email-templates';
import { canDispatchOutboxImmediately, scheduleImmediateOutboxTask } from '$lib/server/immediate-outbox';
import { processPendingEmailOutbox } from '$lib/server/notifications';
import { resolveRecipientContact } from '$lib/server/recipient-identity';
import { canUserAccessChannel, resolveEffectiveChannelPermissions } from './scan-chat-admin';

export type ScanNotificationType =
  | 'MENTION'
  | 'ROLE_MENTION'
  | 'REPLY_CHAT'
  | 'REPLY_COMMENT'
  | 'MURAL_POST'
  | 'TASK_ASSIGNED'
  | 'STAGE_READY'
  | 'PIPELINE_STAGE_AVAILABLE'
  | 'SCAN_CHAPTER_PUBLISHED'
  | 'TASK_REMINDER_STALE'
  | 'STAGE_UNCLAIMED_REMINDER'
  | 'DEADLINE_WARNING'
  | 'DEADLINE_EXTENDED'
  | 'STAGE_DEVOLVED'
  | 'REWORK'
  | 'SCAN_INVITE'
  | 'SCAN_ROLE_UPDATED'
  | 'SCAN_MEMBER_REMOVED'
  | 'SCAN_OWNERSHIP_TRANSFER'
  | 'QC_ISSUE'
  | 'APPLICATION'
  | 'APPLICATION_RECEIVED'
  | 'APPLICATION_APPROVED'
  | 'APPLICATION_UPDATE'
  | 'SYSTEM';

export type ScanNotificationEventCategory = 'CHAT' | 'MURAL' | 'RECRUITMENT' | 'PIPELINE' | 'OPERATIONAL';

export interface ScanNotificationParams {
  recipientUserId: string;
  actorUserId?: string | null;
  type: ScanNotificationType;
  title: string;
  body: string;
  deepLink: string;
  scanId: string;
  context?: string;
  meta?: Record<string, string>;
  entityType?: string;
  entityId?: string;
  expiresAt?: string | Date | null;
  metadata?: Record<string, any> | null;
  priority?: 'URGENT' | 'NORMAL' | 'INFO';
  dedupeKey: string;
  eventCategory?: ScanNotificationEventCategory;
  skipEmail?: boolean;
  platform?: any;
}

async function resolveContact(userId: string, platformEnv?: any): Promise<{ email: string | null; name: string | undefined }> {
  return resolveRecipientContact(userId, platformEnv);
}

/**
 * Authoritative Scan notification write.  The durable row and dedupe key are
 * committed by one YSQL function; Realtime clients only observe the result.
 */
export async function createScanNotification(params: ScanNotificationParams) {
  // Ações do próprio usuário nunca disparam notificação para si mesmo
  if (params.actorUserId && params.actorUserId === params.recipientUserId) {
    return { notificationId: null, emailQueued: false, skippedSelf: true };
  }

  const platformEnv = params.platform?.env;
  const scanType = ([
    'MENTION',
    'ROLE_MENTION',
    'REPLY_CHAT',
    'MURAL_POST',
    'TASK_ASSIGNED',
    'STAGE_READY',
    'PIPELINE_STAGE_AVAILABLE',
    'SCAN_CHAPTER_PUBLISHED',
    'TASK_REMINDER_STALE',
    'STAGE_UNCLAIMED_REMINDER',
    'DEADLINE_WARNING',
    'DEADLINE_EXTENDED',
    'STAGE_DEVOLVED',
    'REWORK',
    'SCAN_INVITE',
    'SCAN_ROLE_UPDATED',
    'SCAN_MEMBER_REMOVED',
    'SCAN_OWNERSHIP_TRANSFER',
    'QC_ISSUE',
    'APPLICATION',
    'APPLICATION_RECEIVED',
    'APPLICATION_APPROVED',
    'APPLICATION_UPDATE',
    'SYSTEM'
  ] as string[]).includes(params.type)
    ? params.type
    : 'SYSTEM';
  const result = await executePostgresSql<{ result: any }>(
    `SELECT public.create_scan_notification_ysql($1,$2,$3,$4,$5,$6,$7,$8) AS result`,
    [
      params.scanId,
      params.recipientUserId,
      params.actorUserId || null,
      scanType,
      params.title,
      params.body,
      params.deepLink,
      params.dedupeKey
    ],
    platformEnv
  );
  const notification = result.rows[0]?.result;
  if (!notification?.notification_id || notification?.idempotent) {
    return {
      notificationId: notification?.notification_id || null,
      globalNotificationId: null,
      emailQueued: false,
      deduped: !!notification?.idempotent
    };
  }

  // Canal 1 (Central Global do Perfil /notificacoes): espelhar com email_state='NONE' para coexistência sem reenviar e-mails
  let globalNotificationId: string | null = null;
  try {
    const globalDedupeKey = `scan:${params.scanId}:${params.dedupeKey}`;
    const globalRes = await executePostgresSql<{ id: string }>(
      `INSERT INTO public.notifications
         (user_id, actor_user_id, kind, type, title, body, href, dedupe_key, priority, scan_id, context, entity_type, entity_id, email_state)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'SCAN',$12,'NONE')
       ON CONFLICT (user_id, dedupe_key) DO NOTHING
       RETURNING id`,
      [
        params.recipientUserId,
        params.actorUserId || null,
        scanType.toLowerCase(),
        scanType,
        params.title,
        params.body,
        params.deepLink || '#',
        globalDedupeKey,
        params.priority || 'NORMAL',
        params.scanId,
        params.context || null,
        String(notification.notification_id)
      ],
      platformEnv
    );
    globalNotificationId = globalRes.rows[0]?.id ? String(globalRes.rows[0].id) : null;
  } catch (globalErr: any) {
    if (globalErr?.code !== '42P01') {
      console.error('[SCAN_GLOBAL_NOTIFICATION_MIRROR_FAILED]', {
        message: String(globalErr?.message || globalErr).slice(0, 200)
      });
    }
  }

  let emailQueued = false;
  let outboxId: string | undefined;
  // Respostas em comentários públicos da página da Scan e REPLY_CHAT ficam apenas na central do site;
  // pipeline/equipe/menções internas (incluindo Mural interno)/avisos relevantes do Mural saem via Sender.
  const isChatEmail =
    (params.eventCategory === 'CHAT' || params.eventCategory === 'MURAL') &&
    (params.type === 'MENTION' || params.type === 'ROLE_MENTION' || params.type === 'MURAL_POST');
  const effectiveEntityType =
    params.entityType || (params.eventCategory === 'MURAL' ? 'SCAN_MURAL' : params.eventCategory === 'CHAT' ? 'SCAN_CHAT' : undefined);
  const routeDecision = resolveEmailRoute(params.type, {
    scanId: params.scanId,
    entityType: effectiveEntityType
  });

  let rateLimited = false;
  if (!params.skipEmail && isChatEmail && routeDecision.sendEmail) {
    try {
      const burst = await executePostgresSql<{ cnt: number }>(
        `SELECT count(*)::int AS cnt
         FROM public.scan_email_outbox_ysql
         WHERE scan_id = $1
           AND recipient_user_id = $2
           AND created_at > now() - interval '5 minutes'
           AND (
             idempotency_key LIKE 'email:chat:%'
             OR subject ILIKE '%mencionou você no chat%'
             OR subject ILIKE '%respondeu sua mensagem%'
             OR subject ILIKE '%nova resposta no chat%'
           )`,
        [params.scanId, params.recipientUserId],
        platformEnv
      );
      if (Number(burst.rows[0]?.cnt ?? 0) >= 3) {
        rateLimited = true;
      }
    } catch {
      // Fail open for legitimate team chat notifications if count query errors in isolated mocks.
    }
  }
  const effectiveSkipEmail =
    Boolean(params.skipEmail) ||
    params.type === 'REPLY_COMMENT' ||
    params.type === 'REPLY_CHAT' ||
    !routeDecision.sendEmail ||
    rateLimited;
  if (!effectiveSkipEmail) {
    const recipient = await resolveContact(params.recipientUserId, platformEnv);
    const blockedSynthetic =
      recipient.email &&
      !isAutomatedTestRuntime() &&
      !isEmailSinkEnabled(platformEnv) &&
      isTestOrSyntheticPayload({ toEmail: recipient.email, subject: params.title });
    if (blockedSynthetic) {
      console.warn('[SCAN_OUTBOX_SKIPPED_SYNTHETIC]');
    } else if (recipient.email) {
      const actor = params.actorUserId ? await resolveContact(params.actorUserId, platformEnv) : null;
      const { subject, html, text } = generateEmailHtml({
        type: params.type,
        title: params.title,
        body: params.body,
        deepLink: params.deepLink,
        context: params.context || null,
        recipientName: recipient.name,
        actorName: actor?.name,
        meta: params.meta
      });
      const priority = [
        'MENTION',
        'ROLE_MENTION',
        'MURAL_POST',
        'TASK_ASSIGNED',
        'STAGE_READY',
        'DEADLINE_WARNING',
        'QC_ISSUE',
        'APPLICATION_APPROVED',
        'SCAN_INVITE',
        'SCAN_MEMBER_REMOVED',
        'SCAN_OWNERSHIP_TRANSFER'
      ].includes(params.type)
        ? 'HIGH'
        : params.priority || 'NORMAL';
      const idempotencyKey = isChatEmail
        ? `email:chat:${notification.notification_id}`
        : `email:${notification.notification_id}`;
      const expiresAtIso =
        params.expiresAt instanceof Date
          ? params.expiresAt.toISOString()
          : typeof params.expiresAt === 'string' && params.expiresAt.trim()
            ? params.expiresAt
            : null;
      const serializedMetadata = params.metadata ? JSON.stringify(params.metadata) : null;
      let queued: { rows: Array<{ id: string }> };
      try {
        queued = await executePostgresSql<{ id: string }>(
          `INSERT INTO public.scan_email_outbox_ysql
            (scan_id, recipient_user_id, recipient_email, subject, html_body, text_body, priority, idempotency_key,
             event_type, provider, entity_type, entity_id, expires_at, metadata)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::timestamptz,$14::jsonb)
           ON CONFLICT (idempotency_key) DO NOTHING
           RETURNING id`,
          [
            params.scanId,
            params.recipientUserId,
            recipient.email,
            subject,
            html,
            text || null,
            priority,
            idempotencyKey,
            routeDecision.eventType,
            routeDecision.provider,
            effectiveEntityType || null,
            params.entityId || null,
            expiresAtIso,
            serializedMetadata
          ],
          platformEnv
        );
      } catch (colErr: any) {
        if (colErr?.code === '42703') {
          try {
            queued = await executePostgresSql<{ id: string }>(
              `INSERT INTO public.scan_email_outbox_ysql
                (scan_id, recipient_user_id, recipient_email, subject, html_body, text_body, priority, idempotency_key, event_type, provider)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
               ON CONFLICT (idempotency_key) DO NOTHING
               RETURNING id`,
              [
                params.scanId,
                params.recipientUserId,
                recipient.email,
                subject,
                html,
                text || null,
                priority,
                idempotencyKey,
                routeDecision.eventType,
                routeDecision.provider
              ],
              platformEnv
            );
          } catch (midColErr: any) {
            if (midColErr?.code === '42703') {
              try {
                queued = await executePostgresSql<{ id: string }>(
                  `INSERT INTO public.scan_email_outbox_ysql
                    (scan_id, recipient_user_id, recipient_email, subject, html_body, text_body, priority, idempotency_key)
                   VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
                   ON CONFLICT (idempotency_key) DO NOTHING
                   RETURNING id`,
                  [params.scanId, params.recipientUserId, recipient.email, subject, html, text || null, priority, idempotencyKey],
                  platformEnv
                );
              } catch (legacyColErr: any) {
                if (legacyColErr?.code === '42703') {
                  queued = await executePostgresSql<{ id: string }>(
                    `INSERT INTO public.scan_email_outbox_ysql
                      (scan_id, recipient_user_id, recipient_email, subject, html_body, priority, idempotency_key)
                     VALUES ($1,$2,$3,$4,$5,$6,$7)
                     ON CONFLICT (idempotency_key) DO NOTHING
                     RETURNING id`,
                    [params.scanId, params.recipientUserId, recipient.email, subject, html, priority, idempotencyKey],
                    platformEnv
                  );
                } else {
                  throw legacyColErr;
                }
              }
            } else {
              throw midColErr;
            }
          }
        } else {
          throw colErr;
        }
      }
      outboxId = queued.rows[0]?.id;
      emailQueued = !!outboxId;
      if (emailQueued && outboxId) {
        if (!params.platform) {
          await processPendingEmailOutbox(10, outboxId, platformEnv).catch((error) => {
            console.error('[SCAN_OUTBOX] dispatch failed', { message: String(error?.message || error).slice(0, 200) });
          });
        } else if (canDispatchOutboxImmediately(params.platform)) {
          scheduleImmediateOutboxTask(() => processPendingEmailOutbox(1, outboxId, platformEnv));
        }
      }
    }
  }
  return { notificationId: notification.notification_id, globalNotificationId, emailQueued, outboxId, deduped: false };
}

export interface SyncScanMessageNotificationsParams {
  scanId: string;
  messageId: string;
  channelId?: string | null;
  body: string;
  isDeleted?: boolean;
  platform?: any;
}

const REVOKED_CHAT_PREVIEW_FALLBACK = 'Conteúdo indisponível (acesso restrito).';
const DELETED_CHAT_PREVIEW_FALLBACK = 'Mensagem removida';

/**
 * Synchronizes existing scan_notifications and mirrored global notifications
 * when a Scan chat message is edited or deleted.
 * Preserves notification id, read_at/is_read, and created_at, creates zero
 * duplicates, queues zero emails, and masks snippets for revoked members/ACLs.
 */
export async function syncScanMessageNotificationPreviews(
  params: SyncScanMessageNotificationsParams
): Promise<{ updatedCount: number; maskedCount: number }> {
  const scanId = String(params.scanId || '').trim();
  const messageId = String(params.messageId || '').trim();
  if (!scanId || !messageId) {
    return { updatedCount: 0, maskedCount: 0 };
  }

  const platformEnv = params.platform?.env;
  const rawBody = String(params.body || '').trim();
  const nextBody = params.isDeleted
    ? DELETED_CHAT_PREVIEW_FALLBACK
    : rawBody.length > 200
      ? `${rawBody.slice(0, 200)}...`
      : rawBody;

  const scanMatches = await executePostgresSql<{ id: string; user_id: string }>(
    `SELECT id, user_id
     FROM public.scan_notifications
     WHERE scan_id = $1
       AND type IN ('MENTION', 'ROLE_MENTION', 'REPLY_CHAT')
       AND (
         deep_link LIKE ('%messageId=' || $2 || '#%')
         OR deep_link LIKE ('%messageId=' || $2 || '&%')
         OR deep_link LIKE ('%messageId=' || $2)
       )`,
    [scanId, messageId],
    platformEnv
  ).catch(() => ({ rows: [] as Array<{ id: string; user_id: string }> }));

  let globalMatches: Array<{ id: string; user_id: string }> = [];
  const scanNotifIds = scanMatches.rows.map((r) => String(r.id)).filter(Boolean);
  try {
    const globalRes = await executePostgresSql<{ id: string; user_id: string }>(
      `SELECT id, user_id
       FROM public.notifications
       WHERE scan_id = $1
         AND (
           (cardinality($3::text[]) > 0 AND entity_type = 'SCAN' AND entity_id = ANY($3::text[]))
           OR (
             href LIKE ('%messageId=' || $2 || '#%')
             OR href LIKE ('%messageId=' || $2 || '&%')
             OR href LIKE ('%messageId=' || $2)
           )
         )`,
      [scanId, messageId, scanNotifIds],
      platformEnv
    );
    globalMatches = globalRes.rows || [];
  } catch (err: any) {
    if (err?.code !== '42P01' && err?.code !== '42703') {
      console.error('[SCAN_NOTIF_SYNC_GLOBAL_LOOKUP_FAILED]', {
        message: String(err?.message || err).slice(0, 200)
      });
    }
  }

  const recipientIds = Array.from(
    new Set([
      ...scanMatches.rows.map((r) => String(r.user_id)),
      ...globalMatches.map((r) => String(r.user_id))
    ].filter(Boolean))
  );

  if (recipientIds.length === 0) {
    return { updatedCount: 0, maskedCount: 0 };
  }

  const applyBodyUpdate = async (targetUserIds: string[], bodyValue: string): Promise<number> => {
    if (targetUserIds.length === 0) return 0;
    const updScan = await executePostgresSql<{ id: string }>(
      `UPDATE public.scan_notifications
       SET body = $3
       WHERE scan_id = $1
         AND user_id = ANY($4::uuid[])
         AND type IN ('MENTION', 'ROLE_MENTION', 'REPLY_CHAT')
         AND (
           deep_link LIKE ('%messageId=' || $2 || '#%')
           OR deep_link LIKE ('%messageId=' || $2 || '&%')
           OR deep_link LIKE ('%messageId=' || $2)
         )
       RETURNING id`,
      [scanId, messageId, bodyValue, targetUserIds],
      platformEnv
    ).catch(() => ({ rows: [] as Array<{ id: string }>, rowCount: 0 }));

    const updatedIds = updScan.rows.map((r) => String(r.id)).filter(Boolean);
    const idsForGlobal = updatedIds.length > 0 ? updatedIds : scanNotifIds;
    let updGlobalCount = 0;
    try {
      const updGlobal = await executePostgresSql(
        `UPDATE public.notifications
         SET body = $3
         WHERE scan_id = $1
           AND user_id = ANY($4::uuid[])
           AND (
             (cardinality($5::text[]) > 0 AND entity_type = 'SCAN' AND entity_id = ANY($5::text[]))
             OR (
               href LIKE ('%messageId=' || $2 || '#%')
               OR href LIKE ('%messageId=' || $2 || '&%')
               OR href LIKE ('%messageId=' || $2)
             )
           )`,
        [scanId, messageId, bodyValue, targetUserIds, idsForGlobal],
        platformEnv
      );
      updGlobalCount = Number(updGlobal.rowCount ?? 0);
    } catch (err: any) {
      if (err?.code !== '42P01' && err?.code !== '42703') {
        console.error('[SCAN_NOTIF_SYNC_GLOBAL_UPDATE_FAILED]', {
          message: String(err?.message || err).slice(0, 200)
        });
      }
    }

    return Math.max(updatedIds.length, updGlobalCount);
  };

  if (params.isDeleted) {
    const maskedCount = await applyBodyUpdate(recipientIds, DELETED_CHAT_PREVIEW_FALLBACK);
    return { updatedCount: 0, maskedCount };
  }

  // Verify active Scan membership + current private channel ACL so revoked users never receive edited private text.
  const memberRolesRes = await executePostgresSql<{ user_id: string; role: string }>(
    `SELECT user_id, role
     FROM public.scan_members
     WHERE scan_id = $1
       AND user_id = ANY($2::uuid[])
       AND COALESCE(hidden_by_admin, false) = false`,
    [scanId, recipientIds],
    platformEnv
  ).catch(() => ({ rows: [] as Array<{ user_id: string; role: string }> }));
  const roleByUserId = new Map(memberRolesRes.rows.map((r) => [String(r.user_id), String(r.role)]));

  let effectivePermissions: ReturnType<typeof resolveEffectiveChannelPermissions> | null = null;
  const positionsByUserId = new Map<string, Set<string>>();
  if (params.channelId) {
    const chRes = await executePostgresSql<any>(
      `SELECT is_private, allowed_roles, allowed_position_ids, allowed_user_ids, denied_user_ids,
              inherit_category_permissions, category_id
       FROM public.scan_channels
       WHERE id = $1 AND scan_id = $2
       LIMIT 1`,
      [params.channelId, scanId],
      platformEnv
    ).catch(() => ({ rows: [] as any[] }));
    const chRow = chRes.rows[0] || null;
    if (chRow) {
      let catRow: any = null;
      if (chRow.inherit_category_permissions !== false && chRow.category_id) {
        const catRes = await executePostgresSql<any>(
          'SELECT * FROM public.scan_chat_categories WHERE id = $1 AND scan_id = $2 LIMIT 1',
          [chRow.category_id, scanId],
          platformEnv
        ).catch(() => ({ rows: [] as any[] }));
        catRow = catRes.rows[0] || null;
      }
      effectivePermissions = resolveEffectiveChannelPermissions(chRow, catRow);
    }

    const posRes = await executePostgresSql<{ user_id: string; position_id: string }>(
      `SELECT user_id, position_id
       FROM public.scan_member_positions
       WHERE scan_id = $1
         AND user_id = ANY($2::uuid[])
         AND COALESCE(hidden_by_admin, false) = false`,
      [scanId, recipientIds],
      platformEnv
    ).catch(() => ({ rows: [] as Array<{ user_id: string; position_id: string }> }));
    for (const row of posRes.rows) {
      const uid = String(row.user_id);
      let set = positionsByUserId.get(uid);
      if (!set) {
        set = new Set<string>();
        positionsByUserId.set(uid, set);
      }
      set.add(String(row.position_id));
    }
  }

  const authorizedIds: string[] = [];
  const revokedIds: string[] = [];
  for (const uid of recipientIds) {
    const role = roleByUserId.get(uid);
    if (!role) {
      revokedIds.push(uid);
      continue;
    }
    if (
      effectivePermissions &&
      !canUserAccessChannel(effectivePermissions, role, positionsByUserId.get(uid) || new Set<string>(), uid)
    ) {
      revokedIds.push(uid);
      continue;
    }
    authorizedIds.push(uid);
  }

  const [updatedCount, maskedCount] = await Promise.all([
    applyBodyUpdate(authorizedIds, nextBody),
    applyBodyUpdate(revokedIds, REVOKED_CHAT_PREVIEW_FALLBACK)
  ]);

  return { updatedCount, maskedCount };
}
