import { isControlledFallbackEnabled, sendTransactionalEmail } from './email-service';
import { isAutomatedTestRuntime, isEmailSinkEnabled, isTestOrSyntheticPayload } from './email-guard';
import {
  computeOutboxRetryDisposition,
  reconcileOutboxItemWithProvider,
  verifyOutboxItemEligibility
} from './email-outbox-reliability';
import { inferLegacyOutboxRouting, isProviderAllowedForCategory, resolveEmailRoute } from './email-router';
import { generateEmailHtml } from './email-templates';
import { canDispatchOutboxImmediately, scheduleImmediateOutboxTask } from './immediate-outbox';
import { resolveRecipientContact } from './recipient-identity';
import { executePostgresSql } from './postgres';
import { stripSpoilers } from '$lib/comments';

export { canDispatchOutboxImmediately, scheduleImmediateOutboxTask };

export type NotificationType =
  | 'MENTION'
  | 'ROLE_MENTION'
  | 'REPLY_CHAT'
  | 'REPLY_COMMENT'
  | 'COMMENT'
  | 'NEW_CHAPTER'
  | 'CHAPTER_PUBLISHED'
  | 'BULK_CHAPTERS'
  | 'NEW_WORK'
  | 'WORK_UPDATED'
  | 'LEVEL_UP'
  | 'ACHIEVEMENT'
  | 'LIKE'
  | 'REACTION'
  | 'TASK_ASSIGNED'
  | 'STAGE_READY'
  | 'PIPELINE_STAGE_AVAILABLE'
  | 'SCAN_CHAPTER_PUBLISHED'
  | 'TASK_REMINDER_STALE'
  | 'STAGE_UNCLAIMED_REMINDER'
  | 'DEADLINE_WARNING'
  | 'DEADLINE_EXTENDED'
  | 'STAGE_DEVOLVED'
  | 'SECURITY_PASSWORD_CHANGED'
  | 'SECURITY_EMAIL_CHANGED'
  | 'SECURITY_2FA_ENABLED'
  | 'SECURITY_2FA_DISABLED'
  | 'SECURITY_RECOVERY_CODES_REGENERATED'
  | 'SECURITY_SESSIONS_REVOKED'
  | 'ACCOUNT_STATUS_CHANGED'
  | 'SCAN_INVITE'
  | 'SCAN_ROLE_UPDATED'
  | 'SCAN_MEMBER_REMOVED'
  | 'SCAN_OWNERSHIP_TRANSFER'
  | 'STAFF_ROLE_UPDATED'
  | 'QC_ISSUE'
  | 'REWORK'
  | 'APPLICATION'
  | 'APPLICATION_RECEIVED'
  | 'APPLICATION_APPROVED'
  | 'APPLICATION_UPDATE'
  | 'MURAL_POST'
  | 'TICKET_SCAN_APPLICATION'
  | 'TICKET_REPORT'
  | 'TICKET_MODERATION'
  | 'TICKET_WORK_REQUEST'
  | 'TICKET_ASSIGNED'
  | 'SYSTEM_ANNOUNCEMENT'
  | 'GENERIC'
  | 'SYSTEM';

export type NotificationPriority = 'URGENT' | 'NORMAL' | 'INFO';

export interface CreateNotificationParams {
  recipientUserId: string;
  actorUserId?: string | null;
  type: NotificationType;
  title: string;
  body: string;
  deepLink: string;
  context?: string;
  meta?: Record<string, string>;
  entityType?: string;
  entityId?: string;
  scanId?: string | null;
  priority?: NotificationPriority;
  dedupeKey?: string;
  expiresAt?: string | Date | null;
  metadata?: Record<string, any> | null;
  skipEmail?: boolean;
  platform?: any;
}

export interface NotificationResult {
  notificationId: string | null;
  emailQueued: boolean;
  outboxId?: string;
  skippedSelf?: boolean;
  deduped?: boolean;
}

async function resolveUserContact(userId: string, platformEnv?: any): Promise<{ email: string | null; name: string | undefined }> {
  return resolveRecipientContact(userId, platformEnv);
}

interface MemberNotifPrefs {
  email_new_chapters: boolean;
  email_mentions: boolean;
  email_replies: boolean;
  email_activity: boolean;
  inapp_new_chapters: boolean;
  inapp_mentions: boolean;
  inapp_replies: boolean;
  inapp_activity: boolean;
}

export const READER_ACTIVITY_EMAIL_DISABLED_TYPES = new Set<string>([
  'NEW_CHAPTER',
  'CHAPTER_PUBLISHED',
  'BULK_CHAPTERS',
  'NEW_WORK',
  'WORK_UPDATED',
  'REPLY_COMMENT',
  'COMMENT',
  'REPLY_CHAT',
  'LEVEL_UP',
  'ACHIEVEMENT',
  'LIKE',
  'REACTION',
  'GENERIC',
  'SECURITY_EMAIL_CHANGED',
  'DEADLINE_EXTENDED',
  'SCAN_CHAPTER_PUBLISHED'
]);

export function isReaderActivityEmailDisabled(
  type: string,
  ctx?: { scanId?: string | null; entityType?: string | null }
): boolean {
  if (READER_ACTIVITY_EMAIL_DISABLED_TYPES.has(type)) {
    return true;
  }
  if ((type === 'MENTION' || type === 'ROLE_MENTION' || type === 'MURAL_POST') && (ctx?.entityType === 'COMMENT' || !ctx?.scanId)) {
    return true;
  }
  return !resolveEmailRoute(type, ctx).sendEmail;
}

function isMandatoryOperationalType(
  type: string,
  ctx?: { scanId?: string | null; entityType?: string | null }
): boolean {
  if (type === 'SECURITY_EMAIL_CHANGED' || type === 'REPLY_CHAT' || type === 'DEADLINE_EXTENDED' || type === 'SCAN_CHAPTER_PUBLISHED') {
    return false;
  }
  if (type === 'MURAL_POST') {
    return Boolean(ctx?.scanId) && ctx?.entityType !== 'COMMENT';
  }
  return (
    type.startsWith('SECURITY_') ||
    type.startsWith('AUTH_') ||
    type.startsWith('TICKET_') ||
    type.startsWith('TASK_') ||
    type.startsWith('STAGE_') ||
    type.startsWith('SCAN_') ||
    type.startsWith('DEADLINE_') ||
    type === 'ACCOUNT_STATUS_CHANGED' ||
    type === 'STAFF_ROLE_UPDATED' ||
    type === 'QC_ISSUE' ||
    type === 'APPLICATION' ||
    type === 'APPLICATION_RECEIVED' ||
    type === 'APPLICATION_APPROVED' ||
    type === 'APPLICATION_UPDATE' ||
    type === 'SYSTEM' ||
    type === 'SYSTEM_ANNOUNCEMENT'
  );
}

async function resolveNotificationEligibility(
  userId: string,
  type: NotificationType,
  platformEnv?: any,
  ctx?: { scanId?: string | null; entityType?: string | null }
): Promise<{ inApp: boolean; email: boolean }> {
  // Mandatory security/auth/admin/pipeline alerts can never be suppressed by reader preferences.
  if (isMandatoryOperationalType(type, ctx)) {
    return { inApp: true, email: true };
  }

  const emailDisabled = isReaderActivityEmailDisabled(type, ctx);

  let prefs: MemberNotifPrefs | null;
  try {
    const res = await executePostgresSql<MemberNotifPrefs>(
      `SELECT email_new_chapters, email_mentions, email_replies, email_activity,
              inapp_new_chapters, inapp_mentions, inapp_replies, inapp_activity
       FROM public.member_notification_preferences
       WHERE user_id = $1::uuid
       LIMIT 1;`,
      [userId],
      platformEnv
    );
    prefs = res.rows[0] || null;
  } catch {
    // Graceful default when preferences table is absent in isolated unit fixtures.
    return { inApp: true, email: !emailDisabled };
  }

  if (!prefs) return { inApp: true, email: !emailDisabled };

  if (type === 'NEW_CHAPTER' || type === 'CHAPTER_PUBLISHED' || type === 'BULK_CHAPTERS' || type === 'NEW_WORK' || type === 'WORK_UPDATED') {
    return {
      inApp: prefs.inapp_new_chapters !== false,
      email: false
    };
  }
  if (type === 'MENTION' || type === 'ROLE_MENTION') {
    return {
      inApp: prefs.inapp_mentions !== false,
      email: !emailDisabled && prefs.email_mentions !== false
    };
  }
  if (type === 'REPLY_COMMENT' || type === 'COMMENT') {
    return {
      inApp: prefs.inapp_replies !== false,
      email: false
    };
  }
  if (type === 'LEVEL_UP' || type === 'ACHIEVEMENT' || type === 'LIKE' || type === 'REACTION' || type === 'GENERIC') {
    return {
      inApp: prefs.inapp_activity !== false,
      email: false
    };
  }
  if (type === 'MURAL_POST') {
    return {
      inApp: prefs.inapp_activity !== false,
      email: !emailDisabled
    };
  }
  return { inApp: true, email: resolveEmailRoute(type, ctx).sendEmail && !emailDisabled };
}

/**
 * Cria uma notificação no sistema global.
 * 
 * Regras:
 * 1. Não notifica auto-ações (ex: A menciona A, A responde A).
 * 2. Eventos de sistema (LEVEL_UP, ACHIEVEMENT) notificam o próprio usuário.
 * 3. Persiste em public.notifications como fonte de verdade.
 * 4. Se scanId presente, sincroniza com scan_notifications.
 * 5. Deriva automaticamente o registro em scan_email_outbox_ysql com idempotência.
 * 6. Dispara o processamento assíncrono do e-mail.
 */
export async function createNotification(
  params: CreateNotificationParams,
  platformParam?: any
): Promise<NotificationResult> {
  const {
    recipientUserId,
    actorUserId = null,
    type,
    title,
    body,
    deepLink,
    context,
    meta,
    entityType,
    entityId,
    scanId = null,
    priority = 'NORMAL',
    dedupeKey,
    expiresAt = null,
    metadata = null,
    skipEmail = false,
    platform: paramPlatform
  } = params;

  const platform = paramPlatform || platformParam;

  // 1. Auto-notificação permitida estritamente para eventos de progressão/sistema do próprio usuário.
  // Menções a si próprio (@seunome) ou ações originadas pelo próprio usuário NUNCA notificam o autor.
  const isSelfAllowed =
    type === 'LEVEL_UP' ||
    type === 'ACHIEVEMENT' ||
    type === 'APPLICATION_RECEIVED' ||
    type.startsWith('SECURITY_');
  if (!isSelfAllowed && actorUserId && actorUserId === recipientUserId) {
    return { notificationId: null, emailQueued: false, skippedSelf: true };
  }

  const eligibility = await resolveNotificationEligibility(recipientUserId, type, platform?.env, { scanId, entityType });
  if (!eligibility.inApp) {
    return { notificationId: null, emailQueued: false };
  }
  const routeCheck = resolveEmailRoute(type, { scanId, entityType });
  const effectiveSkipEmail = skipEmail || !eligibility.email || !routeCheck.sendEmail;

  // 2. Chave determinística de deduplicação
  const cleanDedupeKey = dedupeKey || `${type}:${recipientUserId}:${entityId || deepLink || Date.now()}`;

  // 3. Persistir em public.notifications via YugabyteDB
  let notificationId: string | null = null;
  try {
    const notifRes = await executePostgresSql<{ id: string }>(
      `INSERT INTO public.notifications (
         id, user_id, actor_user_id, kind, type, title, body, href, dedupe_key, priority, scan_id, context, entity_type, entity_id, created_at
       ) VALUES (
         gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW()
       )
       ON CONFLICT (user_id, dedupe_key) DO NOTHING
       RETURNING id;`,
      [
        recipientUserId,
        actorUserId,
        type.toLowerCase(),
        type,
        title,
        body,
        deepLink,
        cleanDedupeKey,
        priority,
        scanId,
        context || null,
        entityType || null,
        entityId || null
      ],
      platform?.env
    );

    if (notifRes.rows[0]?.id) {
      notificationId = notifRes.rows[0].id;
    } else {
      // Deduped: fetch existing notification ID
      const existRes = await executePostgresSql<{ id: string }>(
        `SELECT id FROM public.notifications WHERE user_id = $1 AND dedupe_key = $2 LIMIT 1;`,
        [recipientUserId, cleanDedupeKey],
        platform?.env
      ).catch(() => ({ rows: [] }));
      if (existRes.rows[0]?.id) {
        return { notificationId: existRes.rows[0].id, emailQueued: false, deduped: true };
      }
    }
  } catch (err: any) {
    console.warn('[NOTIF] Erro ao persistir notification em YugabyteDB:', err?.message);
  }

  // 4. Sincronizar com scan_notifications se houver scan_id
  if (scanId && notificationId) {
    const scanType = ['MENTION', 'ROLE_MENTION', 'TASK_ASSIGNED', 'STAGE_READY', 'QC_ISSUE', 'APPLICATION', 'SYSTEM'].includes(type)
      ? type
      : 'SYSTEM';

    try {
      await executePostgresSql(
        `INSERT INTO public.scan_notifications (id, scan_id, user_id, type, title, body, deep_link, created_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, NOW());`,
        [scanId, recipientUserId, scanType, title, body, deepLink],
        platform?.env
      );
    } catch (e: any) {
      console.warn('[NOTIF] Aviso ao sincronizar scan_notifications em YugabyteDB:', e?.message);
    }
  }

  // 5. Derivar e-mail outbox
  let emailQueued = false;
  let outboxId: string | undefined = undefined;

  if (!effectiveSkipEmail && notificationId) {
    const { email: recipientEmail, name: recipientName } = await resolveUserContact(recipientUserId, platform?.env);

    if (recipientEmail) {
      // Obter nome do actor para personalização
      let actorName: string | undefined = undefined;
      if (actorUserId) {
        const contact = await resolveUserContact(actorUserId, platform?.env);
        actorName = contact.name;
      }

      const { subject, html, text } = generateEmailHtml({
        type,
        title,
        body,
        deepLink,
        context,
        recipientName,
        actorName,
        meta
      });

      const outboxPriority = (
        type === 'STAGE_READY' ||
        type === 'TASK_ASSIGNED' ||
        type === 'DEADLINE_WARNING' ||
        type === 'QC_ISSUE' ||
        type === 'MURAL_POST' ||
        type === 'APPLICATION_APPROVED' ||
        type === 'TICKET_SCAN_APPLICATION' ||
        type === 'TICKET_MODERATION' ||
        type === 'TICKET_ASSIGNED' ||
        type === 'STAFF_ROLE_UPDATED' ||
        type === 'ACCOUNT_STATUS_CHANGED' ||
        type === 'SECURITY_PASSWORD_CHANGED' ||
        type === 'SECURITY_2FA_ENABLED' ||
        type === 'SECURITY_2FA_DISABLED' ||
        type === 'SECURITY_RECOVERY_CODES_REGENERATED' ||
        type === 'SECURITY_SESSIONS_REVOKED' ||
        type === 'SCAN_INVITE' ||
        type === 'SCAN_MEMBER_REMOVED' ||
        type === 'SCAN_OWNERSHIP_TRANSFER'
      ) ? 'HIGH' : 'NORMAL';

      const emailIdempotencyKey = `email:${notificationId}`;
      const routeDecision = resolveEmailRoute(type, { scanId, entityType });
      const expiresAtIso =
        expiresAt instanceof Date
          ? expiresAt.toISOString()
          : typeof expiresAt === 'string' && expiresAt.trim()
            ? expiresAt
            : null;
      const serializedMetadata = metadata ? JSON.stringify(metadata) : null;

      if (!routeDecision.sendEmail) {
        console.warn('[NOTIF_OUTBOX_BLOCKED_UNCLASSIFIED]', { type: routeDecision.eventType });
      } else if (
        !isAutomatedTestRuntime() &&
        !isEmailSinkEnabled(platform?.env) &&
        isTestOrSyntheticPayload({ toEmail: recipientEmail, subject: subject || title })
      ) {
        console.warn('[NOTIF_OUTBOX_SKIPPED_SYNTHETIC]');
      } else {
        try {
        let outboxRes: { rows: Array<{ id: string }> };
        try {
          outboxRes = await executePostgresSql<{ id: string }>(
            `INSERT INTO public.scan_email_outbox_ysql (
               scan_id, recipient_user_id, recipient_email, subject, html_body, text_body, priority, idempotency_key,
               event_type, provider, entity_type, entity_id, expires_at, metadata
             ) VALUES (
               $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::timestamptz, $14::jsonb
             )
             ON CONFLICT (idempotency_key) DO NOTHING
             RETURNING id;`,
            [
              scanId,
              recipientUserId,
              recipientEmail,
              subject || title || 'Notificação Project Nox',
              html,
              text || null,
              outboxPriority,
              emailIdempotencyKey,
              routeDecision.eventType,
              routeDecision.provider,
              entityType || null,
              entityId || null,
              expiresAtIso,
              serializedMetadata
            ],
            platform?.env
          );
        } catch (colErr: any) {
          if (colErr?.code === '42703') {
            try {
              outboxRes = await executePostgresSql<{ id: string }>(
                `INSERT INTO public.scan_email_outbox_ysql (
                   scan_id, recipient_user_id, recipient_email, subject, html_body, text_body, priority, idempotency_key, event_type, provider
                 ) VALUES (
                   $1, $2, $3, $4, $5, $6, $7, $8, $9, $10
                 )
                 ON CONFLICT (idempotency_key) DO NOTHING
                 RETURNING id;`,
                [
                  scanId,
                  recipientUserId,
                  recipientEmail,
                  subject || title || 'Notificação Project Nox',
                  html,
                  text || null,
                  outboxPriority,
                  emailIdempotencyKey,
                  routeDecision.eventType,
                  routeDecision.provider
                ],
                platform?.env
              );
            } catch (midColErr: any) {
              if (midColErr?.code === '42703') {
                outboxRes = await executePostgresSql<{ id: string }>(
                  `INSERT INTO public.scan_email_outbox_ysql (
                     scan_id, recipient_user_id, recipient_email, subject, html_body, priority, idempotency_key
                   ) VALUES (
                     $1, $2, $3, $4, $5, $6, $7
                   )
                   ON CONFLICT (idempotency_key) DO NOTHING
                   RETURNING id;`,
                  [
                    scanId,
                    recipientUserId,
                    recipientEmail,
                    subject || title || 'Notificação Project Nox',
                    html,
                    outboxPriority,
                    emailIdempotencyKey
                  ],
                  platform?.env
                );
              } else {
                throw midColErr;
              }
            }
          } else {
            throw colErr;
          }
        }

        if (outboxRes.rows[0]?.id) {
          emailQueued = true;
          outboxId = outboxRes.rows[0].id;
        } else {
          emailQueued = true;
        }
      } catch (outboxErr: any) {
        console.warn('[NOTIF] Erro ao inserir scan_email_outbox_ysql em YugabyteDB:', outboxErr?.message);
      }
      }

      // 6. Processamento da outbox: no ambiente Cloudflare Workers/Hyperdrive,
      // consultas YSQL NUNCA devem ser agendadas em waitUntil após a resposta para
      // preservar o ciclo de vida da conexão Yugabyte. A fila outbox persistida é
      // processada de forma assíncrona pelo cron de outbox ou endpoint dedicado.
      if (emailQueued && outboxId) {
        if (!platform) {
          await processPendingEmailOutbox(10, outboxId).catch(err => {
            console.error('[NOTIF] Erro no processamento imediato da outbox:', err);
          });
        } else if (canDispatchOutboxImmediately(platform)) {
          scheduleImmediateOutboxTask(() => processPendingEmailOutbox(1, outboxId, platform?.env));
        }
      }
    }
  }

  return { notificationId, emailQueued, outboxId };
}

/**
 * Processa itens pendentes da outbox de e-mail enviando para o Brevo.
 * Garante concorrência atômica no banco (SKIP LOCKED + Lease),
 * prioridade justa sem starvation e envio instantâneo para specificId.
 */
export async function processPendingEmailOutbox(
  limit: number = 20,
  specificId?: string,
  platformEnv?: any
): Promise<{
  processed: number;
  sent: number;
  failed: number;
  details: any[];
}> {
  return processYsqlScanEmailOutbox(limit, specificId, platformEnv);
}

/**
 * Scan-only mail delivery path.  It deliberately uses the YSQL outbox created
 * by the Scan migration.  The legacy branch above remains for non-Scan public
 * notifications until those consumers are migrated independently.
 */
async function processYsqlScanEmailOutbox(limit: number, specificId: string | undefined, platformEnv: any) {
  const workerId = `scan-mailer_${Math.random().toString(36).slice(2, 8)}_${Date.now()}`;
  const claimed = specificId
    ? await executePostgresSql<any>(
        // Reprocessing a specific id must never re-claim an in-flight row: a
        // PROCESSING row may already have reached the provider, so re-sending it
        // would duplicate the e-mail. Only a due PENDING row is claimable here.
        `UPDATE public.scan_email_outbox_ysql
            SET status = 'PROCESSING', attempts = attempts + 1, worker_id = $2,
                lease_expires_at = now() + interval '300 seconds'
          WHERE id = $1 AND status = 'PENDING' AND scheduled_at <= now()
          RETURNING *`,
        [specificId, workerId],
        platformEnv
      )
    : await executePostgresSql<any>(
        `SELECT * FROM public.claim_scan_email_outbox_ysql($1,$2::uuid,$3,$4)`,
        [limit, null, 300, workerId],
        platformEnv
      );
  let sent = 0;
  let failed = 0;
  const details: any[] = [];
  const rowsToProcess = claimed.rows || [];
  const OUTBOX_WORKER_CONCURRENCY = 4;
  const shortCircuitedProviders = new Map<string, any>();

  const persistCancel = async (item: any, reason: string) => {
    await executePostgresSql(
      `UPDATE public.scan_email_outbox_ysql
          SET status='CANCELLED', delivery_status='SKIPPED', last_error=$2,
              send_started_at=NULL, lease_expires_at=NULL
        WHERE id=$1`,
      [item.id, `ineligible:${reason}`.slice(0, 300)],
      platformEnv
    ).catch(() => {});
  };

  const processItem = async (item: any) => {
    const inferred = inferLegacyOutboxRouting(item);
    const routeCheck = resolveEmailRoute(inferred.eventType, {
      scanId: item.scan_id ?? null,
      entityType: item.entity_type ?? null
    });

    if (!routeCheck.sendEmail) {
      await executePostgresSql(
        `UPDATE public.scan_email_outbox_ysql
            SET status='FAILED', delivery_status='BLOCKED', failure_class='PERMANENT_4XX',
                last_error=$2, send_started_at=NULL, lease_expires_at=NULL
          WHERE id=$1`,
        [item.id, `unclassified_or_disabled:${inferred.eventType}`.slice(0, 300)],
        platformEnv
      ).catch(async (err: any) => {
        if (err?.code === '42703') {
          await executePostgresSql(
            `UPDATE public.scan_email_outbox_ysql
                SET status='FAILED', delivery_status='BLOCKED', last_error=$2,
                    send_started_at=NULL, lease_expires_at=NULL
              WHERE id=$1`,
            [item.id, `unclassified_or_disabled:${inferred.eventType}`.slice(0, 300)],
            platformEnv
          );
        }
      });
      failed++;
      details.push({ id: item.id, status: 'FAILED', provider: inferred.provider, reason: 'blocked_route' });
      return;
    }

    const eligibility = await verifyOutboxItemEligibility(item, inferred.eventType, platformEnv);
    if (!eligibility.eligible) {
      await persistCancel(item, eligibility.reason || 'ineligible');
      details.push({ id: item.id, status: 'CANCELLED', provider: inferred.provider, reason: eligibility.reason });
      return;
    }

    const requestKey = `${item.id}:${item.attempts || 1}`;
    await executePostgresSql(
      `UPDATE public.scan_email_outbox_ysql
       SET send_started_at = now(), provider_request_key = $2, delivery_status = 'SENDING'
       WHERE id = $1`,
      [item.id, requestKey],
      platformEnv
    );

    const effectiveProvider = isProviderAllowedForCategory(routeCheck.category, inferred.provider)
      ? inferred.provider
      : routeCheck.provider;
    const cachedCircuit = shortCircuitedProviders.get(effectiveProvider);
    const canBypassCircuitViaFallback =
      routeCheck.fallbackChain.some((fb) => fb !== effectiveProvider && isProviderAllowedForCategory(routeCheck.category, fb)) &&
      isControlledFallbackEnabled(platformEnv);

    const result =
      cachedCircuit && !canBypassCircuitViaFallback
        ? { ...cachedCircuit, sentToNetwork: false }
        : await sendTransactionalEmail({
            eventType: inferred.eventType,
            toEmail: item.recipient_email,
            subject: item.subject,
            htmlContent: item.html_body,
            textContent: item.text_body || undefined,
            customHeaders: { 'X-Nox-Outbox-Id': item.id, 'X-Nox-Request-Key': requestKey },
            tags: ['nox', effectiveProvider, String(item.priority || 'normal').toLowerCase()],
            scanId: item.scan_id ?? null,
            entityType: item.entity_type ?? null,
            expiresAt: item.expires_at ?? undefined,
            preferredProvider: effectiveProvider,
            idempotencyKey: item.idempotency_key || item.id,
            outboxId: item.id,
            platformEnv
          });

    const usedProvider = result.provider || inferred.provider;
    const latencyMs = typeof result.latencyMs === 'number' ? Math.round(result.latencyMs) : null;
    const createdAtMs = item.created_at ? Date.parse(String(item.created_at)) : Number.NaN;
    const enqueuedToSentMs = Number.isFinite(createdAtMs) ? Math.max(0, Date.now() - createdAtMs) : null;

    if (result.success) {
      const deliveryStatus = result.messageId ? 'ACCEPTED' : 'ACCEPTED_NO_ID';
      try {
        await executePostgresSql(
          `UPDATE public.scan_email_outbox_ysql
           SET status='SENT', delivery_status=$7, provider_message_id=$2,
               provider=$3, event_type=COALESCE(event_type, $4), provider_latency_ms=$5, enqueued_to_sent_ms=$6,
               failure_class=NULL, sent_at=now(), last_error=NULL, lease_expires_at=NULL
           WHERE id=$1`,
          [item.id, result.messageId || null, usedProvider, inferred.eventType, latencyMs, enqueuedToSentMs, deliveryStatus],
          platformEnv
        );
      } catch (colErr: any) {
        if (colErr?.code === '42703') {
          await executePostgresSql(
            `UPDATE public.scan_email_outbox_ysql
             SET status='SENT', delivery_status=$3, provider_message_id=$2,
                 sent_at=now(), last_error=NULL, lease_expires_at=NULL
             WHERE id=$1`,
            [item.id, result.messageId || null, deliveryStatus],
            platformEnv
          );
        } else {
          throw colErr;
        }
      }
      sent++;
      details.push({ id: item.id, status: 'SENT', deliveryStatus, provider: usedProvider, latencyMs });
    } else {
      const disp = computeOutboxRetryDisposition(result, {
        attempts: item.attempts || 1,
        createdAt: item.created_at
      });
      if (disp.isShortCircuitProvider && !shortCircuitedProviders.has(usedProvider)) {
        shortCircuitedProviders.set(usedProvider, result);
      }

      try {
        await executePostgresSql(
          `UPDATE public.scan_email_outbox_ysql
           SET status=$2, delivery_status=$3, failure_class=$9, last_error=$4,
               scheduled_at=CASE WHEN $2 = 'PENDING' THEN now() + ($5::text || ' seconds')::interval ELSE scheduled_at END,
               deferred_count=COALESCE(deferred_count, 0) + $10::int,
               provider=$6, event_type=COALESCE(event_type, $7), provider_latency_ms=$8,
               send_started_at=CASE WHEN $11::boolean THEN send_started_at ELSE NULL END,
               lease_expires_at=NULL
           WHERE id=$1`,
          [
            item.id,
            disp.status,
            disp.deliveryStatus,
            result.error || `${usedProvider} delivery failed`,
            disp.retryAfterSeconds,
            usedProvider,
            inferred.eventType,
            latencyMs,
            disp.failureClass,
            disp.incrementDeferred ? 1 : 0,
            disp.preserveSendStartedAt
          ],
          platformEnv
        );
      } catch (colErr: any) {
        if (colErr?.code === '42703') {
          await executePostgresSql(
            `UPDATE public.scan_email_outbox_ysql
             SET status=$2, delivery_status=$3, last_error=$4,
                 scheduled_at=CASE WHEN $2 = 'PENDING' THEN now() + ($5::text || ' seconds')::interval ELSE scheduled_at END,
                 send_started_at=CASE WHEN $6::boolean THEN send_started_at ELSE NULL END,
                 lease_expires_at=NULL
             WHERE id=$1`,
            [
              item.id,
              disp.status === 'DELIVERY_UNCERTAIN' ? 'PROCESSING' : disp.status,
              disp.status === 'DELIVERY_UNCERTAIN' ? 'DELIVERY_UNCERTAIN' : disp.deliveryStatus,
              result.error || `${usedProvider} delivery failed`,
              disp.retryAfterSeconds,
              disp.preserveSendStartedAt
            ],
            platformEnv
          );
        } else {
          throw colErr;
        }
      }
      failed++;
      details.push({
        id: item.id,
        status: disp.status,
        deliveryStatus: disp.deliveryStatus,
        failureClass: disp.failureClass,
        provider: usedProvider
      });
    }
  };

  let cursor = 0;
  const workerCount = Math.min(OUTBOX_WORKER_CONCURRENCY, rowsToProcess.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < rowsToProcess.length) {
        const idx = cursor++;
        await processItem(rowsToProcess[idx]);
      }
    })
  );
  try {
    await executePostgresSql(`SELECT public.purge_scan_email_outbox_ysql($1) AS removed`, [200], platformEnv);
  } catch (e) {
    console.warn('[SCAN_OUTBOX_PURGE_WARN]', e instanceof Error ? e.message : e);
  }
  return { processed: sent + failed, sent, failed, details };
}

/**
 * Reconciliação segura de linhas incertas (crash após possível aceite do
 * provedor). NÃO reenfileira sem confirmação: `queryBrevoEvents` devolve [] tanto
 * para "sem evento" quanto para "não foi possível consultar", então tratar []
 * como "não entregue" duplicaria o e-mail. Esta rotina apenas conta, sem
 * mutação, as linhas que continuam incertas e as deixa intactas (status e
 * delivery_status preservados) para uma reconciliação confirmada pelo provedor.
 * `error` sinaliza que a própria contagem falhou, para o endpoint degradar.
 */
export async function reconcileUncertainEmailOutbox(limit = 10, platformEnv?: any) {
  try {
    const bounded = Math.max(1, Math.min(Number(limit) || 10, 100));
    const rows = await executePostgresSql<any>(
      `SELECT id, recipient_email, subject, send_started_at, provider, provider_message_id, scan_id, event_type, idempotency_key, created_at
         FROM public.scan_email_outbox_ysql
        WHERE status = 'DELIVERY_UNCERTAIN'
           OR (status = 'PROCESSING' AND send_started_at IS NOT NULL
               AND send_started_at < now() - interval '5 minutes'
               AND (lease_expires_at IS NULL OR lease_expires_at < now()))
        ORDER BY send_started_at NULLS LAST
        LIMIT $1`,
      [bounded],
      platformEnv
    );

    let reconciled = 0;
    let waiting = 0;
    for (const row of rows.rows || []) {
      if (!row?.recipient_email) {
        waiting++;
        continue;
      }
      const outcome = await reconcileOutboxItemWithProvider(row, platformEnv);
      if (outcome.action === 'reconciled_sent') {
        const deliveryStatus = outcome.delivered ? 'DELIVERED' : 'ACCEPTED';
        await executePostgresSql(
          `UPDATE public.scan_email_outbox_ysql
              SET status = 'SENT',
                  delivery_status = $2,
                  provider_message_id = COALESCE($3, provider_message_id),
                  provider_event = COALESCE($4, provider_event),
                  delivered_at = CASE WHEN $5::boolean THEN COALESCE(delivered_at, now()) ELSE delivered_at END,
                  sent_at = COALESCE(sent_at, now()),
                  last_error = NULL,
                  lease_expires_at = NULL
            WHERE id = $1`,
          [row.id, deliveryStatus, outcome.messageId || null, outcome.providerEvent || 'reconciled', Boolean(outcome.delivered)],
          platformEnv
        ).catch(() => {});
        reconciled++;
      } else {
        waiting++;
      }
    }

    return { reconciled, retried: 0, waiting, error: false };
  } catch {
    return { reconciled: 0, retried: 0, waiting: 0, error: true };
  }
}

/**
 * Counts terminal FAILED scan-queue rows. The legacy
 * `get_scan_email_outbox_metrics()` reads `scan_email_outbox`, not the YSQL
 * `scan_email_outbox_ysql` table this worker uses, so it cannot see them.
 * Returns only a number (no recipient data); `error` signals a failed read.
 */
export async function countFailedScanEmailOutbox(platformEnv?: any): Promise<{ failed: number; error: boolean }> {
  try {
    const res = await executePostgresSql<{ failed: number | string }>(
      `SELECT count(*)::int AS failed FROM public.scan_email_outbox_ysql WHERE status = 'FAILED'`,
      [],
      platformEnv
    );
    return { failed: Number(res.rows[0]?.failed ?? 0), error: false };
  } catch {
    return { failed: 0, error: true };
  }
}

/**
 * Chapter e-mail relay counts. Read through the SECURITY DEFINER count function
 * because notifications has per-user RLS: a direct SELECT as the app role would
 * only see the caller's rows. Counts only; never an address.
 */
export async function countChapterEmailStates(platformEnv?: any) {
  const count = (v: unknown) => {
    if (v === null || v === undefined || v === '') return Number.NaN; // NULL/'' is not 0
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 && Number.isInteger(n) ? n : Number.NaN; // negatives/fractions/NaN
  };
  try {
    const res = await executePostgresSql<{ failed: unknown; no_address: unknown; pending: unknown; oldest_pending_seconds: unknown }>(
      `SELECT * FROM public.count_chapter_email_states_ysql()`, [], platformEnv);
    const row = res?.rows?.[0];
    const failed = count(row?.failed);
    const noAddress = count(row?.no_address);
    const pending = count(row?.pending);
    const oldestPendingSeconds = count(row?.oldest_pending_seconds);
    if (!row || ![failed, noAddress, pending, oldestPendingSeconds].every(Number.isFinite)) {
      return { failed: 0, noAddress: 0, pending: 0, oldestPendingSeconds: 0, error: true };
    }
    return { failed, noAddress, pending, oldestPendingSeconds, error: false };
  } catch {
    return { failed: 0, noAddress: 0, pending: 0, oldestPendingSeconds: 0, error: true };
  }
}

/** Relay health exposes only ok / 5-char SQLSTATE / timestamp. */
export async function countChapterEmailRelayHealth(platformEnv?: any) {
  try {
    const res = await executePostgresSql<{ ok: boolean; last_sqlstate: string | null; since: string | null }>(
      `SELECT * FROM public.chapter_email_relay_health()`, [], platformEnv);
    const row = res?.rows?.[0];
    if (!row || typeof row.ok !== 'boolean') {
      return { ok: false, lastSqlstate: null as string | null, since: null as string | null, error: true };
    }
    const lastSqlstate = typeof row.last_sqlstate === 'string' && /^[0-9A-Z]{5}$/.test(row.last_sqlstate)
      ? row.last_sqlstate
      : null;
    if (!row.ok && !lastSqlstate) {
      return { ok: false, lastSqlstate: null as string | null, since: null as string | null, error: true };
    }
    return { ok: row.ok, lastSqlstate, since: row.since ?? null, error: false };
  } catch {
    return { ok: false, lastSqlstate: null as string | null, since: null as string | null, error: true };
  }
}

/**
 * Consulta métricas e status de saúde da outbox.
 */
export async function getOutboxMetrics(platformEnv?: any) {
  try {
    const res = await executePostgresSql(`SELECT * FROM public.get_scan_email_outbox_metrics();`, [], platformEnv);
    return res.rows[0] || {};
  } catch {
    return {};
  }
}

/**
 * Aciona o envio assíncrono em segundo plano sem bloquear a resposta do servidor.
 */
export function triggerImmediateOutboxDispatch() {
  setTimeout(() => {
    processPendingEmailOutbox(20).catch(err => {
      console.error('[OUTBOX] Erro no disparo imediato:', err);
    });
  }, 100);
}

/**
 * Busca todos os administradores globais (role = 'ADMIN' não suspensos)
 * Garante lista única de IDs sem repetição
 */
export async function getGlobalAdminUserIds(platformEnv?: any): Promise<string[]> {
  try {
    const res = await executePostgresSql(
      `SELECT DISTINCT user_id FROM public.access_roles WHERE role = 'ADMIN' AND suspended = false;`,
      [],
      platformEnv
    );
    return Array.from(new Set((res.rows || []).map((r: any) => r.user_id)));
  } catch (e) {
    console.warn('[NOTIF] Erro ao buscar admins:', e);
    return [];
  }
}

/**
 * Busca administradores e moderadores responsáveis por moderação, parcerias e vínculos de obras.
 */
export async function getAdminAndModeratorUserIds(platformEnv?: any): Promise<string[]> {
  try {
    const res = await executePostgresSql(
      `SELECT DISTINCT user_id FROM public.access_roles WHERE role IN ('ADMIN', 'MODERATOR') AND suspended = false;`,
      [],
      platformEnv
    );
    return Array.from(new Set((res.rows || []).map((r: any) => r.user_id)));
  } catch (e) {
    console.warn('[NOTIF] Erro ao buscar admins e moderadores:', e);
    return [];
  }
}

/**
 * Busca todos os membros com acesso editorial/staff (ADMIN, MODERATOR e STAFF_SITE não suspensos)
 * Garante lista única de IDs sem repetição, mesmo se um usuário possuir múltiplos papéis
 */
export async function getStaffAndAdminUserIds(platformEnv?: any): Promise<string[]> {
  try {
    const res = await executePostgresSql(
      `SELECT DISTINCT user_id FROM public.access_roles WHERE role IN ('ADMIN', 'MODERATOR', 'STAFF_SITE') AND suspended = false;`,
      [],
      platformEnv
    );
    return Array.from(new Set((res.rows || []).map((r: any) => r.user_id)));
  } catch (e) {
    console.warn('[NOTIF] Erro ao buscar staff e admins:', e);
    return [];
  }
}

/**
 * Notifica administradores e moderadores sobre nova inscrição de scan
 */
export async function notifyAdminsForScanApplication(params: {
  scanName: string;
  applicantName?: string;
  scanSlug: string;
  requestId?: string | null;
  platform?: any;
}) {
  const adminIds = await getAdminAndModeratorUserIds(params.platform?.env);
  const results = [];
  const senderName = params.applicantName || 'Um usuário';
  const deepLink = params.requestId
    ? `/admin/tickets?tab=scans&ticket=${encodeURIComponent(params.requestId)}`
    : '/admin/tickets?tab=scans';
  const meta: Record<string, string> = {
    Scan: params.scanName,
    Slug: params.scanSlug,
    Responsável: senderName
  };
  if (params.requestId) meta['Solicitação'] = params.requestId;

  for (const adminId of adminIds) {
    const res = await createNotification({
      recipientUserId: adminId,
      type: 'TICKET_SCAN_APPLICATION',
      title: `Nova Inscrição de Scan: ${params.scanName}`,
      body: `A equipe de tradução "${params.scanName}" (/${params.scanSlug}) enviou uma nova proposta de parceria no Project Nox através do responsável ${senderName}.\n\nAcesse a Central de Tickets para revisar o portfólio, redes e histórico da equipe antes da homologação.`,
      deepLink,
      context: params.scanName,
      meta,
      entityType: 'SCAN_PARTNER_REQUEST',
      entityId: params.requestId || undefined,
      priority: 'URGENT',
      platform: params.platform
    });
    results.push(res);
  }
  return results;
}

/**
 * Notifica administradores e moderadores sobre nova solicitação de vínculo de obra para Scan
 */
export async function notifyAdminsForWorkRequest(params: {
  scanName: string;
  workTitle: string;
  applicantName?: string;
  requestId?: string | null;
  platform?: any;
}) {
  const adminIds = await getAdminAndModeratorUserIds(params.platform?.env);
  const results = [];
  const senderName = params.applicantName || 'Liderança da Scan';
  const deepLink = params.requestId
    ? `/admin/tickets?tab=obras&ticket=${encodeURIComponent(params.requestId)}`
    : '/admin/tickets?tab=obras';
  const meta: Record<string, string> = {
    Obra: params.workTitle,
    Scan: params.scanName,
    Solicitante: senderName
  };
  if (params.requestId) meta['Ticket'] = params.requestId;

  for (const adminId of adminIds) {
    const res = await createNotification({
      recipientUserId: adminId,
      type: 'TICKET_WORK_REQUEST',
      title: `Solicitação de Obra: ${params.workTitle} (${params.scanName})`,
      body: `A Scan "${params.scanName}" solicitou vínculo com a obra "${params.workTitle}" (enviado por ${senderName}).\n\nAcesse a Central de Tickets para aprovar ou revisar o vínculo editorial.`,
      deepLink,
      context: `${params.workTitle} — ${params.scanName}`,
      meta,
      entityType: 'WORK_LINK_REQUEST',
      entityId: params.requestId || undefined,
      priority: 'NORMAL',
      platform: params.platform
    });
    results.push(res);
  }
  return results;
}

/**
 * Notifica administradores e moderadores sigilosamente sobre ocorrência de moderação
 */
export async function notifyAdminsForModeration(params: {
  reason: string;
  details?: string;
  targetType: 'COMMENT' | 'USER';
  reportId?: string | null;
  reporterName?: string;
  targetLabel?: string;
  contextLabel?: string;
  commentSnippet?: string;
  platform?: any;
}) {
  const adminIds = await getAdminAndModeratorUserIds(params.platform?.env);
  const results = [];
  const snippet = params.commentSnippet ? `"${params.commentSnippet.slice(0, 120)}${params.commentSnippet.length > 120 ? '...' : ''}"` : '';
  const targetKind = params.targetType === 'COMMENT' ? 'Comentário' : 'Perfil de Usuário';
  const deepLink = params.reportId
    ? `/admin/tickets?tab=moderacao&ticket=${encodeURIComponent(params.reportId)}`
    : '/admin/tickets?tab=moderacao';
  const meta: Record<string, string> = {
    Alvo: params.targetLabel ? `${targetKind} (${params.targetLabel})` : targetKind,
    Motivo: params.reason
  };
  if (params.contextLabel) meta['Local'] = params.contextLabel;
  if (params.reporterName) meta['Reportado por'] = params.reporterName;
  if (params.reportId) meta['Ticket'] = params.reportId;

  const bodyText = `Uma nova ocorrência foi reportada para análise sigilosa da moderação.\n\nAlvo: ${meta.Alvo}\nMotivo: ${params.reason}${params.contextLabel ? `\nLocal: ${params.contextLabel}` : ''}${snippet ? `\nTrecho reportado: ${snippet}` : ''}${params.reporterName ? `\nReportado por: ${params.reporterName}` : ''}${params.details ? `\nObservações: ${params.details}` : ''}\n\nAcesse o ticket diretamente para inspecionar o contexto e aplicar as medidas cabíveis.`;

  for (const adminId of adminIds) {
    const res = await createNotification({
      recipientUserId: adminId,
      type: 'TICKET_MODERATION',
      title: `Ocorrência de Moderação: ${params.reason}`,
      body: bodyText,
      deepLink,
      context: params.targetLabel ? `${targetKind} — ${params.targetLabel}` : `${targetKind} Reportado`,
      meta,
      entityType: 'REPORT',
      entityId: params.reportId || undefined,
      priority: 'URGENT',
      platform: params.platform
    });
    results.push(res);
  }
  return results;
}

/**
 * Notifica admins, moderadores e staff site sobre relatório de conteúdo
 */
export async function notifyStaffForReport(params: {
  reason: string;
  details?: string;
  targetTitle: string;
  targetType: 'WORK' | 'CHAPTER';
  reportId?: string | null;
  workTitle?: string;
  chapterDisplay?: string | null;
  reporterName?: string;
  platform?: any;
}) {
  const staffIds = await getStaffAndAdminUserIds(params.platform?.env);
  const results = [];
  const deepLink = params.reportId
    ? `/admin/tickets?tab=relatorios&ticket=${encodeURIComponent(params.reportId)}`
    : '/admin/tickets?tab=relatorios';
  const meta: Record<string, string> = {
    Obra: params.workTitle || params.targetTitle,
    'Tipo do problema': params.reason
  };
  if (params.chapterDisplay) meta['Capítulo'] = params.chapterDisplay;
  if (params.reporterName) meta['Reportado por'] = params.reporterName;
  if (params.reportId) meta['Ticket'] = params.reportId;

  const bodyText = `${params.reporterName ? `O leitor ${params.reporterName}` : 'Um leitor'} identificou um problema em "${params.targetTitle}".\n\nTipo do problema: ${params.reason}${params.details ? `\nDetalhes informados: ${params.details}` : ''}\n\nAcesse o ticket diretamente na Central de Tickets para verificar a obra, inspecionar o capítulo e corrigir o erro reportado.`;

  for (const staffId of staffIds) {
    const res = await createNotification({
      recipientUserId: staffId,
      type: 'TICKET_REPORT',
      title: `Relatório de Conteúdo: ${params.targetTitle}`,
      body: bodyText,
      deepLink,
      context: params.targetTitle,
      meta,
      entityType: 'REPORT',
      entityId: params.reportId || undefined,
      priority: 'NORMAL',
      platform: params.platform
    });
    results.push(res);
  }
  return results;
}

export const DELETED_COMMENT_NOTIFICATION_PLACEHOLDER = '[Comentário removido]';

function formatCommentNotificationSnippet(rawBody: string): string {
  const safeText = stripSpoilers(String(rawBody || '')).trim();
  if (!safeText) return '';
  return safeText.length > 200 ? `${safeText.slice(0, 200)}...` : safeText;
}

/**
 * Sincroniza o preview de notificações existentes (COMMENT / MENTION / REPLY_COMMENT)
 * quando um comentário é editado, preservando id, read_at e created_at, sem duplicar nem enviar e-mails.
 */
export async function syncCommentEditNotifications(params: {
  commentId: string;
  body: string;
  platformEnv?: any;
}): Promise<number> {
  const commentId = String(params.commentId || '').trim();
  if (!commentId) return 0;
  const snippet = formatCommentNotificationSnippet(params.body);
  if (!snippet) return 0;

  const res = await executePostgresSql(
    `UPDATE public.notifications
     SET body = $1
     WHERE entity_type = 'COMMENT'
       AND entity_id = $2
       AND type IN ('COMMENT', 'MENTION', 'REPLY_COMMENT')
       AND body IS DISTINCT FROM $1;`,
    [snippet, commentId],
    params.platformEnv
  );
  return res.rowCount ?? 0;
}

/**
 * Redige o snippet de notificações vinculadas a comentários removidos
 * para que trechos excluídos não permaneçam visíveis na central de notificações.
 */
export async function redactDeletedCommentNotifications(params: {
  commentIds: string[];
  platformEnv?: any;
}): Promise<number> {
  const ids = Array.from(
    new Set((params.commentIds || []).map((id) => String(id || '').trim()).filter(Boolean))
  );
  if (ids.length === 0) return 0;

  const res = await executePostgresSql(
    `UPDATE public.notifications
     SET body = $1
     WHERE entity_type = 'COMMENT'
       AND entity_id = ANY($2::text[])
       AND type IN ('COMMENT', 'MENTION', 'REPLY_COMMENT')
       AND body IS DISTINCT FROM $1;`,
    [DELETED_COMMENT_NOTIFICATION_PLACEHOLDER, ids],
    params.platformEnv
  );
  return res.rowCount ?? 0;
}
